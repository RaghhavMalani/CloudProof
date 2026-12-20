'use strict';

const fs = require('node:fs');
const path = require('node:path');
const cp = require('node:child_process');
const { seal, validate, verify, digest, assertNoSecrets } = require('./contracts');
const { clone } = require('./provenance');
const { loadCheckoutArchive } = require('./archive');
const inventory = require('./inventory');
const optimization = require('./optimization');
const { buildGraph, scopeImpact } = require('./graph');
const { evaluateCandidate } = require('./evaluator');
const { reconcileOutcome } = require('./outcomes');

function fail(message, code = 'invalid-input') { throw Object.assign(new Error(message), { code }); }
function object(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) fail('A JSON object is required');
    assertNoSecrets(value);
    return value;
}
function freshnessFacts(verdicts) {
    return Object.fromEntries(Object.entries(verdicts).map(([key, value]) => {
        const { ageMs, ...facts } = value;
        return [key, facts];
    }));
}
function implementationIdentity(root, revision) {
    const entries = fs.readdirSync(path.join(root, 'packages/cloudproof-decision')).filter(f => f.endsWith('.js'))
        .map(f => `packages/cloudproof-decision/${f}`)
        .concat(['tools/cloudproof-platform-server.js', 'tools/cloudproof-decision.js', 'tools/cloudproof-infrastructure.js', 'apps/platform/index.html', 'apps/platform/platform.js', 'apps/platform/platform.css', 'apps/platform/review.js', 'apps/platform/review.css', 'apps/platform/reader-preview.js', 'apps/platform/reconcile.js', 'apps/platform/reconcile-ui.js', 'apps/platform/probe-ledger.js', 'apps/platform/shared-plan.js', 'apps/platform/change-brief.js', 'apps/platform/change-brief-ui.js', 'apps/platform/placement-review.js', 'apps/platform/handoff.js', 'apps/platform/import-review.js', 'apps/platform/pitch-session.js', 'apps/platform/pilot-costs.js', 'apps/platform/render-review.js', 'apps/platform/rollback-review.js', 'apps/platform/render-review-ui.js'])
        .filter(f => fs.existsSync(path.join(root, f)));
    const sources = new Set();
    function include(relative) {
        if (sources.has(relative)) return;
        sources.add(relative);
        if (!relative.endsWith('.js')) return;
        const file = path.join(root, relative);
        const code = fs.readFileSync(file, 'utf8');
        // Bind reused local engines as well as the new integration layer.
        for (const match of code.matchAll(/require\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
            try {
                const resolved = require.resolve(path.resolve(path.dirname(file), match[1]));
                const dependency = path.relative(root, resolved).replaceAll('\\', '/');
                if (!dependency.startsWith('../') && !path.isAbsolute(dependency) && !dependency.includes('/node_modules/')) include(dependency);
            } catch { /* Optional/dynamic dependencies are not executed for identity collection. */ }
        }
    }
    entries.forEach(include);
    const relativeFiles = [...sources].sort();
    const hashes = relativeFiles.map(file => ({ path: file, sha256: require('node:crypto').createHash('sha256').update(fs.readFileSync(path.join(root, file))).digest('hex') }));
    let baseRevision = revision || null;
    let dirty = true;
    try {
        baseRevision ||= cp.execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 3000 }).trim();
        dirty = Boolean(cp.execFileSync('git', ['status', '--porcelain', '--', ...relativeFiles], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 3000 }).trim());
    } catch { /* A source export still has a content identity; no commit is invented. */ }
    return { revision: baseRevision, sourceDigest: digest(hashes), files: hashes, dirty };
}

function createDecisionService(options = {}) {
    const root = options.root || path.resolve(__dirname, '../..');
    return createWorkspace({...options,root},loadCheckoutArchive(root));
}

// Public review has no retained archives. The normal archive loader still fails
// closed when its pins are missing. There is no implicit synthetic fallback.
function createReviewWorkspace({now}={}) {
    return createWorkspace({root:path.resolve(__dirname,'../..'),now,persist:false,allowLive:false},null);
}

