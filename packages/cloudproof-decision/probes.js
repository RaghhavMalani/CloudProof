'use strict';

// This module plans product work and inspects immutable research receipts. It
// never acquires Kubernetes data, starts a cluster, or re-fits a research policy.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { seal, validate, digest, assertNoSecrets } = require('./contracts');
const { clone, provenance } = require('./provenance');

const FIXED = Object.freeze({
    stageARevision: 'aa7796c45dbe5d704e2a031e3c4f21e6140bd62d',
    freezeRevision: '6b2201f25c5a1da62d6fcf26ae0a9ad12cb57e64',
    releaseManifestSha256: 'c52a3d2506412bb3cae1c89a0819117648169b5e17915c025211c21a1b0d48b9',
    protocolSha256: '0c9e1455faf84344ed30f85d805e5fe3db3478f8a520a1b41c45b37880b39f61',
    policySha256: '1f1ea2d20e793ac846d4f055afefd206ac266a9f92dd4460306e126cc1849874',
    trainingModelSha256: '3410730d215cb173c4e1b306b1c996ee672c1cfc16154b9008579b7fd28ccad0',
});
const POLICY_ROWS = Object.freeze([
    { id: 'cheapest-first', code: 'B0', label: 'Cheapest-first', productApplicable: true,
        rationale: 'Transparent prerequisite order; verified matched estimates take precedence only within the same cost scope.' },
    { id: 'history-seeded-bisection', code: 'B1', label: 'History-seeded bisection', productApplicable: false,
        rationale: 'The frozen policy requires its original finite candidate grid, history and probe-state contract.' },
    { id: 'GP', code: 'B3', label: 'GP / Bayesian optimization', productApplicable: false,
        rationale: 'The frozen GP-inspired comparator requires the P06 training features and candidate cells; it is not a general calibrated model.' },
    { id: 'original-guided', code: 'B4', label: 'Original guided policy', productApplicable: false,
        rationale: 'Inspect the frozen P06 policy-level port; the original checkout proposal remains separately reproduced from its archive.' },
    { id: 'B5', code: 'B5', label: 'B5 decision-guided', productApplicable: false,
        rationale: 'Uncalibrated action-value heuristic. Stage A did not show the primary improvement; no cross-domain prior is invented.' },
].map(row => Object.freeze(row)));
const ALIASES = Object.freeze({ B0: 'cheapest-first', B1: 'history-seeded-bisection', B3: 'GP', B4: 'original-guided',
    gp: 'GP', 'gp-bayesian': 'GP', bisection: 'history-seeded-bisection', guided: 'original-guided', b5: 'B5' });
const PROBE_ORDER = ['placement-refresh', 'readiness', 'rollout-replay', 'staging-latency'];

