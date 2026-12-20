'use strict';

const { seal, validate, verify, digest } = require('./contracts');
const ops = require('../cloudproof-ops');
const FRESHNESS = require('./freshness');

const verdict = (status, reason, extra = {}) => ({ status, reason, evidenceRefs: [], ...extra });
const identity = value => value?.contentDigest || value?.digest;
const finite = value => typeof value === 'number' && Number.isFinite(value);

function resource(candidate, key, alias) { return candidate.resources?.[key] ?? candidate[alias || key]; }
function strategyOf(candidate) { return candidate.rollout?.rollingUpdate || candidate.rollout || candidate.manifest?.spec?.strategy?.rollingUpdate || {}; }
function scopeMatch(snapshot, candidate, archive) {
    const original = archive?.candidates?.find(item => item.id === candidate.id);
    return Boolean(original && identity(archive.snapshot) === identity(snapshot)
        && (original.manifestDigest || digest(original.manifest)) === (candidate.manifestDigest || digest(candidate.manifest))
        && archive.workloadId === candidate.workloadId);
}
function schedulingUnsupported(workload) {
    const spec = workload.manifest?.spec?.template?.spec || {};
    return [...new Set([...(workload.unsupportedPlacement || []),
        ...(spec.affinity ? ['affinity'] : []), ...(spec.topologySpreadConstraints?.length ? ['topology spread'] : []),
        ...(spec.priorityClassName ? ['priority/preemption'] : []), ...(spec.schedulingGates?.length ? ['scheduling gates'] : []),
        ...(spec.runtimeClassName ? ['runtime class'] : []), ...(spec.volumes?.some(volume => volume.persistentVolumeClaim) ? ['persistent-volume topology'] : []),
    ])];
}
function placementExclusions(node, spec) {
    const reasons=[];
    if (node.ready !== true) reasons.push('ready');
    if (node.schedulable === false) reasons.push('schedulable');
    if (!Object.entries(spec.nodeSelector || {}).every(([key, value]) => node.labels?.[key] === value)) reasons.push('selector');
    const tolerations = spec.tolerations || [];
    if ((node.taints || []).some(taint => ['NoSchedule', 'NoExecute'].includes(taint.effect) && !tolerations.some(tolerance =>
        (!tolerance.effect || tolerance.effect === taint.effect) && (tolerance.operator === 'Exists'
            ? (!tolerance.key || tolerance.key === taint.key) : tolerance.key === taint.key && tolerance.value === taint.value)))) reasons.push('taints');
    return reasons;
}
// Relaxations are private to the diagnostic replay. The verdict entry point
// never accepts a caller's choice of constraints.
function placementVerdict(input) { return placementModel(input, null); }
function explainPlacement(input) {
    return require('./placement-review').explain(input, placementModel, placementExclusions);
}
function placementModel({ snapshot, candidate, workload, historical, now }, ignore) {
    const age = now - Date.parse(snapshot.observedAt);
    if (!finite(age) || age < -30000) return verdict('Inconclusive', 'Placement observation timestamp is invalid, missing or in the future.', { scope: 'placement' });
    if (!historical && (snapshot.stale === true || age > FRESHNESS.placement)) return verdict('Inconclusive', 'Placement evidence is stale; refresh the read-only snapshot before promotion.', { scope: 'current-placement', ageMs: age, stale: true });
    const skew = snapshot.collectionSkewMs ?? snapshot.collection?.skewMs;
    if (finite(skew) && skew > 30000) return verdict('Inconclusive', 'Snapshot collection skew exceeds 30 seconds.', { scope: 'placement', collectionSkewMs: skew });
    if (snapshot.capabilities?.placement === false || snapshot.incompletePodIds?.length || workload.missingResourceDeclarations === true) return verdict('Inconclusive', 'Snapshot capabilities or incomplete pod/resource observations prevent complete placement accounting.', { scope: 'placement' });
    const applicableQuotas = (snapshot.resourceQuotas || []).filter(quota => !quota.namespace || quota.namespace === workload.namespace);
    if (applicableQuotas.length) return verdict('Unsupported', 'Namespace ResourceQuota admission is observed but not modeled by this node-capacity evaluator; review hard/used values before a placement recommendation.', {
        scope: 'namespace-quota-admission', quotas: applicableQuotas, evidenceRefs: snapshot.provenance?.sourceRefs || [] });
    const unsupported = schedulingUnsupported(workload);
    if (unsupported.length) return verdict('Unsupported', 'Scheduling mechanisms require an adapter before placement can be supported.', { scope: 'placement', unsupported });
    const request = resource(candidate, 'cpuRequestM', 'requestCpuM');
    const memory = resource(candidate, 'memoryRequestBytes');
    const replicas = resource(candidate, 'replicas');
    const rollout = strategyOf(candidate);
    if (!finite(request) || request <= 0 || !finite(memory) || memory < 0) return verdict('Inconclusive', 'CPU or memory request information is missing.', { scope: 'placement' });
    const spec = candidate.manifest.spec.template.spec;
    const nodes = snapshot.nodes.filter(node => placementExclusions(node, spec).every(key=>key===ignore)).map(node => ({ node: node.name,
        freeCpuM: node.availableCpuM, freeMemoryBytes: node.availableMemoryBytes,
        freePodSlots: node.allocatablePods - node.allocatedPods, slotsAllocated: 0 }));
    if (nodes.some(node => ![node.freeCpuM, node.freeMemoryBytes, node.freePodSlots].every(finite))) return verdict('Inconclusive', 'Node allocatable resources or bound-request accounting is incomplete.', { scope: 'placement' });
    if (nodes.some(node => node.freeCpuM < 0 || node.freeMemoryBytes < 0 || node.freePodSlots < 0)) return verdict('Inconclusive', 'Captured allocations exceed allocatable resources; reconcile the snapshot.', { scope: 'placement' });
    const surge = rollout.maxSurge;
    const unavailable = rollout.maxUnavailable;
    if (!Number.isInteger(surge) || !Number.isInteger(unavailable)) return verdict('Unsupported', 'Rollout percentages require explicit integer resolution before capacity evaluation.', { scope: 'placement' });
    const additional = surge + Math.max(0, replicas - workload.replicas);
    const needed = Math.max(1, additional);
    // This is a first-wave reservation check. Completion is a separate model.
    let remaining = needed;
    const allocation = nodes.map(node => ({ ...node }));
    if (!additional && unavailable > 0) {
        for (const node of allocation) if ((workload.nodeNames || []).includes(node.node)) {
            node.freeCpuM += workload.resources?.requestCpuM || 0;
            node.freeMemoryBytes += workload.resources?.requestMemoryBytes || 0;
            node.freePodSlots += 1;
            break;
        }
    }
    for (const node of allocation) {
        if (!remaining) break;
        // Allocate identical first-wave pods in the original node order.
        // Bound the work per node even for a large hypothetical surge.
        const count = Math.min(remaining,
            ignore === 'cpu' ? remaining : Math.floor(node.freeCpuM / request),
            ignore === 'memory' || !memory ? remaining : Math.floor(node.freeMemoryBytes / memory),
            ignore === 'pod-slots' ? remaining : Math.floor(node.freePodSlots));
        remaining -= count;
        node.slotsAllocated = count;
        if (ignore !== 'cpu') node.freeCpuM -= count * request;
        if (ignore !== 'memory') node.freeMemoryBytes -= count * memory;
        if (ignore !== 'pod-slots') node.freePodSlots -= count;
    }
    return verdict(remaining ? 'Fail' : 'Pass', remaining ? 'The first rollout/scale wave has no sufficient eligible request capacity.' : 'Declared first-wave CPU/memory requests fit the captured eligible capacity.', {
        scope: historical ? 'recorded-placement-snapshot' : 'current-placement-snapshot', nodes, allocation,
        requestCpuM: request, requestMemoryBytes: memory, additionalPods: needed, observedAt: snapshot.observedAt,
        evidenceRefs: snapshot.provenance?.sourceRefs || [],
        limitations: ['Capacity is not reserved. Concurrent changes after collection can invalidate this check.', 'Passing placement never establishes latency or rollout completion.'] });
}
function rolloutVerdict({ snapshot, candidate, workload, placement, archive }) {
    if (placement.status !== 'Pass') return verdict(placement.status === 'Fail' ? 'Fail' : 'Inconclusive', 'Rollout modeling requires supported placement evidence.', { scope: 'bounded-model', evidenceRefs: placement.evidenceRefs });
    const request = resource(candidate, 'cpuRequestM', 'requestCpuM');
    const memory = resource(candidate, 'memoryRequestBytes');
    const replicas = resource(candidate, 'replicas');
    if (workload.status === 'reconciling' || (Number.isInteger(workload.availableReplicas) && workload.availableReplicas < workload.replicas)) return verdict('Inconclusive', 'Controller generation or minimum available replicas are not reconciled.', { scope: 'bounded-model', preExistingFailure: true });
    if (!Number.isInteger(workload.readyReplicas) || workload.readyReplicas < workload.replicas) return verdict('Inconclusive', 'The captured baseline is not fully ready; do not attribute its existing availability deficit to this change.', { scope: 'bounded-model', preExistingFailure: true });
    if (request !== workload.resources?.requestCpuM || memory !== workload.resources?.requestMemoryBytes || replicas !== workload.replicas) return verdict('Unsupported', 'The reused slot model does not represent heterogeneous old/new requests or replica changes.', { scope: 'bounded-model' });
    const selected = snapshot.nodes.filter(node => placement.nodes.some(item => item.node === node.name));
    const oldPlacement = (snapshot.pods || []).filter(pod => pod.workloadId === workload.id && pod.nodeName).map(pod => pod.nodeName);
    if (oldPlacement.length !== replicas) {
        if ((workload.nodeNames || []).length === 1) oldPlacement.splice(0, oldPlacement.length, ...Array(replicas).fill(workload.nodeNames[0]));
        else return verdict('Inconclusive', 'Exact current pod placement is missing for the bounded rollout model.', { scope: 'bounded-model' });
    }
    if (oldPlacement.some(name => !selected.some(node => node.name === name))) return verdict('Inconclusive', 'An existing workload pod lies outside the supported eligible-node model.', { scope: 'bounded-model' });
    const nodeRows = selected.map(node => {
        const own = oldPlacement.filter(name => name === node.name).length;
        const spare = Math.min(Math.floor(node.availableCpuM / request), memory ? Math.floor(node.availableMemoryBytes / memory) : 64,
            node.allocatablePods - node.allocatedPods);
        return { id: node.name, zone: 'captured-zone', slots: Math.min(64, own + Math.max(0, spare)) };
    });
    const strategy = strategyOf(candidate);
    const minimumAvailable = Math.max(1, replicas - strategy.maxUnavailable);
    const startupMs = 1000; // Explicit model assumption, never measured live cost.
    const world = { kind: 'cloudproof.mesh-world', schemaVersion: 1, template: 'product-captured-capacity-model',
        zones: [{ id: 'captured-zone' }], nodes: nodeRows,
        services: [{ id: 'target', kind: 'api', replicas, minHealthy: minimumAvailable, podCapacityRps: 1000, startupMs, role: null, volume: null, queueCapacity: null }],
        volumes: [], routes: [{ id: 'modeled-route', sharePct: 100, entry: 'target' }], dependencies: [],
        placement: { target: oldPlacement }, traffic: { rps: 1 }, errorBudgetPct: 20 };
    const invariants = [{ id: 'minimum-available', kind: 'min-healthy', service: 'target', min: minimumAvailable, enabled: true }];
    const change = { type: 'rollout', service: 'target', toVersion: candidate.manifestDigest || candidate.id,
        maxSurge: strategy.maxSurge, maxUnavailable: strategy.maxUnavailable };
    const horizonMs = Math.min(60000, Math.max(12000, (archive?.protocol?.rolloutDeadlineSeconds || 45) * 1000));
    try {
        const runs = [false, true].map(readiness => {
            const result = ops.replayEnvironment({ world, change, invariants, versions: { target: 'captured-baseline' }, readiness, faults: [], placements: [], horizonMs });
            const replay = result.invalid ? null : ops.replayTrace(result.world || world, result.trace, invariants, { stopOnViolation: false });
            const final = replay?.finalState;
            const replacedPods = new Set((result.trace || []).filter(entry => entry.origin === 'change' && entry.action?.type === 'mesh.fault.pod-crash').map(entry => entry.action.podId));
            const complete = Boolean(final && replacedPods.size === replicas && final.services.target.desiredReplicas === replicas && final.derived.health.target.healthy >= replicas);
            return { timing: readiness ? 'triple-declared-startup-delay' : 'declared-startup', invalid: result.invalid, reason: result.reason || null,
                violated: result.violated, complete, finalAvailableReplicas: final?.derived.health.target.healthy ?? null,
                attributable: result.attributable || [], violations: result.violations || [], trace: result.trace || [], transitions: result.transitions || 0 };
        });
        const status = runs.some(run => run.invalid) ? 'Inconclusive' : runs.some(run => run.violated || !run.complete) ? 'Fail' : 'Pass';
        return verdict(status, status === 'Pass' ? 'Both bounded rollout timings complete without a minimum-availability violation.' : status === 'Fail' ? 'A bounded rollout trace violates minimum availability or fails to complete within the declared horizon.' : 'The rollout model rejected the supplied configuration.', {
            scope: 'deterministic-mesh-slot-model', measuredLiveRollout: false, minimumAvailable, horizonMs, declaredStartupMs: startupMs,
            runs, evidenceRefs: placement.evidenceRefs,
            assumptions: ['Requests/memory/replicas remain unchanged.', 'Captured competing reservations stay fixed; unknown future competitors are not simulated.',
                'Startup is a declared 1,000ms model value with a triple-delay disturbance; it is not measured readiness.', 'No real scheduler timing probability or latency is inferred from this slot model.'],
            firstFailureWitness: runs.find(run => run.violated)?.violations?.[0] || (runs.some(run => !run.complete && !run.invalid) ? { kind: 'modeled-completion-deadline', horizonMs } : null) });
    } catch (error) { return verdict('Inconclusive', `Bounded rollout model unavailable: ${error.message}`, { scope: 'bounded-model' }); }
}
function classify({ snapshot, historical, staging, placement, rollout, application }) {
    const verdicts = { placement, rollout, latency: application.latency, errors: application.errors };
    const failed = Object.entries(verdicts).find(([, value]) => value.status === 'Fail');
    const missing = Object.entries(verdicts).filter(([, value]) => ['Inconclusive', 'Unsupported'].includes(value.status)).map(([objective, value]) => ({ objective, reason: value.reason }));
    if (!historical && snapshot.provenance?.mode === 'fixture' && !failed && application.windows.length) missing.push({ objective: 'source', reason: 'An explicitly illustrative infrastructure snapshot cannot support a real infrastructure recommendation.' });
    let overall = failed ? 'Rejected' : missing.length ? 'Inconclusive' : application.latency.nearBoundary ? 'Conditional' : 'Supported';
    if (!historical && overall === 'Supported' && staging?.windows.some(w => w.sourceMode === 'fixture')) overall = 'Inconclusive';
    return { verdicts, failed, missing, overall };
}