function createWorkspace(options,archive) {
    const {root}=options;
    const identity = implementationIdentity(root, options.revision);
    const replay = archive ? require('./request-replay').buildReplay(root, archive) : null;
    const stateDirectory = options.persist === false ? null : options.stateDirectory || path.join(root, '.cloudproof-local', 'decisions');
    const snapshots = new Map(archive ? [[archive.snapshot.digest, archive.snapshot]] : []);
    const contexts = new Map();
    const decisions = new Map();
    const importedTelemetry = new Map();
    const importedStaging = new Map();
    const collectedObservations = new Map();
    const generationRules = new Map();
    const contextFile = stateDirectory ? path.join(stateDirectory, 'imported-contexts.json') : null;
    const persistenceWarnings = [];
    const imports = require('./evidence-imports');
    const now = () => options.now === undefined ? Date.now() : typeof options.now === 'function' ? options.now() : Number(options.now);
    function persistInput(input) {
        if (!stateDirectory) return;
        const directory = path.join(stateDirectory, 'evidence'); fs.mkdirSync(directory, { recursive: true });
        const file = path.join(directory, digest(input) + '.json');
        if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(input) + '\n', { flag: 'wx' });
    }
    function persistContexts() {
        if (!contextFile) return;
        const payload = { schema: 'cloudproof.imported-contexts.v1', snapshots: [...snapshots.values()].filter(s => s.digest !== archive.snapshot.digest),
            telemetry: [...importedTelemetry], staging: [...importedStaging], observations: [...collectedObservations], generation: [...generationRules] };
        fs.mkdirSync(stateDirectory, { recursive: true });
        const temporary = contextFile + '.tmp';
        fs.writeFileSync(temporary, JSON.stringify({ ...payload, contentDigest: digest(payload) }) + '\n');
        fs.renameSync(temporary, contextFile);
    }
    if (contextFile && fs.existsSync(contextFile)) {
        try {
            if (fs.statSync(contextFile).size > 24 * 1024 * 1024) fail('Context store exceeds size limit');
            const { contentDigest, ...saved } = JSON.parse(fs.readFileSync(contextFile, 'utf8'));
            object(saved);
            if (contentDigest !== digest(saved) || saved.schema !== 'cloudproof.imported-contexts.v1' || saved.snapshots.length > 31) fail('Invalid stored context identity');
            for (const snapshot of saved.snapshots) {
                validate('InfrastructureSnapshot', snapshot);
                if (!inventory.compatibleCoverage(snapshot) || !verify(snapshot) || snapshot.digest === archive?.snapshot.digest || !['import','connected','fixture'].includes(snapshot.provenance.mode)) fail('Stored context cannot replace the pinned archive');
            }
            for (const snapshot of saved.snapshots) snapshots.set(snapshot.digest, snapshot);
            for (const [key,value] of saved.observations || []) collectedObservations.set(key, value);
            for (const [key,value] of saved.telemetry) importedTelemetry.set(key, value);
            for (const [key,value] of saved.staging) importedStaging.set(key, value);
            for (const [key,value] of saved.generation) generationRules.set(key, value);
        } catch { persistenceWarnings.push('Imported context store failed validation; reimport original inputs. The archive was not replaced.'); }
    }
    function checkpointTime(ctx, checkpoint) {
        if (checkpoint === undefined || checkpoint === null || checkpoint === 'final') return null;
        if (checkpoint !== 'before-staging' || !ctx.archive) fail('Unknown recorded evidence checkpoint', 'scope-mismatch');
        return new Date(Math.min(...ctx.archive.measurements.map(m => Date.parse(m.receivedAt))) - 1).toISOString();
    }

    function context(input = {}) {
        object(input);
        const snapshot = snapshots.get(input.snapshotDigest || archive?.snapshot.digest);
        if (!snapshot || !verify(snapshot)) fail('Unknown or altered snapshot; import or refresh it', 'snapshot-mismatch');
        if (input.environmentId && input.environmentId !== snapshot.environmentId) fail('Evidence belongs to a different environment', 'environment-mismatch');
        const workloadId = input.workloadId || (snapshot.digest === archive?.snapshot.digest ? archive.workloadId : snapshot.workloads[0]?.id);
        const workload = snapshot.workloads.find(w => w.id === workloadId);
        if (!workload) fail('Workload is not present in this snapshot', 'workload-missing');
        const trustedArchive = snapshot.digest === archive?.snapshot.digest && workloadId === archive.workloadId ? archive : null;
        return { snapshot, workloadId, workload, archive: trustedArchive };
    }
    function generate(input = {}) {
        const ctx = context(input);
        const key = `${ctx.snapshot.digest}:${ctx.workloadId}`;
        const rules = ctx.archive ? {} : { ...(generationRules.get(key) || {}), ...(input.allowedEdits ? { allowedEdits: input.allowedEdits } : {}), ...(input.containerName ? { containerName: input.containerName } : {}) };
        const cpuHistory = importedTelemetry.get(key)?.history || null;
        const freshness = ctx.archive ? { usable: true } : imports.usableHistory(cpuHistory, now());
        if (!ctx.archive && !freshness.usable) { contexts.delete(key); return { kind: 'cloudproof.candidate-generation', schemaVersion: 1, status: 'Inconclusive', candidates: [], historySummary: { usable: false, reason: freshness.reason, samples: cpuHistory?.coverage?.sampleCount || 0 }, missingEvidence: [freshness.reason], snapshotDigest: ctx.snapshot.digest, environmentId: ctx.snapshot.environmentId, workloadId: ctx.workloadId, advisoryOnly: true, productionApproval: false }; }
        const generated = optimization.generateCandidates({ snapshot: ctx.snapshot, workloadId: ctx.workloadId,
            baselineManifest: ctx.archive?.baselineManifest || ctx.workload.manifest,
            history: ctx.archive?.history || cpuHistory, containerName: rules.containerName || cpuHistory?.containerName,
            recordedCandidates: ctx.archive?.candidates,
            // This label edit is part of the original measured manifest, not a new allowed product edit.
            allowedEdits: ctx.archive ? ['cpu-limit', 'recorded-rollout-identity'] : rules.allowedEdits || ['cpu-limit'] });
        const rows = Array.isArray(generated) ? generated : generated.candidates;
        if (!Array.isArray(rows)) fail('Candidate generator returned an invalid result', 'generator-failed');
        rows.forEach(c => validate('OptimizationCandidate', c));
        if (!ctx.archive) generationRules.set(key, rules);
        contexts.set(key, { ...ctx, candidates: rows });
        return { ...(Array.isArray(generated) ? {} : generated), schemaVersion: 1, candidates: rows,
            snapshotDigest: ctx.snapshot.digest, environmentId: ctx.snapshot.environmentId, workloadId: ctx.workloadId,
            allowedEdits: ctx.archive ? ['cpu-limit', 'recorded-rollout-identity'] : rules.allowedEdits || ['cpu-limit'],
            advisoryOnly: true, productionApproval: false };
    }
    function selected(input) {
        const ctx = context(input);
        const key = `${ctx.snapshot.digest}:${ctx.workloadId}`;
        const available = contexts.get(key)?.candidates || generate(input).candidates;
        const candidate = available.find(c => c.id === input.candidateId);
        if (!candidate) fail('Select a candidate generated for this exact snapshot/workload', 'candidate-missing');
        if (candidate.environmentId !== ctx.snapshot.environmentId || candidate.baseSnapshotDigest !== ctx.snapshot.digest) fail('Candidate evidence identity differs', 'environment-mismatch');
        const staging = importedStaging.get(`${ctx.snapshot.digest}:${ctx.workloadId}:${candidate.manifestDigest}`) || null;
        if (staging && stateDirectory) {
            try {
                if (!/^[a-f0-9]{64}$/.test(staging.inputDigest)) fail('Invalid raw evidence digest');
                const raw = JSON.parse(fs.readFileSync(path.join(stateDirectory, 'evidence', staging.inputDigest + '.json'), 'utf8'));
                if (digest(raw) !== staging.inputDigest || digest(imports.importStaging(raw, { ...ctx, candidate, now: Date.parse(staging.importedAt) })) !== digest(staging)) fail('Staging source/summary differs');
            } catch { fail('Retained imported staging source cannot be reproduced', 'evidence-mismatch'); }
        }
        return { ...ctx, candidate, staging };
    }
    function plan(input = {}) {
        const ctx = selected(input);
        const decision = evaluateCandidate({ ...ctx, mode: input.mode || (ctx.archive ? 'historical' : 'current'), now: now(), cutoff: checkpointTime(ctx, input.checkpoint), revision: identity.revision });
        return require('./probes').planNextProbe({ ...ctx, decision, policy: input.policy || 'cheapest-first', root,
            environment: { disposableClusterAvailable: false, liveStagingEnabled: false } });
    }
    function evaluate(input = {}) {
        const ctx = selected(input);
        const mode = input.mode || (ctx.archive ? 'historical' : 'current');
        if (!['historical', 'current'].includes(mode) || (mode === 'historical' && !ctx.archive)) fail('Historical evaluation requires the verified archive', 'scope-mismatch');
        const cutoff = checkpointTime(ctx, input.checkpoint);
        const raw = evaluateCandidate({ ...ctx, mode, now: now(), cutoff, revision: identity.revision });
        const graph = buildGraph({ ...ctx, traceEdges: importedTelemetry.get(`${ctx.snapshot.digest}:${ctx.workloadId}`)?.traceEdges || [] });
        const impact = scopeImpact(graph, ctx.candidate);
        const evaluationKey = digest({ snapshotDigest: ctx.snapshot.digest, candidateDigest: ctx.candidate.contentDigest, mode,
            verdicts: raw.verdicts, cutoff, sourceDigest: identity.sourceDigest, sourceRevision: identity.revision, policy: input.policy || 'cheapest-first' });
        const id = `decision-${evaluationKey}`;
        const existing = decisions.get(id) || readStored(id);
        if (existing) {
            const checked = checkDecision({ decision: existing });
            if (!checked.ok) fail('Stored decision failed revalidation: ' + checked.errors.join('; '), 'decision-mismatch');
            decisions.set(id, existing);
            return clone(existing);
        }
        let nextProbe;
        try { nextProbe = require('./probes').planNextProbe({ ...ctx, decision: raw, policy: input.policy || 'cheapest-first', root,
            environment: { disposableClusterAvailable: false, liveStagingEnabled: false } }); }
        catch (error) { nextProbe = { state: 'Inconclusive', reason: 'Probe planning failed; the existing verdict is unchanged.', errorCode: error.code || 'policy-failure', selectedProbe: null }; }
        const record = seal('VerificationDecision', { ...raw, id, mode, checkpoint: input.checkpoint || 'final', policy: input.policy || 'cheapest-first',
            candidateId: ctx.candidate.id, candidate: ctx.candidate, snapshotDigest: ctx.snapshot.digest,
            environmentId: ctx.snapshot.environmentId, workloadId: ctx.workloadId, decisionAt: new Date(now()).toISOString(),
            identity: { sourceRevision: identity.revision, sourceDigest: identity.sourceDigest, snapshotDigest: ctx.snapshot.digest,
                candidateManifestDigest: ctx.candidate.manifestDigest, candidateDigest: ctx.candidate.contentDigest,
                archiveDigest: ctx.archive?.contentDigest || null, environmentId: ctx.snapshot.environmentId },
            graph, impact, nextProbe, productionApproval: false, automaticSync: false });
        decisions.set(id, record);
        if (stateDirectory) {
            fs.mkdirSync(stateDirectory, { recursive: true });
            const file = path.join(stateDirectory, `${id}.json`);
            if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(record, null, 2) + '\n', { flag: 'wx' });
        }
        return clone(record);
    }
    function readStored(id) {
        if (!/^decision-[a-f0-9]{64}$/.test(id || '')) return null;
        if (!stateDirectory) return null;
        try {
            const value = JSON.parse(fs.readFileSync(path.join(stateDirectory, `${id}.json`), 'utf8'));
            if (!verify(value) || value.id !== id || value.identity?.sourceDigest !== identity.sourceDigest) return null;
            return value;
        } catch { return null; }
    }
    function getDecision(id) {
        const value = decisions.get(id) || readStored(id);
        if (!value) fail('Decision was not found for this implementation; evaluate again', 'decision-missing');
        const checked = checkDecision({ decision: value });
        if (!checked.ok) fail('Stored decision failed revalidation: ' + checked.errors.join('; '), 'decision-mismatch');
        decisions.set(id, value);
        return clone(value);
    }
    function checkDecision(input) {
        object(input);
        const value = input.decision || input.bundle?.decision || input.bundle || input;
        const errors = [];
        if (!verify(value) || value.entityType !== 'VerificationDecision') errors.push('Decision schema or digest does not verify');
        const known = decisions.get(value.id) || readStored(value.id);
        if (known && known.contentDigest !== value.contentDigest) errors.push('Decision differs from its original persisted record');
        if (value.identity?.sourceDigest !== identity.sourceDigest || value.identity?.sourceRevision !== identity.revision) errors.push('Implementation revision/digest differs');
        const snapshot = snapshots.get(value.snapshotDigest);
        if (!snapshot || snapshot.environmentId !== value.environmentId) errors.push('Snapshot/environment is not registered');
        if (!errors.length) {
            try {
                const ctx = selected({ snapshotDigest: value.snapshotDigest, workloadId: value.workloadId, candidateId: value.candidateId, environmentId: value.environmentId });
                if (!verify(value.candidate) || value.candidate.entityType !== 'OptimizationCandidate'
                    || digest(value.candidate) !== digest(ctx.candidate)
                    || ctx.candidate.contentDigest !== value.identity.candidateDigest
                    || value.identity.candidateManifestDigest !== ctx.candidate.manifestDigest
                    || value.identity.snapshotDigest !== ctx.snapshot.digest
                    || value.identity.environmentId !== ctx.snapshot.environmentId
                    || value.identity.archiveDigest !== (ctx.archive?.contentDigest || null)) errors.push('Candidate, manifest or environment binding differs from the trusted generator');
                if (ctx.archive) {
                    try { if (loadCheckoutArchive(root).contentDigest !== ctx.archive.contentDigest) errors.push('Retained source identity changed after acquisition'); }
                    catch { errors.push('Retained source or pinned manifest changed after acquisition'); }
                }
                const cutoff = checkpointTime(ctx, value.checkpoint);
                const recordedAt = Date.parse(value.evaluatedAt);
                const createdAt = Date.parse(value.decisionAt);
                if (!Number.isFinite(recordedAt) || !Number.isFinite(createdAt) || createdAt < recordedAt
                    || createdAt > now() + 30000) errors.push('Decision timestamps are invalid or in the future');
                const recomputed = evaluateCandidate({ ...ctx, mode: value.mode, now: value.mode === 'current' ? recordedAt : now(), cutoff, revision: identity.revision });
                const derivedKeys = Object.keys(recomputed).filter(key => !['id', 'contentDigest'].includes(key));
                if (derivedKeys.some(key => !Object.hasOwn(value, key) || digest(recomputed[key]) !== digest(value[key]))) errors.push('Derived decision fields differ from independently recomputed evidence');
                const current = evaluateCandidate({ ...ctx, mode: value.mode, now: now(), cutoff, revision: identity.revision });
                if (current.overall !== value.overall || digest(freshnessFacts(current.verdicts)) !== digest(freshnessFacts(value.verdicts))) errors.push('Evidence/freshness changed; recompute the decision');
                const expectedGraph = buildGraph({ ...ctx, traceEdges: importedTelemetry.get(`${ctx.snapshot.digest}:${ctx.workloadId}`)?.traceEdges || [] });
                if (!verify(value.graph) || digest(value.graph) !== digest(expectedGraph)
                    || digest(value.impact) !== digest(scopeImpact(expectedGraph, ctx.candidate))) errors.push('Dependency graph or impact differs from the registered evidence');
                let expectedProbe;
                try { expectedProbe = require('./probes').planNextProbe({ ...ctx, decision: recomputed, policy: value.policy, root,
                    environment: { disposableClusterAvailable: false, liveStagingEnabled: false } }); }
                catch (error) { expectedProbe = { state: 'Inconclusive', reason: 'Probe planning failed; the existing verdict is unchanged.', errorCode: error.code || 'policy-failure', selectedProbe: null }; }
                if (digest(value.nextProbe) !== digest(expectedProbe)) errors.push('Probe plan differs from the selected policy and decision');
                const expectedId = 'decision-' + digest({ snapshotDigest: ctx.snapshot.digest, candidateDigest: ctx.candidate.contentDigest,
                    mode: value.mode, verdicts: recomputed.verdicts, cutoff, sourceDigest: identity.sourceDigest, sourceRevision: identity.revision, policy: value.policy });
                if (value.id !== expectedId) errors.push('Decision ID does not bind its evidence and policy');
                if (input.bundle && input.bundle !== value) {
                    if (input.bundle.kind !== 'cloudproof.advisory-export' || digest(input.bundle) !== digest(advisoryEnvelope(value))) errors.push('Exported manifest, destination or advisory/render binding differs from the trusted envelope');
                }
            } catch { errors.push('Original decision context cannot be reproduced'); }
        }
        return { ok: errors.length === 0, errors, advisoryOnly: true, productionApproval: false };
    }
    function exportDecision(input) {
        const decision = input.decisionId ? getDecision(input.decisionId) : evaluate(input);
        const check = checkDecision({ decision });
        if (!check.ok) fail(check.errors.join('; '), 'decision-mismatch');
        return advisoryEnvelope(decision);
    }
    function advisoryEnvelope(decision) {
        return { kind: 'cloudproof.advisory-export', schemaVersion: 1, decision,
            candidateManifest: decision.candidate.applicability?.resourceProjectionOnly ? null : decision.candidate.manifest,
            manifestCompleteness: decision.candidate.applicability?.resourceProjectionOnly ? 'resource-patch-only; independently review the full manifest' : 'exact-retained-candidate',
            exactChanges: decision.candidate.changes, candidateManifestDigest: decision.candidate.manifestDigest,
            sourceRevision: identity.revision, renderedManifestDigest: null,
            renderedManifestStatus: 'Unbound: independently verify the operator-controlled GitOps render at promotion.',
            destination: { environmentId: decision.environmentId, namespace: decision.candidate.manifest.metadata.namespace,
                workload: decision.candidate.manifest.metadata.name },
            promotionTimeCheck: 'A separate fresh snapshot and matching render/revision are required. Capacity is not reserved.',
            status: 'advisory-review-only', automaticSync: false, syncRequest: null, productionApproval: false,
            requiredReview: ['Review every exact edit including any recorded rollout identity label.',
                'Bind the operator-controlled Git revision and Argo-rendered manifest independently.',
                'Recheck current placement and application evidence; archived support does not authorize promotion.',
                'Selective-sync semantics remain unsupported.'] };
    }
    function outcome(input) {
        const decision = input.decisionId ? getDecision(input.decisionId) : evaluate(input);
        const ctx = selected({ snapshotDigest: decision.snapshotDigest, workloadId: decision.workloadId, candidateId: decision.candidateId });
        if (!ctx.archive || ctx.archive.outcome.candidateId !== ctx.candidate.id) return { state: 'Inconclusive', missingEvidence: ['No matched post-deployment outcome exists for this candidate.'], decisionId: decision.id };
        return reconcileOutcome({ decision, candidate: ctx.candidate, outcome: ctx.archive.outcome, historicalMapping: ctx.archive.historicalMapping });
    }
    function prepareSnapshot(input,at) {
        object(input);
        const snapshot = inventory.normalizeInventory(input.snapshot || input, { mode: (input.snapshot || input).sourceMode === 'fixture' ? 'fixture' : 'import',
            environmentId: input.environmentId || `import:${digest(input.snapshot || input).slice(0, 20)}`, now: at });
        validate('InfrastructureSnapshot', snapshot);
        if (snapshots.size >= 32) fail('Snapshot limit reached; restart or export current decisions before importing more', 'capacity-limit');
        // Validate a combined file before making either half visible. A bad
        // metrics package must not register an orphan snapshot on the server.
        const owner = input.telemetry && snapshot.workloads.find(w => w.uid === input.telemetry.workloadUid);
        if (input.telemetry && !owner) fail('Telemetry workload UID is absent from the imported inventory.');
        const mapped = owner && imports.importMetrics(input.telemetry, { snapshot, workload: owner, now: at });
        const source = input.snapshot || input;
        const keys = { nodes: 'nodes', deployments: 'deployments', allPods: 'allPods', replicaSets: 'replicaSets', replicasets: 'replicaSets', events: 'events', resourceQuotas: 'resourceQuotas', resourcequotas: 'resourceQuotas' };
        const projected = { kind: 'cloudproof.imported-observation-projection', schemaVersion: 1, observedAt: snapshot.observedAt,
            scope: snapshot.scope, consistency: snapshot.consistency, inputDigest: digest(source), sourceMode: snapshot.provenance.mode,
            statement: 'Redacted supported-field projection of an operator import, not a current API connection.',
            objects: Object.fromEntries(Object.entries(source.objects || {}).filter(([key]) => keys[key] && (key!=='nodes' || snapshot.nodes.length)).map(([key,list]) => [keys[key], { items: list.items.map(o => require('./collector').project(keys[key], o)) }])), receipts: snapshot.collection.receipts };
        assertNoSecrets(projected);
        return {snapshot,owner,mapped,projected};
    }
    function previewSnapshot(input) {
        object(input);
        if (!input.snapshot || typeof input.snapshot!=='object' || Array.isArray(input.snapshot) ||
            (Object.hasOwn(input,'environmentId') && (typeof input.environmentId!=='string' || !input.environmentId.trim())) ||
            (Object.hasOwn(input,'telemetry') && (!input.telemetry || typeof input.telemetry!=='object' || Array.isArray(input.telemetry))) ||
            Object.keys(input).some(k=>!['snapshot','environmentId','telemetry'].includes(k)))
            fail('Supply one snapshot, optional environmentId and optional telemetry.');
        const at=now();
        try {
            const prepared=prepareSnapshot(input,at);
            if (!prepared.snapshot.workloads.length) fail('Choose an inventory with at least one Deployment.', 'workload-missing');
            return require('./import-review').review(input,prepared,at);
        } catch(error) {
            if (error.code==='capacity-limit' || error.code==='workload-missing') throw error;
            if (['invalid-telemetry','invalid-evidence-import'].includes(error.code) ||
                error.message==='Telemetry workload UID is absent from the imported inventory.')
                fail('Check the Deployment UID, environment, container, running Pod ownership, units and aligned CPU range.', 'invalid-evidence-import');
            // Upstream parsers may include raw object keys or identifiers.
            fail('Check the inventory schema, unique resource identities, resource quantities, observation times and receipts.', 'invalid-inventory');
        }
    }
    function importSnapshot(input) {
        const {snapshot,owner,mapped,projected}=prepareSnapshot(input,now());
        persistInput(projected);
        if (mapped) {
            persistInput(input.telemetry);
            const key = snapshot.digest + ':' + owner.id;
            importedTelemetry.set(key, { ...(importedTelemetry.get(key) || {}), ...mapped });
            contexts.delete(key);
        }
        snapshots.set(snapshot.digest, snapshot);
        collectedObservations.set(snapshot.digest, projected);
        persistContexts();
        return snapshot;
    }
    async function connect(input) {
        object(input);
        const acquired = await require('./collector').collectPackage({ nodeMode: input.nodeMode, context: input.context, namespaces: input.namespaces, credentialScope: input.credentialScope, expectedClusterFingerprint: input.expectedClusterFingerprint, kubeconfig: options.kubeconfig,
            enabled: Boolean(options.allowLive), kubectl: options.kubectl, run: options.runKubectl, now: now() });
        const { snapshot, raw } = acquired;
        collectedObservations.set(snapshot.digest, raw); persistInput(raw);
        if (snapshots.size >= 32) fail('Snapshot limit reached', 'capacity-limit');
        snapshots.set(snapshot.digest, snapshot);
        persistContexts();
        return snapshot;
    }
    function importTelemetry(input) {
        const ctx = context(input);
        const telemetry = require('./telemetry');
        const key = `${ctx.snapshot.digest}:${ctx.workloadId}`;
        const previous = importedTelemetry.get(key) || {};
        let value;
        if (input.type === 'prometheus') {
            const expected = { namespace: ctx.workload.namespace, deployment: ctx.workload.name };
            for (const [key, expectedValue] of Object.entries(expected)) {
                if (input.options?.requiredLabels?.[key] !== undefined && input.options.requiredLabels[key] !== expectedValue) fail('Telemetry label mapping conflicts with the selected workload', 'environment-mismatch');
            }
            if (ctx.snapshot.digest === archive?.snapshot.digest) fail('The retained checkout workload cannot accept imported telemetry');
            value = telemetry.importPrometheus(input.data, { ...input.options,
                requiredLabels: { ...input.options?.requiredLabels, ...expected },
                environmentId: ctx.snapshot.environmentId, workloadId: ctx.workloadId, now: now(), mode: 'import' });
        }
        else if (input.type === 'opentelemetry') {
            if (ctx.snapshot.digest === archive?.snapshot.digest) fail('The retained checkout workload cannot accept imported traces');
            const mappings = {};
            for (const [serviceName, mapping] of Object.entries(input.options?.serviceMappings || {})) {
                const target = ctx.snapshot.workloads.find(w => w.id === mapping.workloadId);
                if (!target || (mapping.namespace && mapping.namespace !== target.namespace)
                    || (mapping.deploymentName && mapping.deploymentName !== target.name)) fail('Trace service mapping crosses the selected environment/workload identities', 'environment-mismatch');
                mappings[serviceName] = { ...mapping, namespace: target.namespace, deploymentName: target.name };
            }
            value = telemetry.importOpenTelemetry(input.data, { ...input.options, serviceMappings: mappings,
                environmentId: ctx.snapshot.environmentId, workloadId: ctx.workloadId, now: now(), mode: 'import' });
        }
        else fail('Select prometheus or opentelemetry import');
        importedTelemetry.set(key, { ...previous, ...(input.type === 'prometheus' ? {
            metrics: { ...previous.metrics, [value.metric]: value },
            ...(['cpu-usage-cores','cpu-usage-millicores'].includes(value.metric) ? { history: value } : {}) } : { traceEdges: value.callEdges || [] }) });
        contexts.delete(key);
        persistContexts();
        return value;
    }
    function importMetrics(input) {
        const ctx = context(input), key = `${ctx.snapshot.digest}:${ctx.workloadId}`;
        if (ctx.snapshot.digest === archive?.snapshot.digest) fail('The retained checkout cannot accept imported telemetry');
        const value = imports.importMetrics(input.data, { snapshot: ctx.snapshot, workload: ctx.workload, now: now() });
        persistInput(input.data);
        importedTelemetry.set(key, { ...(importedTelemetry.get(key) || {}), ...value });
        contexts.delete(key); persistContexts();
        return workspace(input);
    }
    function importStaging(input) {
        const ctx = selected(input);
        if (ctx.archive) fail('The frozen archive cannot be extended or replaced by new imported measurements');
        const value = imports.importStaging(input.data, { ...ctx, now: now() });
        const key = `${ctx.snapshot.digest}:${ctx.workloadId}:${ctx.candidate.manifestDigest}`;
        const prior = importedStaging.get(key);
        if (prior && prior.inputDigest !== value.inputDigest) fail('Staging evidence already exists for this identity; use a new snapshot/experiment rather than overwrite evidence');
        persistInput(input.data);
        importedStaging.set(key, value); persistContexts();
        return { imported: true, experimentId: value.experimentId, windows: value.windows, candidateManifestDigest: value.candidateManifestDigest, advisoryOnly: true };
    }
    function workspace(input = {}) {
        const ctx = context(input), key = `${ctx.snapshot.digest}:${ctx.workloadId}`;
        const value = importedTelemetry.get(key);
        const generated = generate(input);
        const graph = buildGraph({ ...ctx, traceEdges: value?.traceEdges || [] });
        return { snapshot: ctx.snapshot, workloadId: ctx.workloadId, candidates: generated.candidates, generation: generated, graph,
            telemetry: { sourceMode: value?.sourceMode || value?.history?.provenance?.mode || null,
                metrics: Object.fromEntries(Object.entries(value?.metrics || {}).map(([name, m]) => [name, { metric: m.metric, unit: m.unit, definition: m.definition || null, distribution: m.distribution, coverage: m.coverage, observedAt: m.coverage.to, ageMs: now() - Date.parse(m.coverage.to), stale: now() - Date.parse(m.coverage.to) > require('./freshness').history, counterResets: m.counterResets, provenance: m.provenance }])), historySummary: generated.historySummary },
            measurements: [...importedStaging.values()].filter(v => v.snapshotDigest === ctx.snapshot.digest && v.workloadId === ctx.workloadId).flatMap(v => v.windows),
            environments: [...snapshots.values()].map(s => ({ digest: s.digest, environmentId: s.environmentId, label: s.clusters?.[0]?.name || s.environmentId, mode: s.provenance.mode, observedAt: s.observedAt })), persistenceWarnings, advisoryOnly: true };
    }
    function observations(input = {}) {
        const ctx = context(input), reference = ctx.snapshot.provenance.sourceRefs.find(r => r.kind === 'namespace-scoped-kubernetes-collection');
        let raw = collectedObservations.get(ctx.snapshot.digest) || null;
        if (!raw && reference?.digest && stateDirectory && /^[a-f0-9]{64}$/.test(reference.digest)) {
            const stored = JSON.parse(fs.readFileSync(path.join(stateDirectory, 'evidence', reference.digest + '.json'), 'utf8'));
            if (digest(stored) !== reference.digest) fail('Retained collected observation digest changed');
            raw = stored;
        }
        const report = { kind: 'cloudproof.infrastructure-advisory', schemaVersion: 1, id: 'assessment-' + digest({ snapshot: ctx.snapshot.digest, implementation: identity.sourceDigest }),
            snapshotDigest: ctx.snapshot.digest, environmentId: ctx.snapshot.environmentId, workloadId: ctx.workloadId, status: 'Inconclusive',
            currentConfiguration: ctx.workload.resources, workload: { uid: ctx.workload.uid, name: ctx.workload.name, namespace: ctx.workload.namespace, resourceVersion: ctx.workload.resourceVersion },
            observedAt: ctx.snapshot.observedAt, consistency: ctx.snapshot.consistency || null, coverage: ctx.snapshot.capabilities,
            supportingObservations: raw, missingEvidence: ['Current complete placement accounting.', 'Mapped historical demand and exact candidate performance evidence.'],
            source: ctx.snapshot.provenance, implementation: { revision: identity.revision, sourceDigest: identity.sourceDigest },
            statement: 'Read-only observations, not a rightsizing recommendation or SLO certification. Separate List reads are not an atomic cluster snapshot.', productionApproval: false, automaticSync: false };
        assertNoSecrets(report);
        return { ...report, readerDigest: digest(report) };
    }
    function sharedPlan(input) {
        object(input);
        const ids=input.decisionIds;
        if (Object.keys(input).length!==1 || !Array.isArray(ids) || !ids.length || ids.length>12 ||
            ids.some(id=>typeof id!=='string' || !/^decision-[a-f0-9]{64}$/.test(id)) || new Set(ids).size!==ids.length)
            fail('Supply one to twelve distinct saved decision IDs only.');
        // Anchor deadlines before checking the first ID. A window expiring while
        // later IDs are checked must invalidate the whole batch, including staging.
        const started=now();
        const entries=ids.map(id=>{
            const decision=getDecision(id);
            const ctx=selected(decision);
            const history=importedTelemetry.get(ctx.snapshot.digest+':'+ctx.workloadId)?.history;
            return {...ctx,decision,history};
        });
        const result=require('./shared-plan').buildSharedPlan(entries,started);
        const finished=now();
        if (finished<started || finished>=Date.parse(result.report.expiresAt))
            fail('Evidence expired or clock changed during review. Re-evaluate the candidates.');
        if (entries.some(e=>e.decision.mode==='current' && e.decision.verdicts.placement.status==='Pass') &&
            result.report.placement.expired) fail('Placement expired during review. Re-evaluate the candidates.');
        return result;
    }
    function sharedExample(input) {
        object(input);
        if (Object.keys(input).length!==1 || !['limited','complete','constrained'].includes(input.coverage)) fail('Choose a sample inventory scope.');
        // Keep the example out of the active workspace, including the on-disk context store.
        const at=now();
        const demo=archive ? createDecisionService({root,persist:false,allowLive:false,now:at}) : createReviewWorkspace({now:at});
        const f=require('../../tools/fixtures/cloudproof-infrastructure').fixture(new Date(at).toISOString());
        if (input.coverage==='limited') {
            f.inventory.scope.globalPodAccounting=false;
            f.inventory.scope.assertion='Synthetic incomplete reservation coverage.';
        } else if (input.coverage==='constrained') {
            // First node has 400m free for a 600m request. The other is cordoned.
            const [busy,cordoned]=f.inventory.objects.nodes.items;
            busy.status.allocatable.cpu='1';
            cordoned.spec.unschedulable=true;
        }
        const snapshot=demo.importSnapshot({snapshot:f.inventory,environmentId:f.environmentId,telemetry:f.telemetry});
        const scope={snapshotDigest:snapshot.digest,workloadId:snapshot.workloads[0].id};
        const decisionIds=demo.generate(scope).candidates.map(c=>demo.evaluate({...scope,candidateId:c.id}).id);
        const result=demo.sharedPlan({decisionIds});
        result.examples=decisionIds.map(decisionId=>demo.placementReview({decisionId}));
        result.sampleRequests=decisionIds.map(decisionId=>demo.evidenceRequest({decisionId,contract:{
            slo:{id:'demo-p99',latencyTargetMs:100,maxErrorRatio:0.01},
            loadProfile:{id:'demo-load',type:'fixed-rate-complete-window',requestsPerSecond:20},
            durationSeconds:8
        }}));
        return result;
    }
    function costLedger(input) {
        object(input);
        return require('./cost-ledger').buildLedger(input, { root, getDecision });
    }
    // Only outstanding requests and preview digests live in memory. The raw
    // response reaches the evidence store only on an explicit verified import.
    const handoffs=new Map();
    const handoff=require('./handoff');
    function handoffContext(id) {
        handoff.check(typeof id==='string' && /^decision-[a-f0-9]{64}$/.test(id),'Use an exact saved decision ID.');
        const decision=getDecision(id);
        const ctx=selected(decision);
        const history=importedTelemetry.get(ctx.snapshot.digest+':'+ctx.workloadId)?.history;
        return {...ctx,decision,history};
    }
    function evidenceRequest(input) {
        object(input);
        handoff.exact(input,Object.hasOwn(input,'contract')?['decisionId','contract']:['decisionId'],'Supply one decision and optional measurement contract.');
        const ctx=handoffContext(input.decisionId);
        const at=now(), request=handoff.issue(ctx,input.contract,at);
        assertNoSecrets(request);
        for (const [key,row] of handoffs) if (Date.parse(row.request.expiresAt)<=at) handoffs.delete(key);
        if (request.status==='Ready') {
            handoff.check(handoffs.size<128 || handoffs.has(request.requestDigest),'Too many pending requests. Wait for earlier requests to expire.');
            handoffs.set(request.requestDigest,{request:clone(request)});
        }
        return request;
    }
    function resumeHandoff(input) {
        object(input);
        handoff.exact(input,['decisionId','requestDigest'],'Select a request for this decision.');
        const row=handoffs.get(input.requestDigest);
        handoff.check(row && row.request.decisionId===input.decisionId,'Request not found in this session for this decision.');
        const ctx=handoffContext(input.decisionId);
        handoff.check(ctx.decision.contentDigest===row.request.decisionDigest && !ctx.staging &&
            now()>=Date.parse(row.request.issuedAt) && now()<Date.parse(row.request.expiresAt),
            'Request expired or evidence changed. Re-evaluate before collecting new evidence.');
        return clone(row.request);
    }
    function verifyHandoff(input,accept) {
        object(input);
        handoff.exact(input,accept?['decisionId','requestDigest','data','checkDigest']:['decisionId','requestDigest','data'],
            'Supply the exact decision, request and response. Import also requires the latest preview digest.');
        const row=handoffs.get(input.requestDigest);
        handoff.check(row && row.request.decisionId===input.decisionId,'Request not found in this session for this decision.');
        const ctx=handoffContext(input.decisionId);
        handoff.check(ctx.decision.contentDigest===row.request.decisionDigest && !ctx.staging,'Decision or staging evidence changed. Evaluate again.');
        if (!accept) row.checkDigest=null;
        const result=handoff.inspect(ctx,row.request,input.data,now());
        assertNoSecrets(result);
        if (!accept) {
            row.checkDigest=result.checkDigest;
            return result;
        }
        handoff.check(!result.previewOnly && result.status==='Matched','Only a complete non-fixture response can be imported.');
        handoff.check(input.checkDigest===row.checkDigest && row.checkDigest===result.checkDigest,
            'Response changed or preview missing. Check the exact file again.');
        const imported=importStaging({snapshotDigest:ctx.snapshot.digest,workloadId:ctx.workloadId,
            candidateId:ctx.candidate.id,data:input.data});
        handoffs.delete(input.requestDigest);
        return {imported:imported.imported,requestDigest:input.requestDigest,checkDigest:result.checkDigest,
            responseDigest:result.responseDigest,decisionId:input.decisionId,advisoryOnly:true,productionApproval:false};
    }
    function checkHandoff(input) { return verifyHandoff(input,false); }
    function acceptHandoff(input) { return verifyHandoff(input,true); }

    function placementReview(input) {
        object(input);
        if (Object.keys(input).length!==1 || typeof input.decisionId!=='string' || !/^decision-[a-f0-9]{64}$/.test(input.decisionId))
            fail('Provide only the exact saved decision ID.');
        const decision=getDecision(input.decisionId);
        const result=require('./evaluator').explainPlacement({...selected(decision),decision,reviewedAt:now()});
        assertNoSecrets(result.report);
        return result;
    }
    function decisionReview(input) {
        object(input);
        const { decisionId, advanceMs = 0 } = input;
        if (Object.keys(input).some(k => !['decisionId', 'advanceMs'].includes(k)) ||
            typeof decisionId !== 'string' || !/^decision-[a-f0-9]{64}$/.test(decisionId) ||
            !Number.isSafeInteger(advanceMs) || advanceMs < 0 || advanceMs > 86400000)
            fail('Provide an exact decision ID and a forward interval of 0 to 86400000 milliseconds.');
        const decision = getDecision(decisionId);
        const ctx = selected(decision);
        const history = importedTelemetry.get(ctx.snapshot.digest + ':' + ctx.workloadId)?.history;
        const report = require('./decision-review').reviewDecision({ ...ctx, decision, history, advanceMs });
        assertNoSecrets(report);
        return report;
    }
    function compareSnapshots(input) {
        object(input);
        let saved = input.decisionId ? decisions.get(input.decisionId) || readStored(input.decisionId) : null;
        if (input.decisionId && (!saved || !verify(saved))) fail('Unknown saved decision');
        if (saved && input.beforeSnapshotDigest && saved.snapshotDigest !== input.beforeSnapshotDigest)
            fail('Saved decision and comparison baseline are different snapshots');
        const before = snapshots.get(saved?.snapshotDigest || input.beforeSnapshotDigest), after = snapshots.get(input.afterSnapshotDigest);
        if (!before || !after) fail('Both exact snapshot identities must be registered');
        return require('./kubernetes-conformance').compareSnapshots(before, after, saved);
    }
    function inspectPolicy(input = {}) {
        object(input);
        return require('./probes').inspectHistoricalPolicy({ root, policy: input.policy, caseId: input.caseId,
            budgetSeconds: input.budgetSeconds, index: input.index, reveal: input.reveal === true });
    }
    function bootstrap() {
        const candidates = generate({});
        const graph = buildGraph({ snapshot: archive.snapshot, archive });
        const result = { schema: 'cloudproof.decision-platform.v1', schemaVersion: 1,
            implementation: identity, advisoryOnly: true, productionApproval: false,
            archive: { id: archive.id, runId: archive.runId, contentDigest: archive.contentDigest, environmentId: archive.environmentId,
                servingEnvironmentId: archive.servingEnvironmentId, workloadId: archive.workloadId,
                provenance: archive.provenance, integrity: archive.integrity, historicalMapping: archive.historicalMapping },
            environments: [...snapshots.values()].map(s => ({ digest: s.digest, environmentId: s.environmentId, label: s.clusters?.[0]?.name || s.environmentId, mode: s.provenance.mode, observedAt: s.observedAt })), persistenceWarnings,
            snapshot: archive.snapshot, history: { ...archive.history, records: undefined },
            candidates: candidates.candidates, graph, replay: structuredClone(replay), measurements: archive.measurements, timeline: archive.timeline,
            originalDecisions: archive.originalDecisions.map(({ input, ...summary }) => summary), recordedOutcome: archive.outcome, protocol: archive.protocol,
            capabilities: { archive: 'verified-retained-evidence', importedInventory: 'functional',
                connectedInventory: options.allowLive ? 'read-only-opt-in' : 'disabled', prometheus: 'file-import',
                openTelemetry: 'file-import', liveStaging: 'unavailable', independentStageB: 'not-executed',
                providerWrites: 'absent', automaticArgoSync: 'absent', billing: 'unsupported', gpu: 'preserved-fixtures-only' },
            policies: require('./probes').policyCatalog(),
            research: { stageA: 'Primary improvement hypothesis not met; B5 and bisection 5/8, GP 6/8 at tight budget.',
                stageB: 'NO-GO: no independently verified native Linux lab.', policyTuning: false } };
        delete result.history.records;
        assertNoSecrets(result);
        return result;
    }
    if (!archive) return { generate, evaluate, placementReview, getDecision, sharedPlan, sharedExample, evidenceRequest, previewSnapshot, importSnapshot, workspace, observations };
    return { bootstrap, generate, evaluate, decisionReview, placementReview, getDecision, checkDecision, exportDecision, outcome,
        plan, inspectPolicy, costLedger, sharedPlan, sharedExample, evidenceRequest, resumeHandoff, checkHandoff, acceptHandoff, previewSnapshot, importSnapshot, importTelemetry, importMetrics, importStaging, workspace, observations, compareSnapshots, connect, identity };
}

