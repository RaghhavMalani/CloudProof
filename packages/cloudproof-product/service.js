'use strict';

const path = require('node:path');
const { execFileSync } = require('node:child_process');
const fleetModule = require('./fleet');

function invalid(message, code = 'invalid-input') { throw Object.assign(new Error(message), { code }); }
function requireObject(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('Expected a JSON object');
}
function createService(options = {}) {
    const root = options.root || path.resolve(__dirname, '../..');
    const optimization = options.optimization || require('./optimization');
    const evidence = options.evidence || require('./evidence');
    const dependencies = options.dependencies || require('./dependencies');
    const study = options.study || optimization.loadStudy(root);
    // Only the server's verified build projection may supply this dependency.
    // No request field can opt out of raw retained-source verification.
    const retainedStudy = options.trustedRetainedStudy;
    const historicalFleet = options.fleet || fleetModule.loadHistoricalFleet(root);
    const snapshots = new Map([[historicalFleet.digest, historicalFleet]]);
    let repositoryRevision = options.revision;
    if (!repositoryRevision) {
        try { repositoryRevision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 3000 }).trim(); }
        catch { repositoryRevision = process.env.VERCEL_GIT_COMMIT_SHA || null; }
    }
    const repositoryState = options.repositoryState || require('./source-identity').describeCode(root, repositoryRevision);
    function context(input = {}) {
        requireObject(input);
        const snapshot = input.snapshotDigest ? snapshots.get(input.snapshotDigest) : historicalFleet;
        if (!snapshot || !fleetModule.verifySnapshot(snapshot)) invalid('Snapshot identity is unknown or altered; import or refresh the snapshot', 'snapshot-mismatch');
        const workload = snapshot.workloads.find(item => item.id === (input.workloadId || 'checkout'));
        if (!workload) invalid('Selected workload is not in the snapshot', 'workload-missing');
        const profile = study.profiles.find(item => item.id === (input.profileId || 'F03W28'));
        if (!profile) invalid('Unknown measured workload profile', 'profile-missing');
        const historicalWorkload = historicalFleet.workloads.find(item => item.id === 'checkout');
        if (snapshot.source.kind !== 'historical-study' || workload.id !== 'checkout' || workload.uid !== historicalWorkload.uid || snapshot.digest !== historicalFleet.digest) {
            invalid('No matching measured CPU history is connected to this workload. Importing a fleet snapshot does not attach historical study telemetry.', 'missing-telemetry');
        }
        return { snapshot, workload, profile };
    }
    function verify(input = {}) {
        const { snapshot, workload, profile } = context(input);
        if (input.candidateIds !== undefined && (!Array.isArray(input.candidateIds) || !input.candidateIds.length || input.candidateIds.some(id => typeof id !== 'string'))) invalid('candidateIds must be a nonempty list');
        const result = optimization.verifyCandidates({ profile, candidateIds: input.candidateIds, historical: true, snapshot, workloadId: workload.id });
        return { ...result, snapshotDigest: snapshot.digest, workloadId: workload.id, profileId: profile.id,
            scope: 'historical-staging-replay', advisoryOnly: true, liveStagingExecuted: false };
    }
    function decision(input = {}) {
        const { snapshot, workload, profile } = context(input);
        const verification = verify({ ...input, candidateIds: undefined });
        const candidateId = input.candidateId || verification.selectedCandidateId;
        const candidate = profile.candidates.find(item => item.id === candidateId);
        if (!candidate) invalid('Select a supported measured candidate before exporting a decision', 'candidate-missing');
        const assessment = verification.candidates.find(item => item.id === candidate.id || item.candidateId === candidate.id);
        if (!assessment || assessment.status !== 'supported') invalid('Candidate lacks repeated conservative evidence; collect another measurement or reject it', 'candidate-not-supported');
        if (input.revision && input.revision !== repositoryRevision) invalid('Requested repository revision differs from the running product revision', 'revision-mismatch');
        const bundle = evidence.buildDecision({
            snapshot, workload, candidate, verification: assessment,
            manifest: candidate.manifest, revision: repositoryRevision,
            evidence: profile.measurements.filter(item => item.candidateId === candidate.id),
            exportedAt: input.exportedAt, sourceRoot: root, retainedStudy, repositoryState,
        });
        const checked = evidence.verifyDecision(bundle, { sourceRoot: root, retainedStudy, repositoryState, revision: repositoryRevision, snapshot });
        if (!checked.ok) invalid('Generated decision did not pass evidence integrity verification', 'evidence-mismatch');
        return bundle;
    }
    const api = {
        bootstrap() {
            return {
                schemaVersion: 'cloudproof.platform.v1', advisoryOnly: true,
                repositoryRevision, repositoryState, candidateCommitVerified: false,
                fleet: historicalFleet, study,
                dependencies: dependencies.getDependencies('checkout', historicalFleet, {
                    changeGraph: study.profiles.find(profile => profile.id === 'F03W28')?.history.changeGraph,
                }),
                capabilities: {
                    historicalCpuStudy: 'implemented', candidateGeneration: 'implemented', conservativeVerification: 'implemented',
                    deterministicReplay: 'implemented', decisionExport: 'implemented', argocdPreparation: 'advisory-only',
                    liveKubernetes: options.allowLive ? 'read-only-opt-in' : 'disabled',
                    liveTelemetryIngestion: 'not-connected', liveStagingExecution: 'not-implemented',
                    billing: 'not-connected', providerWrites: 'disabled',
                    gpu: 'existing-fixture-verifier; live GPU unavailable',
                },
            };
        },
        candidates(input) {
            const { snapshot, workload, profile } = context(input);
            return { ...optimization.generateCandidates(profile.history, { candidates: profile.candidates }),
                snapshotDigest: snapshot.digest, workloadId: workload.id, profileId: profile.id, advisoryOnly: true };
        },
        verify, decision,
        checkDecision(input) {
            const bundle = input?.bundle || input;
            const snapshot = snapshots.get(bundle?.identity?.snapshotDigest);
            const checked = evidence.verifyDecision(bundle, { sourceRoot: root, retainedStudy, repositoryState, revision: repositoryRevision, snapshot });
            if (!snapshot) {
                checked.checks.push({ name: 'known-source-snapshot', ok: false, message: 'Decision snapshot is unknown to this service; import or refresh matching evidence.' });
                checked.errors.push('Decision snapshot is unknown to this service');
                checked.ok = false;
            }
            return checked;
        },
        argocd(input) {
            requireObject(input);
            let bundle = decision(input);
            if (input.bundle) {
                const check = evidence.verifyDecision(input.bundle, { snapshot: context(input).snapshot, revision: repositoryRevision, repositoryState, sourceRoot: root, retainedStudy,
                    manifest: context(input).profile.candidates.find(c => c.id === (input.candidateId || verify(input).selectedCandidateId))?.manifest });
                if (!check.ok) invalid('Decision identity does not match this workload and candidate', 'evidence-mismatch');
                bundle = input.bundle;
            }
            return evidence.prepareArgoAdvice(bundle, {
                application: input.application || 'cloudproof-checkout', applicationUid: input.applicationUid || 'unbound-advisory',
                repoURL: input.repoURL || 'https://example.invalid/operator-must-bind-repository', namespace: context(input).workload.namespace,
                revision: repositoryRevision, sourceRoot: root, retainedStudy,
            });
        },
        importFleet(input) {
            requireObject(input);
            const snapshot = fleetModule.normalizeSnapshot(input.snapshot || input, {
                source: { kind: 'imported-fixture', label: 'Operator-imported Kubernetes snapshot · unverified provenance' },
                clusterId: 'imported-cluster', clusterName: 'Imported snapshot',
            });
            if (snapshots.size >= 32) snapshots.delete([...snapshots.keys()].find(key => key !== historicalFleet.digest));
            snapshots.set(snapshot.digest, snapshot);
            return snapshot;
        },
        async liveFleet(input) {
            const snapshot = await fleetModule.connectReadOnly({ context: input.context, kubeconfig: options.kubeconfig,
                kubectl: options.kubectl, enabled: Boolean(options.allowLive), run: options.runKubectl });
            if (snapshots.size >= 32) snapshots.delete([...snapshots.keys()].find(key => key !== historicalFleet.digest));
            snapshots.set(snapshot.digest, snapshot);
            return snapshot;
        },
    };
    return api;
}