function applicationVerdicts({ snapshot, candidate, archive, historical, cutoff }) {
    if (!scopeMatch(snapshot, candidate, archive)) return {
        latency: verdict('Inconclusive', 'No exact candidate/environment-bound archived application measurement is available.', { scope: 'application' }),
        errors: verdict('Inconclusive', 'No matching error-count evidence is available.', { scope: 'application' }), windows: [] };
    const sourceCandidate = archive.candidates.find(item => item.id === candidate.id);
    const expectedFingerprint = sourceCandidate.applicability?.experimentFingerprint;
    const windows = (archive.measurements || []).filter(row => row.candidateId === candidate.id && row.sourceVerified === true
        && row.environmentId === snapshot.environmentId && row.workloadId === candidate.workloadId
        && row.manifestSpecDigest === (candidate.candidateSpecDigest || digest(candidate.manifest.spec))
        && row.experimentFingerprint === expectedFingerprint
        && Date.parse(row.receivedAt || row.received?.utc) <= cutoff);
    if (!windows.length) return { latency: verdict('Inconclusive', 'Candidate latency evidence is missing or has not been received by this checkpoint.', { scope: 'recorded-staging' }),
        errors: verdict('Inconclusive', 'Candidate error evidence is missing or has not been received by this checkpoint.', { scope: 'recorded-staging' }), windows: [] };
    const targetMs = archive.protocol?.latencyTargetMs;
    const malformed = windows.some(row => !finite(row.p99Ms) || !Number.isInteger(row.errors) || row.errors < 0 || !Number.isInteger(row.requestCount) || row.requestCount < 1);
    if (!finite(targetMs) || malformed) return { latency: verdict('Inconclusive', 'Application measurement or declared SLO fields are incomplete.', { scope: 'recorded-staging' }), errors: verdict('Inconclusive', 'Application request/error counts are incomplete.', { scope: 'recorded-staging' }), windows };
    const sourceRefs = windows.flatMap(row => row.sourceRefs || []);
    const violation = windows.find(row => row.p99Ms > targetMs);
    const error = windows.find(row => row.errors > (archive.protocol?.maxErrors ?? 0));
    const worst = Math.max(...windows.map(row => row.p99Ms));
    const common = { scope: historical ? 'recorded-staging-conditions' : 'retained-staging-not-current-production', evidenceRefs: sourceRefs,
        windowCount: windows.length, requestCount: windows.reduce((sum, row) => sum + row.requestCount, 0),
        observedAt: windows.at(-1).receivedAt || windows.at(-1).received?.utc,
        samplingLimitations: ['Scheduled-arrival sample p99 from the original declared load; no future population-SLO guarantee.',
            'No independent stationary-block contract or calibrated confidence level is asserted by this product classification.'] };
    return {
        latency: verdict(violation ? 'Fail' : 'Pass', violation ? 'A matching recorded staging window breaches the latency target.' : 'The matching recorded staging window(s) meet the declared latency threshold.', {
            ...common, targetMs, observedP99Ms: worst, nearBoundary: worst >= targetMs * .75,
            firstFailureWitness: violation ? { windowId: violation.id, receivedAt: violation.receivedAt, p99Ms: violation.p99Ms, targetMs, sourceRefs: violation.sourceRefs } : null }),
        errors: verdict(error ? 'Fail' : 'Pass', error ? 'Recorded errors exceed the declared tolerance.' : 'No errors were observed in the matching recorded windows.', {
            ...common, observedErrors: windows.reduce((sum, row) => sum + row.errors, 0), targetErrors: archive.protocol?.maxErrors ?? 0,
            firstFailureWitness: error ? { windowId: error.id, receivedAt: error.receivedAt, errors: error.errors, sourceRefs: error.sourceRefs } : null }), windows };
}