function policyCatalog() {
    return POLICY_ROWS.map(row => ({ ...row, historicalInspectionAvailable: true,
        productScope: row.productApplicable ? 'Conservative product baseline; not a performance-superiority claim.' : 'Frozen P06 inspection only until an explicitly compatible protocol/model exists.',
        productionApproval: false }));
}
function resolvePolicy(value = 'cheapest-first') {
    if (typeof value !== 'string') return null;
    const id = Object.hasOwn(ALIASES, value) ? ALIASES[value] : value;
    const row = POLICY_ROWS.find(row => row.id === id);
    return row ? { ...row } : null;
}
function fault(message, code = 'invalid-probe') { throw Object.assign(new Error(message), { code }); }
function accounting() {
    return { estimateSeconds: null, measuredLocalExecutionSeconds: null,
        recordedLocalFixtureExecutionSeconds: null, recordedFixtureReplayAccountingSeconds: null,
        remoteStagingExecutionSeconds: null, modeledTimelineMilliseconds: null,
        statement: 'Cost estimates, recorded local execution, modeled time and new remote execution are distinct. Missing costs remain null.' };
}
function makeProbe(type, { snapshot, candidate, decision, reason, environment = {} }) {
    const executable = type === 'rollout-replay' && environment.localReplayAvailable !== false;
    const executionClass = type === 'rollout-replay' ? 'local-model-replay'
        : type === 'placement-refresh' ? 'read-only-inventory-refresh' : 'disposable-staging';
    const target = {
        'placement-refresh': 'Current eligible capacity, complete resource accounting and supported scheduling constraints.',
        'rollout-replay': 'Availability/completion under explicitly modeled placement and startup orderings.',
        readiness: 'Cold-start/readiness duration for the exact image, resources and generation.',
        'staging-latency': 'Candidate-specific request latency/errors under matched load and a defensible repeated-window sampling design.',
    }[type];
    const prerequisites = {
        'placement-refresh': ['Explicit read-only context', 'Nodes/pods/controllers permission', 'Coherent collection timestamps'],
        'rollout-replay': ['Supported placement model', 'Explicit rollout and resource configuration', 'Declared disturbance scope'],
        readiness: ['Explicit disposable test context', 'Fresh owned pod generation', 'Qualified host and measured execution adapter'],
        'staging-latency': ['Explicit disposable test context', 'Passing applicable hard gates', 'Matched code/load/resource identity', 'Justified sampling contract'],
    }[type];
    return seal('VerificationProbe', { id: `probe-${digest({ type, snapshot: snapshot.digest, candidate: candidate.contentDigest }).slice(0, 32)}`,
        environmentId: snapshot.environmentId, snapshotDigest: snapshot.digest, workloadId: candidate.workloadId,
        candidateId: candidate.id, candidateManifestDigest: candidate.manifestDigest,
        derivedFrom: { decisionId: decision.id, decisionContentDigest: decision.contentDigest },
        probeType: type, type, state: 'Planned', targetUncertainty: target, preconditions: prerequisites,
        rationale: reason, expectedCostSeconds: null, measuredElapsedSeconds: null,
        costEstimate: { seconds: null, source: 'No verified, applicable live calibration is connected.', scope: 'unavailable', unit: 'elapsed-seconds' },
        accounting: accounting(), executable,
        execution: { executable, class: executionClass,
            reason: executable ? 'Only the declared bounded local model may execute; its result is not live rollout evidence.'
                : type === 'placement-refresh' ? 'Read-only refresh must be explicitly invoked through the opted-in inventory adapter.'
                    : 'A qualified disposable environment and a measured staging/readiness adapter are unavailable.',
            infrastructureWrites: false, automaticExecution: false },
        failureHandling: 'Retain failure/late receipts; missing or unsupported evidence remains Inconclusive. Never promote automatically.',
        provenance: provenance('unavailable', [], ['This is a plan, not an acquired result. No cost estimate is inferred from a model timeline.']),
        productionApproval: false, automaticSync: false });
}

