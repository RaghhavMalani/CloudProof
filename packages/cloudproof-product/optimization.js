'use strict';

// This product policy is deliberately separate from the frozen published policy.
const baselinePolicy = require('../cloudproof-ops/cpu-staging-policy');
const { canonicalDigest } = require('../cloudproof-ops/sha256');

const RUN_ID = '20261122T133757Z-5003e0';
const SEALED_MANIFEST_SHA256 = '3510a0179ebe8c0a54d2be7e67f1e4b7d747a4980210cad54c560deba4794d03';
const PROTOCOL_SHA256 = '7f10ab5ac0db09f8f73f5902d0772521f7257b72a8eee23bd0565823ed115d71';
const hashObject = canonicalDigest;
const invariant = (condition, message) => { if (!condition) throw new Error(message); };
const finite = value => typeof value === 'number' && Number.isFinite(value);

function generateCandidates(history, options = {}) {
    invariant(history && finite(history.baselineMeanCpuM) && history.baselineMeanCpuM > 0,
        'Measured CPU history is required to generate candidates');
    invariant(Array.isArray(history.historyEvidence) && history.historyEvidence.length >= 2,
        'At least two measured history windows are required');
    invariant(history.historyEvidence.every(window => window.sourceVerified === true &&
        finite(window.p99Ms) && window.errors === 0 && finite(window.meanCpuM)),
    'CPU history is missing, invalid, or not source verified');
    const requestCpuM = history.requestCpuM ?? 100;
    const baselineLimitCpuM = history.baselineLimitCpuM ?? 1000;
    const proposals = options.candidates || history.candidates;
    invariant(Array.isArray(proposals) && proposals.length, 'No measured protocol candidate grid is available');
    invariant(new Set(proposals.map(candidate => candidate.id)).size === proposals.length, 'Duplicate candidate IDs');
    const candidates = [...proposals].sort((a, b) => a.cpuLimitM - b.cpuLimitM).map(candidate => {
        invariant(candidate.id && finite(candidate.cpuLimitM) && candidate.cpuLimitM >= requestCpuM &&
            candidate.cpuLimitM < baselineLimitCpuM, 'Candidate CPU limit is invalid');
        return { ...candidate, requestCpuM, baselineLimitCpuM,
            requestDeltaCpuM: 0, limitDeltaCpuM: candidate.cpuLimitM - baselineLimitCpuM,
            limitReductionPercent: (1 - candidate.cpuLimitM / baselineLimitCpuM) * 100,
            rationale: candidate.cpuLimitM >= history.baselineMeanCpuM * 1.25
                ? 'At or above the frozen guided starting threshold (1.25 × measured baseline mean CPU); staging evidence is still required.'
                : 'Below the measured guided starting threshold; retain as an explicit test candidate, never infer an acceptable outcome.',
        };
    });
    const baselineInitial = { baselineMeanCpuM: history.baselineMeanCpuM, candidates };
    return { kind: 'cloudproof.cpu-candidates', advisoryOnly: true, candidates,
        baselineMeanCpuM: history.baselineMeanCpuM, historyEvidence: history.historyEvidence,
        guidedStartCandidateId: baselinePolicy.nextTest('decision-guided', baselineInitial, []),
        cheapestFirstCandidateId: baselinePolicy.nextTest('fixed-order', baselineInitial, []),
        resourceStatement: 'These candidates change CPU limits. CPU requests remain unchanged; reservation savings are 0m.',
        billingStatement: 'No provider billing or provisioned-capacity evidence is available. A lower CPU limit is not a cloud-bill saving.',
    };
}