const STATUS = { 'provider-disabled': 503, 'provider-disconnected': 503, 'missing-telemetry': 422, 'workload-missing': 404, 'profile-missing': 404, 'snapshot-mismatch': 409, 'revision-mismatch': 409, 'evidence-mismatch': 409, 'candidate-not-supported': 422 };
function json(res, status, value) {
    const body = JSON.stringify(value);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.end(body);
}
function readJson(req, maxBytes = 12 * 1024 * 1024) {
    if (req.body !== undefined) return Promise.resolve(typeof req.body === 'string' ? JSON.parse(req.body) : req.body);
    return new Promise((resolve, reject) => {
        const parts = []; let size = 0;
        req.on('data', part => { size += part.length; if (size > maxBytes) reject(Object.assign(new Error('JSON request exceeds 12 MiB limit'), { code: 'payload-too-large' })); else parts.push(part); });
        req.on('end', () => { try { resolve(parts.length ? JSON.parse(Buffer.concat(parts).toString('utf8')) : {}); } catch { reject(Object.assign(new Error('Malformed JSON'), { code: 'invalid-json' })); } });
        req.on('error', reject);
    });
}
function createApiHandler(service, options = {}) {
    return async function handleApi(req, res) {
        const url = new URL(req.url, 'http://localhost');
        const pathname = url.pathname.replace(/\/$/, '');
        if (!pathname.startsWith('/api/')) return false;
        try {
            const origin = req.headers?.origin;
            if (req.method === 'POST' && origin && !options.allowAnyOrigin && new URL(origin).host !== req.headers.host) {
                return json(res, 403, { error: { code: 'cross-origin-denied', message: 'Cross-origin API mutation requests are disabled' } }), true;
            }
            if (req.method === 'GET' && pathname === '/api/bootstrap') json(res, 200, service.bootstrap());
            else if (req.method === 'GET' && pathname === '/api/health') json(res, 200, { ok: true, advisoryOnly: true });
            else if (req.method === 'GET' && pathname === '/api/fleet/live') json(res, 200, await service.liveFleet({ context: url.searchParams.get('context') }));
            else if (req.method === 'POST') {
                if (req.headers['content-type'] && !req.headers['content-type'].startsWith('application/json')) invalid('Content-Type must be application/json');
                const input = await readJson(req);
                const routes = { '/api/candidates': 'candidates', '/api/verify': 'verify', '/api/decision': 'decision', '/api/decision/check': 'checkDecision', '/api/argocd': 'argocd', '/api/fleet/import': 'importFleet' };
                if (!routes[pathname]) json(res, 404, { error: { code: 'not-found', message: 'Unknown API route' } });
                else json(res, 200, await service[routes[pathname]](input));
            } else json(res, 405, { error: { code: 'method-not-allowed', message: 'Unsupported API method' } });
        } catch (error) {
            json(res, error.code === 'payload-too-large' ? 413 : STATUS[error.code] || 400, {
                error: { code: error.code || 'invalid-input', message: error.message }, advisoryOnly: true,
            });
        }
        return true;
    };
}

module.exports = { createService, createApiHandler, readJson };