function planNextProbe({ snapshot, candidate, archive = null, decision, policy = 'cheapest-first', environment = {} } = {}) {
    validate('InfrastructureSnapshot', snapshot);
    validate('OptimizationCandidate', candidate);
    validate('VerificationDecision', decision);
    if (candidate.environmentId !== snapshot.environmentId || decision.environmentId !== snapshot.environmentId
        || decision.candidateId !== candidate.id || candidate.baseSnapshotDigest !== snapshot.digest) fault('Probe planning crosses evidence identity', 'environment-mismatch');
    const selectedPolicy = resolvePolicy(policy);
    const missing = clone(decision.missingEvidence || []);
    const base = { state: 'Inconclusive', selectedProbe: null, availableProbes: [], missingEvidence: missing,
        policy: selectedPolicy ? { ...selectedPolicy } : { id: 'unsupported', label: 'Unknown policy', productApplicable: false },
        noAvailableProbeCanResolve: false, productionApproval: false, automaticExecution: false,
        research: 'P06 primary improvement was not met; no policy is automatically trusted based on its name.' };
    if (!selectedPolicy) return { ...base, reason: 'Policy selection failed: unknown policy. The decision is unchanged.', noAvailableProbeCanResolve: true, failureCode: 'unsupported-policy' };
    if (!selectedPolicy.productApplicable) return { ...base,
        reason: `The checkout/import candidate space does not match the frozen ${selectedPolicy.code} candidate/model contract. No score or probability is substituted.`,
        noAvailableProbeCanResolve: true, historicalInspection: { available: true, policy: selectedPolicy.code,
            scope: 'Read-only original Stage A selections and receipt replay; not a new experiment.', stageARevision: FIXED.stageARevision },
        nextRequirement: 'Use the conservative baseline for product plans, or inspect the original policy under its frozen P06 conditions.' };
    if (Object.values(decision.verdicts).some(v => (typeof v === 'string' ? v : v.status) === 'Fail')) return { ...base,
        state: 'Rejected', reason: 'A violating witness already rejects this configuration within its recorded scope. A new probe cannot erase that witness; inspect another configuration or a separately identified experiment.',
        noAvailableProbeCanResolve: true };
    const verdict = objective => decision.verdicts[objective]?.status || decision.verdicts[objective] || 'Inconclusive';
    const needed = [];
    if (missing.some(m => m.objective === 'source') || ['Inconclusive', 'Unsupported'].includes(verdict('placement')) || (!missing.length && snapshot.stale)) needed.push(['placement-refresh', missing.some(m => m.objective === 'source') ? 'Replace illustrative infrastructure with a real, complete read-only inventory before a real recommendation.' : 'Current placement evidence is missing, unsupported or stale. Historical support does not reserve present capacity.']);
    if (missing.some(m => /readiness|cold/i.test(m.objective || m.reason || ''))) needed.push(['readiness', 'A separately measured cold-start/readiness observation is required.']);
    if (['Inconclusive', 'Unsupported'].includes(verdict('rollout'))) needed.push(['rollout-replay', 'Rollout feasibility is unresolved under the supported model.']);
    if (['Inconclusive', 'Unsupported'].includes(verdict('latency')) || ['Inconclusive', 'Unsupported'].includes(verdict('errors'))
        || decision.overall === 'Conditional') needed.push(['staging-latency', 'Matching latency/error evidence is missing, insufficient or near the SLO boundary.']);
    const probeEnvironment = { ...environment, localReplayAvailable: environment.localReplayAvailable !== false
        && verdict('placement') === 'Pass' && verdict('rollout') !== 'Unsupported' };
    const probes = needed.map(([type, reason]) => makeProbe(type, { snapshot, candidate, decision, reason, environment: probeEnvironment }));
    probes.sort((a, b) => PROBE_ORDER.indexOf(a.probeType) - PROBE_ORDER.indexOf(b.probeType));
    if (!probes.length) return { ...base, state: 'NoFurtherProbe', reason: 'The available evidence supports this scoped recorded decision. A different environment or future promotion requires fresh independent evidence.',
        noAvailableProbeCanResolve: false };
    const selected = probes[0];
    return { ...base, state: 'Planned', selectedProbe: selected, availableProbes: probes,
        reason: `Cheapest-first uses a transparent prerequisite order because no comparable, applicable live cost estimates are available. ${selected.rationale}`,
        noAvailableProbeCanResolve: !probes.some(p => p.executable),
        currentEnvironmentCanResolve: probes.every(p => p.executable),
        currentlyExecutableProbeTypes: probes.filter(p => p.executable).map(p => p.probeType),
        unresolvedAfterAvailableProbes: probes.filter(p => !p.executable).map(p => ({ probeType: p.probeType, reason: p.execution.reason })),
        scope: archive ? 'Plan derived from verified archived findings; no live probe executed.' : 'Plan derived from imported/connected inventory; no application result is inferred.' };
}