function assessCandidate(candidate, measurements, options = {}) {
    invariant(candidate && candidate.id && finite(candidate.cpuLimitM), 'Invalid candidate');
    invariant(Array.isArray(measurements), 'Measurements must be an array');
    const latencyTargetMs = options.latencyTargetMs ?? 250;
    const nearTargetFraction = options.nearTargetFraction ?? 0.25;
    invariant(finite(latencyTargetMs) && latencyTargetMs > 0 && finite(nearTargetFraction) &&
        nearTargetFraction > 0 && nearTargetFraction < 1, 'Invalid SLO policy');
    const selected = measurements.filter(window => window.candidateId === candidate.id);
    const windows = options.includePolicyWindows === true ? selected
        : selected.filter(window => !window.role || window.role.startsWith('reference'));
    const result = { candidateId: candidate.id, cpuLimitM: candidate.cpuLimitM,
        requestCpuM: candidate.requestCpuM ?? 100, status: 'needs-measurement', eligible: false,
        observedPasses: 0, observedFailures: 0, windowCount: windows.length,
        latencyTargetMs, windows, nextTests: [], historical: options.historical === true,
        applicability: options.historical === true ? 'retained-study-only' : 'matching-workload-only',
        productionApproval: false,
    };
    const blocked = reason => ({ ...result, reason, nextTests: ['Collect matching, valid candidate-specific staging windows before recommendation.'] });
    if (options.stagingFailed) return blocked('Staging execution failed; a failed execution is not a passing measurement.');
    if (options.telemetryMissing) return blocked('Candidate telemetry is missing.');
    if (options.providerDisconnected) return blocked('Provider connection is disconnected; refresh matching workload evidence.');
    if (options.contextMismatch) return blocked('The live workload does not match the recorded experiment identity.');
    if (options.snapshot?.stale && options.historical !== true) return blocked('The infrastructure snapshot is stale.');
    if (!windows.length) return blocked('No directly measured reference window is available for this candidate.');
    if (new Set(windows.map(window => window.id || window.windowId)).size !== windows.length)
        return blocked('Duplicate windows cannot count as repeated evidence.');
    for (const window of windows) {
        if (!window.id && !window.windowId) return blocked('A measured window is missing its identity.');
        if (window.sourceVerified !== true || !/^[a-f0-9]{64}$/.test(window.sha256 || ''))
            return blocked('Measurement source integrity has not been verified.');
        if (!finite(window.p99Ms) || window.p99Ms < 0 || !Number.isInteger(window.errors) || window.errors < 0 ||
            window.cpuLimitM !== candidate.cpuLimitM || window.executionFailed)
            return blocked('A staging window has invalid telemetry, failed execution, or mismatched CPU resources.');
        if (options.expectedIdentity && Object.entries(options.expectedIdentity).some(([key, value]) => window.identity?.[key] !== value))
            return blocked('Measurement identity differs from the selected workload, protocol, or code.');
        if (options.historical !== true) {
            const timestamp = Date.parse(window.received?.utc || window.received);
            const evaluation = Date.parse(options.evaluationAt || new Date().toISOString());
            if (!finite(timestamp) || !finite(evaluation) || timestamp > evaluation || evaluation - timestamp > (options.maxAgeMs ?? 15 * 60 * 1000))
                return blocked('Staging measurement is stale, future-dated, or missing its receipt time.');
        }
    }
    const passes = windows.filter(window => window.errors === 0 && window.p99Ms <= latencyTargetMs);
    const failures = windows.filter(window => window.errors > 0 || window.p99Ms > latencyTargetMs);
    const nearBoundary = windows.some(window => Math.abs(window.p99Ms - latencyTargetMs) <= latencyTargetMs * nearTargetFraction);
    const requiredWindows = nearBoundary ? Math.max(5, options.minWindows ?? 3) : Math.max(3, options.minWindows ?? 3);
    Object.assign(result, { observedPasses: passes.length, observedFailures: failures.length,
        p99RangeMs: [Math.min(...windows.map(window => window.p99Ms)), Math.max(...windows.map(window => window.p99Ms))],
        nearBoundary, requiredWindows, referenceWindows: windows.length,
    });
    if (failures.length && passes.length) return { ...result, status: 'uncertain',
        reason: 'Repeated windows disagree. An observed pass cannot erase observed SLO violations.',
        nextTests: ['Collect further independent fresh-pod windows under the same load; keep this candidate out of advisory promotion.'] };
    if (failures.length) return { ...result, status: 'rejected',
        reason: 'Every observed reference window violates the latency or error target.',
        nextTests: ['Inspect the failed windows and evaluate a higher CPU limit under the same load.'] };
    if (windows.length < requiredWindows) return { ...result, status: nearBoundary && windows.length > 1 ? 'uncertain' : 'observed-pass',
        reason: nearBoundary ? 'Observed passing windows are close to the SLO; at least five matching windows are required.'
            : 'An observed pass is not yet repeated evidence supporting this candidate.',
        nextTests: [`Collect ${requiredWindows - windows.length} additional independent matching window(s).`] };
    return { ...result, status: 'supported', eligible: true,
        reason: `All ${windows.length} independent reference windows meet the target${nearBoundary ? ', including the five-window boundary rule' : ''}. This supports only the recorded code, load, and host conditions.`,
        nextTests: ['Refresh current placement and identity, then perform operator-reviewed staging and post-rollout checks before production use.'] };
}