function createDecisionApiHandler(service) {
    const { readJson } = require('../cloudproof-product/service');
    const send = (res, status, value) => {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        res.end(JSON.stringify(value));
    };
    return async function handle(req, res) {
        const url = new URL(req.url, 'http://localhost');
        if (!url.pathname.startsWith('/api/v2/')) return false;
        try {
            if (req.headers?.origin && new URL(req.headers.origin).host !== req.headers.host) { send(res, 403, { error: { code: 'cross-origin-denied', message: 'Use the same-origin local application.' } }); return true; }
            if (req.method === 'GET') {
                if (url.pathname === '/api/v2/bootstrap') send(res, 200, service.bootstrap());
                else if (url.pathname === '/api/v2/example') send(res, 200,
                    require('../../tools/fixtures/cloudproof-infrastructure').fixture(new Date().toISOString()));
                else if (url.pathname.startsWith('/api/v2/decisions/')) send(res, 200, service.getDecision(decodeURIComponent(url.pathname.split('/').pop())));
                else send(res, 404, { error: { code: 'not-found', message: 'Unknown decision API route' } });
            } else if (req.method === 'POST') {
                if (req.headers['content-type'] && !req.headers['content-type'].startsWith('application/json')) fail('Content-Type must be application/json');
                const routes = { '/api/v2/candidates': 'generate', '/api/v2/evaluate': 'evaluate', '/api/v2/export': 'exportDecision',
                    '/api/v2/decision/placement': 'placementReview', '/api/v2/decision/review': 'decisionReview', '/api/v2/decision/check': 'checkDecision', '/api/v2/outcome': 'outcome', '/api/v2/probes/plan': 'plan', '/api/v2/probes/ledger': 'costLedger',
                    '/api/v2/handoff/request': 'evidenceRequest', '/api/v2/handoff/resume': 'resumeHandoff', '/api/v2/handoff/check': 'checkHandoff', '/api/v2/handoff/accept': 'acceptHandoff',
                    '/api/v2/probes/shared': 'sharedPlan', '/api/v2/probes/shared-example': 'sharedExample',
                    '/api/v2/inventory/observations': 'observations', '/api/v2/snapshots/compare': 'compareSnapshots', '/api/v2/workspace': 'workspace', '/api/v2/metrics/import': 'importMetrics', '/api/v2/staging/import': 'importStaging',
                    '/api/v2/inventory/preview': 'previewSnapshot', '/api/v2/inventory/import': 'importSnapshot', '/api/v2/inventory/connect': 'connect', '/api/v2/telemetry/import': 'importTelemetry',
                    '/api/v2/policies/history': 'inspectPolicy' };
                if (!routes[url.pathname]) send(res, 404, { error: { code: 'not-found', message: 'Unknown decision API route' } });
                else send(res, 200, await service[routes[url.pathname]](await readJson(req)));
            } else send(res, 405, { error: { code: 'method-not-allowed', message: 'Use GET or POST' } });
        } catch (error) {
            const statuses = { 'payload-too-large': 413, 'provider-disabled': 503, 'provider-disconnected': 503,
                'environment-mismatch': 409, 'snapshot-mismatch': 409, 'decision-mismatch': 409, 'candidate-missing': 404, 'decision-missing': 404 };
            send(res, statuses[error.code] || 400, { error: { code: error.code || 'invalid-input', message: error.message }, advisoryOnly: true });
        }
        return true;
    };
}

module.exports = { createReviewWorkspace, createDecisionService, createDecisionApiHandler, implementationIdentity };