function sha(bytes) { return crypto.createHash('sha256').update(bytes).digest('hex'); }
function readPinned(root, relative, expected) {
    let bytes;
    try { bytes = fs.readFileSync(path.join(root, ...relative.split('/'))); }
    catch { fault('A required frozen artifact is unavailable; use the retained source/evidence workspace.', 'research-unavailable'); }
    if (sha(bytes) !== expected) fault('Frozen research artifact hash differs; inspection refused', 'research-integrity');
    return bytes;
}
function inspectHistoricalPolicy({ root = path.resolve(__dirname, '../..'), policy = 'B5', caseId = 'heldout-2-1', budgetSeconds = 1.029, index = 0, reveal = false } = {}) {
    const row = resolvePolicy(policy);
    if (!row) fault('Unknown historical policy', 'unsupported-policy');
    if (!/^heldout-[0-3]-[01]$/.test(caseId) || ![1.029, 2.058].includes(Number(budgetSeconds))
        || !Number.isInteger(Number(index)) || Number(index) < 0 || Number(index) > 8192 || typeof reveal !== 'boolean') fault('Unsupported historical inspection coordinates');
    const protocol = JSON.parse(readPinned(root, 'research/p06/frozen-protocol.json', FIXED.protocolSha256));
    readPinned(root, 'research/p06/policies.py', FIXED.policySha256);
    const model = JSON.parse(readPinned(root, 'research/p06/evidence/calibration/training-model.json', FIXED.trainingModelSha256));
    const manifest = JSON.parse(readPinned(root, 'research/p06/evidence/release-manifest.json', FIXED.releaseManifestSha256));
    const hashes = new Map(manifest.files.map(file => [file.path, file.sha256]));
    const folder = `research/p06/evidence/stage-a/sessions/${caseId}/budget-${Number(budgetSeconds)}/${row.code}`;
    const sessionPath = `${folder}/session.json`;
    if (!hashes.has(sessionPath)) fault('Recorded session is unavailable', 'research-unavailable');
    const session = JSON.parse(readPinned(root, sessionPath, hashes.get(sessionPath)));
    const entry = session.ledger[Number(index)];
    if (!entry) fault('Selection index is outside this recorded session', 'selection-missing');
    const selectionPath = `${folder}/${String(entry.index).padStart(4, '0')}-selection.json`;
    if (!hashes.has(selectionPath)) fault('Recorded selection is unavailable', 'research-unavailable');
    const selection = JSON.parse(readPinned(root, selectionPath, hashes.get(selectionPath)));
    for (const key of ['action', 'visibleView', 'viewDigest', 'initialEvidenceHash', 'trainingModelDigest', 'selectedAtUtc', 'selectedMonotonicNs']) {
        if (digest(selection[key]) !== digest(entry[key])) fault('Selection differs from the frozen ledger', 'research-integrity');
    }
    if (BigInt(entry.receivedMonotonicNs) <= BigInt(entry.selectedMonotonicNs)) fault('Recorded receipt ordering is invalid', 'research-integrity');
    const estimate = model.cells[entry.action.candidateId]?.meanCostSeconds[entry.action.probe];
    const result = { schema: 'cloudproof.recorded-policy-inspection.v1', retrospective: true, acquisitionExecuted: false,
        policy: { ...row }, caseId, budgetSeconds: Number(budgetSeconds), index: entry.index,
        selection: { action: clone(entry.action), selectedAt: entry.selectedAtUtc,
            selectedMonotonicNs: String(entry.selectedMonotonicNs), viewDigest: entry.viewDigest,
            observationCountBefore: entry.observationCountBefore, initialEvidenceHash: entry.initialEvidenceHash,
            trainingModelDigest: entry.trainingModelDigest },
        visiblePolicyInput: clone(selection.visibleView),
        costEstimate: { seconds: estimate ?? null, source: 'Frozen training mean for this exact P06 candidate/probe cell.',
            scope: 'Stage A local synthetic/replay acquisition; not remote staging', unit: 'elapsed-seconds' },
        accounting: accounting(), resultRevealed: reveal, observation: null,
        evidence: { stageARevision: FIXED.stageARevision, freezeRevision: FIXED.freezeRevision,
            protocolSha256: FIXED.protocolSha256, policySha256: FIXED.policySha256,
            session: { path: sessionPath, sha256: hashes.get(sessionPath) }, selection: { path: selectionPath, sha256: hashes.get(selectionPath) } },
        limitations: ['Inspection does not rerun acquisition or tune the policy.', 'Only the recorded prefix was available at selection.',
            'Held-out results are not supplied to an acquisition policy.', 'B5 value scores are not calibrated probabilities.',
            'Stage A used measured local fixture-processing elapsed time; independent Stage B did not run.'],
        productionApproval: false };
    result.accounting.estimateSeconds = estimate ?? null;
    if (reveal) {
        const relative = `${folder}/${entry.resultReceipt.path}`;
        if (!hashes.has(relative)) fault('Recorded result receipt is unavailable', 'research-unavailable');
        const raw = readPinned(root, relative, hashes.get(relative));
        if (sha(raw) !== entry.resultReceipt.sha256) fault('Receipt checksum differs', 'research-integrity');
        const decoded = zlib.gunzipSync(raw);
        if (sha(decoded) !== entry.resultReceipt.decodedSha256) fault('Decoded result checksum differs', 'research-integrity');
        const observation = JSON.parse(decoded);
        result.receipt = { receivedAt: entry.receivedAtUtc, receivedMonotonicNs: String(entry.receivedMonotonicNs),
            path: relative, sha256: sha(raw), countedInDecision: entry.countedInDecision, censored: !entry.countedInDecision };
        result.observation = { status: observation.status, probe: observation.probe, candidateId: observation.candidateId,
            source: observation.source || observation.cost?.kind || 'Recorded Stage A probe',
            blockCount: Array.isArray(observation.blocks) ? observation.blocks.length : 0,
            measuredKubernetesReadiness: observation.measuredKubernetesReadiness === true };
        result.accounting.recordedLocalFixtureExecutionSeconds = observation.cost?.totalSeconds ?? null;
        result.accounting.recordedAcquisitionSeconds = entry.actualAcquisitionSeconds;
        result.accounting.modeledTimelineMilliseconds = observation.modeledReadinessMs ?? null;
        result.accounting.statement = 'Recorded probe-runtime and acquisition wall seconds are measured local Stage A costs. Modeled readiness milliseconds are not elapsed execution. This inspection itself runs no probe.';
    }
    assertNoSecrets(result);
    return result;
}