function verifyCandidates(input) {
    invariant(input?.profile, 'A source-verified study profile is required');
    const profile = input.profile;
    const generated = generateCandidates(profile.history, { candidates: profile.candidates });
    const selectedIds = input.candidateIds || generated.candidates.map(candidate => candidate.id);
    invariant(Array.isArray(selectedIds) && selectedIds.length && new Set(selectedIds).size === selectedIds.length &&
        selectedIds.every(id => generated.candidates.some(candidate => candidate.id === id)), 'Unknown or duplicate candidate ID');
    const candidates = generated.candidates.filter(candidate => selectedIds.includes(candidate.id)).map(candidate =>
        ({ ...candidate, ...assessCandidate(candidate, profile.measurements, {
            ...input, latencyTargetMs: profile.latencyTargetMs ?? 250,
            expectedIdentity: profile.identity, historical: input.historical === true,
        }) }));
    const supported = candidates.find(candidate => candidate.eligible);
    return { kind: 'cloudproof.cpu-verification', advisoryOnly: true, profileId: profile.id,
        historical: input.historical === true, candidates, selectedCandidateId: supported?.id || null,
        status: supported ? 'supported-alternative' : candidates.every(candidate => candidate.status === 'rejected')
            ? 'no-supported-candidate' : 'requires-measurement',
        claim: 'Re-evaluation of retained staging evidence. This operation does not execute a new Kubernetes load test or approve production deployment.',
        policyVersion: 'cloudproof-conservative-v1',
    };
}

function baselineNextTest(policy, initial, visible) {
    return baselinePolicy.nextTest(policy === 'cheapest-first' ? 'fixed-order' : policy, initial, visible);
}