function evaluateCandidate({ snapshot, candidate, archive = null, mode = 'historical', now = Date.now(), cutoff = null, revision = null, staging = null } = {}) {
    validate('InfrastructureSnapshot', snapshot); validate('OptimizationCandidate', candidate);
    if (!verify(snapshot) || !verify(candidate)) throw Object.assign(Error('Snapshot or candidate digest mismatch'), { code: 'evidence-mismatch' });
    if (!['historical', 'current'].includes(mode)) throw new TypeError('Evaluation mode must be historical or current');
    const workload = snapshot.workloads.find(item => item.id === candidate.workloadId);
    if (!workload || (candidate.environmentId && candidate.environmentId !== snapshot.environmentId)) throw Object.assign(Error('Candidate crosses workload/environment identity'), { code: 'cross-environment-evidence' });
    if (candidate.manifest.metadata.namespace !== workload.namespace || candidate.manifest.metadata.name !== workload.name) throw Object.assign(Error('Candidate manifest targets another namespace or workload'), { code: 'cross-environment-evidence' });
    if (candidate.baseSnapshotDigest && candidate.baseSnapshotDigest !== identity(snapshot)) throw Object.assign(Error('Candidate was generated for another snapshot'), { code: 'snapshot-mismatch' });
    const historical = mode === 'historical' && scopeMatch(snapshot, candidate, archive);
    const finalDecision = archive?.originalDecisions?.find(item => item.name === 'final-before-sync');
    const recordedTime = finalDecision?.input?.decisionInput?.evaluation?.utc || finalDecision?.input?.evaluation?.utc
        || archive?.placementInput?.evaluation?.utc || archive?.originalEvaluationAt || snapshot.observedAt;
    const evaluatedMs = historical ? Date.parse(recordedTime) : Number(now);
    if (!finite(evaluatedMs)) throw new TypeError('Decision evaluation time is invalid');
    const visibleThrough = cutoff ? Date.parse(cutoff) : historical ? evaluatedMs : Number(now);
    if (!finite(visibleThrough)) throw new TypeError('Evidence cutoff is invalid');
    if (visibleThrough > evaluatedMs) throw Object.assign(Error('Evidence cutoff cannot exceed the decision timestamp'), { code: 'future-evidence' });
    const placement = placementVerdict({ snapshot, candidate, workload, historical, now: evaluatedMs });
    const rollout = rolloutVerdict({ snapshot, candidate, workload, placement, archive });
    const application = archive ? applicationVerdicts({ snapshot, candidate, archive, historical, cutoff: visibleThrough }) : require('./evidence-imports').stagingVerdicts(staging, visibleThrough);
    const { verdicts, failed, missing, overall } = classify({ snapshot, historical, staging, placement, rollout, application });
    const statement = overall === 'Rejected' ? `Rejected by ${failed[0]} evidence within the stated scope.`
        : overall === 'Supported' ? historical ? 'Supported within the recorded staging conditions and the stated bounded rollout model; advisory only.' : 'Supported only within the imported staging windows and declared bounded rollout model; operator assertions and scope limits apply.'
            : overall === 'Conditional' ? 'Observed performance is near the SLO boundary; repeated matched measurements are required.'
                : 'Insufficient or unsupported evidence prevents a recommendation; passing objectives remain visible.';
    const evidenceRefs = Object.values(verdicts).flatMap(value => value.evidenceRefs || []);
    const evaluatedAt = new Date(evaluatedMs).toISOString();
    const firstFailureWitness = failed ? { objective: failed[0], ...(failed[1].firstFailureWitness || { reason: failed[1].reason }) } : null;
    const manifestDigest = candidate.manifestDigest || digest(candidate.manifest);
    const id = `decision:${digest({ snapshot: identity(snapshot), candidate: candidate.id, manifestDigest, mode, evaluatedAt, cutoff: visibleThrough,
        verdicts: Object.fromEntries(Object.entries(verdicts).map(([key, value]) => [key, { status: value.status, reason: value.reason }])) }).slice(0, 32)}`;
    return seal('VerificationDecision', { id, candidateId: candidate.id, workloadId: workload.id, environmentId: snapshot.environmentId,
        snapshotDigest: identity(snapshot), manifestDigest, candidateSpecDigest: candidate.candidateSpecDigest || digest(candidate.manifest.spec),
        experimentFingerprint: scopeMatch(snapshot, candidate, archive) ? archive.candidates.find(item => item.id === candidate.id)?.applicability?.experimentFingerprint || null : candidate.applicability?.experimentFingerprint || null,
        repositoryRevision: revision, evaluatedAt, decisionTimestamp: evaluatedAt, mode, historical,
        overall, status: overall, adviceClassification: overall, statement, verdicts, evidenceRefs, missingEvidence: missing,
        firstFailureWitness, resources: candidate.resources, rankingObjective: 'Pareto comparison of requested footprint, individual verdicts, observed application evidence and uncertainty; no arbitrary weighted score.',
        fallback: archive?.selectedCandidateId ? { candidateId: archive.selectedCandidateId, scope: 'original-recorded-selection; independently re-evaluate before use' } : null,
        suggestedNextExperiment: missing.length ? { type: placement.stale || missing.some(item => item.objective === 'source') ? 'placement-refresh' : missing.some(item => ['latency', 'errors'].includes(item.objective)) ? 'staging-latency' : 'rollout-replay',
            reason: missing[0].reason, executable: false, expectedCostSeconds: null, costSource: 'No verified live cost estimate is available.' } : application.latency.nearBoundary ? { type: 'staging-latency', reason: 'Repeat near-SLO measurements with a justified sampling design.', executable: false, expectedCostSeconds: null } : null,
        applicationWindows: application.windows.map(row => ({ id: row.id, candidateId: row.candidateId, p99Ms: row.p99Ms, errors: row.errors,
            receivedAt: row.receivedAt || row.received?.utc, sourceRefs: row.sourceRefs || [], scope: 'recorded-staging' })),
        productionApproval: false, automaticSync: false,
        provenance: { mode: historical ? 'archive' : snapshot.provenance?.mode || 'unavailable', sourceRefs: evidenceRefs,
            limitations: ['This product evaluation is not independent Stage B validation.', 'A CPU limit reduction is not a CPU request or bill reduction.', 'No automatic deployment or capacity reservation.'] } });
}

module.exports = { evaluateCandidate, placementVerdict, explainPlacement, rolloutVerdict, applicationVerdicts, classify };