function defaultClock() { return { utc: new Date().toISOString(), monotonicNs: process.hrtime.bigint().toString() }; }
function stamp(clock) {
    const value = clock();
    if (!value || !Number.isFinite(Date.parse(value.utc)) || !/^\d+$/.test(String(value.monotonicNs))) fault('Invalid execution clock', 'probe-order');
    return { utc: value.utc, monotonicNs: BigInt(value.monotonicNs) };
}
function after(a, b) {
    // UTC timestamps have millisecond precision; monotonic stamps establish the
    // strict selection/acquisition/receipt/reveal ordering even within one ms.
    if (b.monotonicNs <= a.monotonicNs || Date.parse(b.utc) < Date.parse(a.utc)) fault('Probe clock did not advance in the required order', 'probe-order');
}
async function executeProbe({ probe, acquire, clock = defaultClock, persistSelection, persistReceipt, reveal, budgetSeconds = null } = {}) {
    validate('VerificationProbe', probe);
    if (!probe.execution?.executable || probe.execution.class !== 'local-model-replay' || probe.execution.infrastructureWrites !== false
        || probe.probeType !== 'rollout-replay') return seal('VerificationProbe', {
        ...probe, state: 'Unavailable', result: null, countedInDecision: false,
        acquisitionExecuted: false, productionApproval: false, automaticSync: false,
        failure: { code: 'execution-unavailable', reason: 'Only an explicitly supplied local bounded-model callback is supported. No infrastructure or remote staging action was invoked.' } });
    if (typeof acquire !== 'function') fault('A local bounded-model acquisition callback is required', 'execution-unavailable');
    if (budgetSeconds !== null && (!Number.isFinite(budgetSeconds) || budgetSeconds < 0)) fault('Invalid local execution budget');
    const selected = stamp(clock);
    let record = seal('VerificationProbe', { ...probe, state: 'Selected', selectedAt: selected.utc,
        selectedMonotonicNs: String(selected.monotonicNs), result: null, countedInDecision: false,
        acquisitionExecuted: false, productionApproval: false, automaticSync: false });
    if (persistSelection) await persistSelection(clone(record));
    const started = stamp(clock); after(selected, started);
    const selectionSeconds = Number(started.monotonicNs - selected.monotonicNs) / 1e9;
    if (budgetSeconds !== null && selectionSeconds >= budgetSeconds) return seal('VerificationProbe', {
        ...record, state: 'NotExecuted', budgetExceeded: true, totalElapsedSeconds: selectionSeconds,
        failure: { code: 'budget-exhausted-before-acquire', reason: 'Selection persistence exhausted the local budget; no acquisition or result receipt was fabricated.' } });
    let result;
    try {
        result = await acquire(clone(record));
        if (!result || typeof result !== 'object' || Array.isArray(result)
            || !['Pass', 'Fail', 'Inconclusive', 'Unsupported'].includes(result.status)
            || result.productionApproval === true || result.automaticSync === true) fault('Adapter returned an unsupported result', 'adapter-result');
        for (const [key, expected] of Object.entries({ candidateId: probe.candidateId, environmentId: probe.environmentId,
            snapshotDigest: probe.snapshotDigest, candidateManifestDigest: probe.candidateManifestDigest })) {
            if (result[key] !== undefined && result[key] !== expected) fault('Adapter result differs from the selected probe identity', 'adapter-result');
        }
        assertNoSecrets(result);
        result = clone(result);
    } catch (error) {
        result = { status: 'Inconclusive', failure: { code: /^[a-z0-9-]{1,60}$/i.test(error.code || '') ? error.code : 'adapter-failed',
            reason: 'The local probe failed; no passing evidence was inferred.' } };
    }
    const received = stamp(clock); after(started, received);
    const elapsed = Number(received.monotonicNs - started.monotonicNs) / 1e9;
    const total = Number(received.monotonicNs - selected.monotonicNs) / 1e9;
    const late = budgetSeconds !== null && total > budgetSeconds;
    record = seal('VerificationProbe', { ...record, state: late ? 'Censored' : result.failure ? 'Failed' : 'Received',
        startAt: started.utc, receiptAt: received.utc, receiptMonotonicNs: String(received.monotonicNs),
        measuredElapsedSeconds: elapsed, totalElapsedSeconds: total, result, resultDigest: digest(result), censored: late,
        countedInDecision: false, acquisitionExecuted: true, accounting: { ...accounting(), measuredLocalExecutionSeconds: elapsed,
            selectionPersistenceSeconds: selectionSeconds,
            statement: 'New monotonic local callback runtime only. No remote staging cost or modeled duration is substituted.' } });
    if (persistReceipt) await persistReceipt(clone(record));
    const revealed = stamp(clock); after(received, revealed);
    const totalWithPersistence = Number(revealed.monotonicNs - selected.monotonicNs) / 1e9;
    const receiptPersistenceSeconds = Number(revealed.monotonicNs - received.monotonicNs) / 1e9;
    // A result arriving before the deadline must still not buy free receipt
    // persistence or be revealed after its budget. The stored receipt remains
    // non-counting; only this later, on-time reveal makes evidence usable.
    if (late || (budgetSeconds !== null && totalWithPersistence > budgetSeconds)) return seal('VerificationProbe', {
        ...record, state: 'Censored', censored: true, countedInDecision: false,
        totalElapsedSeconds: totalWithPersistence, budgetExceeded: true,
        accounting: { ...record.accounting, receiptPersistenceSeconds },
        failure: { code: late ? 'local-probe-overrun' : 'budget-exhausted-before-reveal',
            reason: late ? 'The local acquisition exceeded its budget; the receipt is retained without revealing a usable result.'
                : 'Receipt persistence consumed the remaining budget; the result is retained but not revealed to the decision.' } });
    record = seal('VerificationProbe', { ...record, state: result.failure ? 'Failed' : 'Revealed', revealAt: revealed.utc,
        revealMonotonicNs: String(revealed.monotonicNs), countedInDecision: !result.failure,
        totalElapsedSeconds: totalWithPersistence, accounting: { ...record.accounting, receiptPersistenceSeconds } });
    if (reveal) await reveal(clone(record));
    return record;
}

module.exports = { policyCatalog, resolvePolicy, planNextProbe, inspectHistoricalPolicy, executeProbe, FIXED, readPinned };