function loadStudy(repoRoot) {
    const fs = require('node:fs');
    const path = require('node:path');
    const crypto = require('node:crypto');
    const { verifyMeasurement } = require('../cloudproof-ops/cpu-demo');
    const root = repoRoot || path.resolve(__dirname, '../..');
    const base = path.join(root, 'cpu-live-study-evidence', RUN_ID);
    const fileHash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
    const manifestBytes = fs.readFileSync(path.join(base, 'study-sha256-manifest.json'));
    invariant(fileHash(manifestBytes) === SEALED_MANIFEST_SHA256, 'Sealed study manifest identity changed');
    const sealed = JSON.parse(manifestBytes);
    let verifiedFiles = 0;
    const read = relative => {
        invariant(typeof relative === 'string' && !relative.includes('..') && !path.isAbsolute(relative), 'Invalid study evidence path');
        const bytes = fs.readFileSync(path.join(base, relative));
        invariant(sealed[relative] && fileHash(bytes) === sealed[relative], `Evidence tampering detected: ${relative}`);
        verifiedFiles++;
        return JSON.parse(bytes);
    };
    const protocol = read('protocol.json');
    invariant(sealed['protocol.json'] === PROTOCOL_SHA256, 'Study protocol identity changed');
    const metadata = read('metadata.json');
    const sessions = read('session-index.json');
    const references = read('reference-index.json');
    const studyResult = read('study-result.json');
    invariant(studyResult.success && metadata.success && !metadata.isReplay, 'The retained live study did not complete successfully');
    const normalized = (record, profileId) => {
        const raw = read(record.path);
        invariant(record.sha256 === sealed[record.path] && hashObject(raw) === hashObject(record.measurement), 'Raw and recorded measurement disagree');
        verifyMeasurement({ measurement: raw }, raw.load);
        const caseConfig = protocol.cases.find(item => item.id === profileId);
        invariant(raw.load.rateRps === caseConfig.rateRps && raw.load.workCpuMs === caseConfig.workCpuMs &&
            raw.load.offeredSeconds === protocol.offeredSeconds, 'Measurement load or window differs from its case');
        const cpuM = value => String(value).endsWith('m') ? Number(String(value).slice(0, -1)) : Number(value) * 1000;
        const limit = cpuM(record.resources.api.limits.cpu);
        invariant(record.resources.api.requests.cpu === '100m' && limit === record.limitCpuM, 'Recorded resources changed');
        const [quota, period] = raw.services.api.before.cpuMax.split(' ').map(Number);
        invariant(quota / period * 1000 === limit && raw.services.api.before.cpuMax === raw.services.api.after.cpuMax,
            'Observed effective quota differs from recorded CPU limit');
        const snapshot = read(record.snapshotPath);
        const deployment = snapshot.objects.deployments.items.find(item => item.metadata.name === 'api');
        invariant(deployment, 'No source deployment for measured API');
        const manifestText = deployment.metadata.annotations['kubectl.kubernetes.io/last-applied-configuration'];
        const deploymentManifest = JSON.parse(manifestText);
        invariant(cpuM(deploymentManifest.spec.template.spec.containers[0].resources.limits.cpu) === limit, 'Source manifest CPU differs');
        return { id: record.windowId, windowId: record.windowId, candidateId: record.candidateId,
            cpuLimitM: limit, p99Ms: raw.p99Ms, errors: raw.errors,
            meanCpuM: raw.services.api.meanCpuM, throttledPeriodFraction: raw.services.api.throttledPeriodFraction,
            role: record.role || (record.candidateId === 'history' ? 'history' : 'baseline-history'),
            received: record.received, path: record.path, sha256: record.sha256,
            recordPath: record.path.replace('/raw.json', '/record.json'),
            recordSha256: sealed[record.path.replace('/raw.json', '/record.json')], sourceVerified: true,
            snapshotPath: record.snapshotPath, snapshotSha256: sealed[record.snapshotPath],
            workloadUid: deployment.metadata.uid, resourceVersion: deployment.metadata.resourceVersion,
            stagedManifestSha256: hashObject(deploymentManifest),
            manifest: deploymentManifest, manifestText,
            identity: { profileId, runId: RUN_ID, protocolSha256: PROTOCOL_SHA256, codeHash: metadata.codeHash },
        };
    };
    const profiles = protocol.cases.map(config => {
        const initial = read(`initial/${config.id}/public.json`);
        const input = read(`initial/${config.id}/input.json`);
        const identity = { profileId: config.id, runId: RUN_ID, protocolSha256: PROTOCOL_SHA256, codeHash: metadata.codeHash };
        const historyEvidence = input.history.map(record => normalized(record, config.id));
        const mean = input.history.reduce((sum, record) => sum + record.measurement.services.api.delta.usage_usec, 0) /
            input.history.reduce((sum, record) => sum + record.measurement.services.api.elapsedSeconds, 0) / 1000;
        invariant(Math.abs(mean - initial.baselineMeanCpuM) < 1e-6, 'Baseline mean does not reproduce from raw CPU history');
        const measurements = [];
        for (const reference of references.filter(cell => cell.caseId === config.id)) {
            for (const windowId of reference.windowIds) measurements.push(normalized(read(`measurements/${windowId}/record.json`), config.id));
        }
        const candidates = initial.candidates.map(candidate => {
            const source = measurements.find(window => window.candidateId === candidate.id);
            invariant(source, 'Candidate has no reference manifest');
            return { ...candidate, requestCpuM: 100, manifest: source.manifest, manifestText: source.manifestText,
                manifestSha256: source.stagedManifestSha256, manifestSourcePath: source.snapshotPath,
                manifestSourceSha256: source.snapshotSha256, sourceWindowId: source.id,
                workloadUid: source.workloadUid, resourceVersion: source.resourceVersion };
        });
        for (const window of measurements) { delete window.manifest; delete window.manifestText; }
        for (const window of historyEvidence) { delete window.manifest; delete window.manifestText; }
        return { ...config, latencyTargetMs: protocol.latencyTargetMs, identity,
            history: { baselineMeanCpuM: mean, baselineLimitCpuM: protocol.baselineLimitCpuM,
                requestCpuM: protocol.requestCpuM, candidates: initial.candidates, historyEvidence,
                changeGraph: initial.changeGraph }, candidates, measurements,
            baselines: sessions.filter(session => session.caseId === config.id),
        };
    });
    return { kind: 'cloudproof.retained-cpu-study', runId: RUN_ID, source: 'retained-live-study',
        historical: true, advisoryOnly: true, protocol, profiles,
        identity: { runId: RUN_ID, protocolSha256: PROTOCOL_SHA256, manifestSha256: SEALED_MANIFEST_SHA256,
            codeHash: metadata.codeHash, image: metadata.image },
        integrity: { ok: true, verifiedFiles, sealedManifestSha256: SEALED_MANIFEST_SHA256,
            scope: 'Every file consumed by the product is checked against the pinned acquisition manifest; raw latency and CPU counters are recomputed.' },
        limitations: protocol.limitations,
        measurementStatement: 'Actual staging measurements from the retained study. Historical fixture playback is not a new live measurement.',
    };
}

module.exports = { RUN_ID, loadStudy, generateCandidates, assessCandidate, verifyCandidates,
    baselineNextTest, baselinePolicy, policyVersion: 'cloudproof-conservative-v1' };
