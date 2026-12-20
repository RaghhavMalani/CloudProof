'use strict';

const contracts = require('./contracts');
const { cpuM, memoryBytes } = require('./inventory');
const clone = value => JSON.parse(JSON.stringify(value));
const fail = message => { throw Object.assign(new Error(message), { code: 'invalid-candidate' }); };
const finite = value => typeof value === 'number' && Number.isFinite(value);
const ALLOWED = new Set(['cpu-limit', 'cpu-request', 'replicas', 'rollout', 'recorded-rollout-identity']);
const billingStatement = 'Requested CPU is scheduler reservation accounting. CPU limits are quota settings. Neither alone demonstrates lower infrastructure bills or fewer provisioned nodes.';

function resourceSummary(manifest) {
    contracts.checkManifest(manifest);
    const containers = manifest.spec.template.spec.containers;
    const memory = key => containers.every(c => c.resources?.[key]?.memory !== undefined)
        ? containers.reduce((sum, c) => sum + memoryBytes(c.resources[key].memory), 0) : null;
    return { cpuRequestM: containers.reduce((sum, c) => sum + cpuM(c.resources.requests.cpu), 0),
        cpuLimitM: containers.reduce((sum, c) => sum + cpuM(c.resources.limits.cpu), 0),
        memoryRequestBytes: memory('requests'), memoryLimitBytes: memory('limits'), replicas: manifest.spec.replicas };
}
function differences(before, after, path = '') {
    if (JSON.stringify(before) === JSON.stringify(after)) return [];
    if (before === null || after === null || typeof before !== 'object' || typeof after !== 'object') return [{ op: before === undefined ? 'add' : after === undefined ? 'remove' : 'replace', path, ...(before !== undefined ? { before } : {}), ...(after !== undefined ? { after, value: after } : {}) }];
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    return [...keys].flatMap(key => differences(before[key], after[key], `${path}/${String(key).replaceAll('~', '~0').replaceAll('/', '~1')}`));
}
function editType(path) {
    if (/^\/spec\/template\/spec\/containers\/\d+\/resources\/limits\/cpu$/.test(path)) return 'cpu-limit';
    if (/^\/spec\/template\/spec\/containers\/\d+\/resources\/requests\/cpu$/.test(path)) return 'cpu-request';
    if (path === '/spec/replicas') return 'replicas';
    if (path.startsWith('/spec/strategy/')) return 'rollout';
    if (path === '/spec/template/metadata/labels/revision') return 'recorded-rollout-identity';
    return null;
}
function validateEdits(changes, allowedEdits) {
    if (!Array.isArray(changes) || !changes.length) fail('A candidate must change at least one approved field');
    for (const change of changes) if (!editType(change.path) || !allowedEdits.includes(editType(change.path))) fail('Candidate changes exceed the explicitly allowed edit set');
}
function historySummary(history, snapshot, workloadId) {
    if (!history) return { usable: false, reason: 'Historical CPU measurements are unavailable.', samples: 0 };
    if (history.environmentId && history.environmentId !== snapshot.environmentId) fail('CPU history belongs to a different environment');
    if (history.workloadId && history.workloadId !== workloadId) fail('CPU history belongs to a different workload');
    if (history.metric && !['cpu-usage-cores', 'cpu-usage-millicores'].includes(history.metric)) fail('Candidate sizing requires CPU usage, not an unrelated telemetry metric');
    if (history.kind === 'cloudproof.historical-telemetry') {
        const { contentDigest, ...payload } = history;
        if (!contentDigest || contentDigest !== contracts.digest(payload)) fail('Historical telemetry content digest changed');
    }
    const windows = history.historyEvidence || [];
    const rawSamples = history.samples || [];
    const count = windows.length || rawSamples.length;
    const mean = history.baselineMeanCpuM ?? history.distribution?.sampleMean;
    const recorded = windows.length >= 3 && windows.every(w => w.sourceVerified === true && (w.sourceRefs?.length || /^[a-f0-9]{64}$/.test(w.sha256 || '')));
    const imported = history.historical === true && rawSamples.length >= 2 && history.coverage?.durationSeconds > 0
        && history.coverage?.completeSeries !== false && history.identityMapping?.verifiedAgainstLabels === true;
    if (!finite(mean) || mean <= 0 || !(recorded || imported)) return { usable: false, reason: 'Multiple source-bound CPU windows or a declared historical range series are required; current utilization alone cannot size demand.', samples: count };
    return { usable: true, meanCpuM: mean, p95CpuM: history.distribution?.p95 ?? null, samples: count,
        coverage: history.coverage || { kind: 'retained-baseline-windows', windows: windows.length,
            from: windows[0]?.receivedAt || windows[0]?.received?.utc || null, to: windows.at(-1)?.receivedAt || windows.at(-1)?.received?.utc || null },
        method: recorded ? 'retained counter-weighted baseline mean' : 'sample-weighted imported CPU-rate distribution',
        sourceRefs: history.provenance?.sourceRefs || windows.flatMap(w => w.sourceRefs || (w.sha256 ? [{ path: w.path, sha256: w.sha256 }] : [])) };
}
function buildCandidate({ snapshot, workload, baselineManifest, manifest, id, allowedEdits, generation, sourceRefs = [], historicalMatch = false }) {
    const resources = resourceSummary(manifest), base = resourceSummary(baselineManifest);
    // Compare the approved specification; server metadata is never an editable field.
    const changes = differences({ spec: baselineManifest.spec }, { spec: manifest.spec });
    validateEdits(changes, allowedEdits);
    if (changes.some(c => editType(c.path) === 'recorded-rollout-identity') && (!historicalMatch || snapshot.provenance?.mode !== 'archive')) fail('A recorded rollout identity change requires matching archived configuration evidence');
    const baseSnapshotDigest = snapshot.contentDigest || snapshot.digest;
    const rollout = clone(manifest.spec.strategy?.rollingUpdate || {});
    return contracts.seal('OptimizationCandidate', {
        id, environmentId: snapshot.environmentId, workloadId: workload.id,
        baseSnapshotDigest, baselineManifest: clone(baselineManifest), manifest: clone(manifest), manifestDigest: contracts.digest(manifest),
        baseManifestDigest: contracts.digest(baselineManifest), candidateSpecDigest: contracts.digest(manifest.spec),
        changes, allowedEdits: [...allowedEdits], resources,
        requestCpuM: resources.cpuRequestM, cpuLimitM: resources.cpuLimitM, limitCpuM: resources.cpuLimitM, replicas: resources.replicas, rollout,
        resourceEffects: { baselineRequestedCpuM: base.cpuRequestM * base.replicas, proposedRequestedCpuM: resources.cpuRequestM * resources.replicas,
            requestedCpuDeltaM: resources.cpuRequestM * resources.replicas - base.cpuRequestM * base.replicas,
            requestDeltaCpuM: resources.cpuRequestM * resources.replicas - base.cpuRequestM * base.replicas,
            baselineCpuLimitM: base.cpuLimitM, proposedCpuLimitM: resources.cpuLimitM,
            cpuLimitDeltaM: resources.cpuLimitM - base.cpuLimitM, limitDeltaCpuM: resources.cpuLimitM - base.cpuLimitM,
            memoryRequestDeltaBytes: base.memoryRequestBytes === null || resources.memoryRequestBytes === null ? null : resources.memoryRequestBytes * resources.replicas - base.memoryRequestBytes * base.replicas,
            infrastructureCostChange: null, billingStatement },
        generation,
        applicability: { mode: snapshot.provenance?.mode || 'unavailable', historicalMeasurementBinding: historicalMatch,
            manifestComplete: workload.manifestComplete !== false,
            resourceProjectionOnly: workload.manifestComplete === false,
            unsupportedPlacement: workload.unsupportedPlacement || [],
            constraints: ['Candidate-specific latency/errors, placement and rollout evidence are evaluated independently.',
                'Observed CPU demand does not establish safe latency at a new quota.', 'No automatic deployment or capacity reservation.'] },
        rankingObjective: { requestedResourceFootprint: resources.cpuRequestM * resources.replicas, cpuQuotaM: resources.cpuLimitM,
            sloFeasibility: 'unverified-until-evaluation', rolloutFeasibility: 'unverified-until-evaluation',
            experimentalCostSeconds: null, uncertainty: 'candidate-specific evidence required', infrastructureCost: null },
        missingEvidence: ['Placement under relevant fresh constraints.', 'Rollout completion and minimum availability.', 'Matching candidate-specific latency and error measurements.'],
        productionApproval: false,
        provenance: { mode: snapshot.provenance?.mode || 'unavailable', sourceRefs,
            limitations: [billingStatement, ...(workload.manifestComplete === false ? ['Only a resource projection is available; export a patch against a separately reviewed complete manifest.'] : [])] },
    });
}

function generateCandidates(input = {}) {
    const { snapshot, workloadId, history } = input;
    if (!snapshot || !contracts.verify(snapshot) || snapshot.entityType !== 'InfrastructureSnapshot') fail('A valid immutable InfrastructureSnapshot is required');
    const workload = snapshot.workloads.find(w => w.id === workloadId);
    if (!workload) fail('Selected workload is absent from this snapshot');
    const allowedEdits = input.allowedEdits || ['cpu-limit'];
    if (!Array.isArray(allowedEdits) || !allowedEdits.length || new Set(allowedEdits).size !== allowedEdits.length || allowedEdits.some(e => !ALLOWED.has(e))) fail('Explicit supported allowedEdits are required');
    if (allowedEdits.includes('recorded-rollout-identity') && snapshot.provenance?.mode !== 'archive') fail('Recorded rollout identity edits are restricted to archived reproduction');
    const baselineManifest = input.baselineManifest || workload.manifest;
    contracts.checkManifest(baselineManifest);
    if (baselineManifest.metadata.name !== workload.name || baselineManifest.metadata.namespace !== workload.namespace) fail('Baseline manifest does not match the selected workload identity');
    const summary = historySummary(history, snapshot, workloadId);
    const limitations = [billingStatement];
    if (!summary.usable) return { kind: 'cloudproof.candidate-generation', schemaVersion: 1, candidates: [], historySummary: summary,
        status: 'Inconclusive', missingEvidence: [summary.reason], limitations,
        nextExperiment: { type: 'historical-telemetry-import', executableHere: false, reason: 'Supply mapped repeated CPU history; a current Metrics API point is insufficient.' } };
    const containerName = input.containerName || (baselineManifest.spec.template.spec.containers.length === 1 ? baselineManifest.spec.template.spec.containers[0].name : null);
    const index = baselineManifest.spec.template.spec.containers.findIndex(c => c.name === containerName);
    if (index < 0) fail('Explicit containerName mapping is required for a multi-container workload');
    if (baselineManifest.spec.template.spec.containers.length > 1 && history.containerName !== containerName) fail('Multi-container sizing requires CPU history mapped to the selected container');
    const container = baselineManifest.spec.template.spec.containers[index];
    const request = cpuM(container.resources.requests.cpu), limit = cpuM(container.resources.limits.cpu);
    const recordedCandidates = input.recordedCandidates || input.candidates || history.candidates || [];
    const candidates = [];
    function add(manifest, id, method, rule) {
        if (candidates.some(c => c.manifestDigest === contracts.digest(manifest))) return;
        const comparableSpec = spec => {
            const result = clone(spec);
            if (allowedEdits.includes('recorded-rollout-identity') && result.template?.metadata?.labels) delete result.template.metadata.labels.revision;
            return result;
        };
        const recorded = recordedCandidates.find(c => c.id === id && c.manifest && contracts.verify(c)
            && c.provenance.mode === 'archive' && contracts.digest(comparableSpec(c.manifest.spec)) === contracts.digest(comparableSpec(manifest.spec)));
        const exactManifest = recorded?.manifest || manifest;
        candidates.push(buildCandidate({ snapshot, workload, baselineManifest, manifest: exactManifest, id, allowedEdits,
            generation: { method, rule, observedMeanCpuM: summary.meanCpuM, historyCoverage: summary.coverage, targetContainer: containerName,
                recordedRolloutIdentityChange: Boolean(recorded && baselineManifest.spec.template.metadata?.labels?.revision !== exactManifest.spec.template.metadata?.labels?.revision) },
            sourceRefs: [...(summary.sourceRefs || []), ...(recorded?.sourceRefs || [])], historicalMatch: Boolean(recorded) }));
    }
    if (allowedEdits.includes('cpu-limit')) {
        // Preserve the transparent frozen demonstration generator rather than refit it.
        const recordedMode = snapshot.provenance.mode === 'archive';
        const low = recordedMode ? Math.max(request, 100, Math.floor(summary.meanCpuM * .5 / 100) * 100) : Math.max(request, Math.ceil(Math.max(summary.meanCpuM * 1.25, summary.p95CpuM || 0) / 25) * 25);
        const high = recordedMode ? Math.min(limit - 100, 900, Math.max(request, 400, Math.ceil(summary.meanCpuM * 2 / 100) * 100)) : Math.max(request, Math.ceil(Math.max(request * 1.5, (summary.p95CpuM || summary.meanCpuM) * 2) / 25) * 25);
        for (const [value, label, rule] of [[low, 'aggressive-history-proposal', 'max(request,100,floor(0.5 × observed mean /100) ×100)'],
            [high, 'headroom-history-proposal', 'min(current limit−100,900,max(request,400,ceil(2 × observed mean /100) ×100))']]) {
            if (value >= request && value > 0 && value < limit) {
                const manifest = clone(baselineManifest); manifest.spec.template.spec.containers[index].resources.limits.cpu = `${value}m`;
                add(manifest, `limit-${value}m`, label, recordedMode ? rule : 'Per-container observed demand with explicit headroom, bounded below by current request and strictly below current quota; no SLO prediction.');
            }
        }
        if (finite(history.throttledPeriodFraction) && history.throttledPeriodFraction > .05 && limit < 4000) {
            const value = Math.min(4000, Math.ceil(Math.max(limit * 1.5, summary.meanCpuM * 2) / 100) * 100);
            const manifest = clone(baselineManifest); manifest.spec.template.spec.containers[index].resources.limits.cpu = `${value}m`;
            add(manifest, `limit-${value}m`, 'throttling-investigation', 'Investigate measured throttling with at most 4 CPU of quota; no latency outcome is predicted.');
        }
    }
    if (allowedEdits.includes('cpu-request') && finite(summary.p95CpuM)) {
        const target = Math.max(25, Math.ceil(summary.p95CpuM * 1.25 / 25) * 25);
        if (target < request && target <= limit) {
            const manifest = clone(baselineManifest); manifest.spec.template.spec.containers[index].resources.requests.cpu = `${target}m`;
            add(manifest, `request-${target}m`, 'transparent-p95-headroom', 'ceil(1.25 × observed p95 CPU /25) ×25; verify scheduling and contention independently.');
        }
    }
    if (allowedEdits.includes('replicas')) {
        for (const count of input.replicaCounts || []) {
            if (!Number.isInteger(count) || count < 1 || count > 100) fail('Replica alternatives must be explicitly bounded positive integers');
            if (count === baselineManifest.spec.replicas) continue;
            const manifest = clone(baselineManifest); manifest.spec.replicas = count;
            add(manifest, `replicas-${count}`, 'operator-bounded-alternative', 'Explicit operator replica alternative; throughput and availability require re-verification.');
        }
    }
    if (allowedEdits.includes('rollout')) {
        for (const strategy of input.rolloutStrategies || []) {
            if (!Number.isInteger(strategy.maxSurge) || strategy.maxSurge < 0 || !Number.isInteger(strategy.maxUnavailable) || strategy.maxUnavailable < 0 || strategy.maxSurge + strategy.maxUnavailable === 0) fail('Unsupported rollout alternative');
            const manifest = clone(baselineManifest); manifest.spec.strategy = { type: 'RollingUpdate', rollingUpdate: clone(strategy) };
            if (contracts.digest(manifest.spec) !== contracts.digest(baselineManifest.spec)) add(manifest, `rollout-s${strategy.maxSurge}-u${strategy.maxUnavailable}`, 'operator-bounded-alternative', 'Explicit rollout strategy alternative; rollout feasibility is separate from placement and latency.');
        }
    }
    return { kind: 'cloudproof.candidate-generation', schemaVersion: 1, candidates, historySummary: summary,
        status: candidates.length ? 'CandidatesGenerated' : 'Inconclusive',
        missingEvidence: candidates.length ? [] : ['The measured interval does not produce a distinct candidate within the allowed bounds.'],
        limitations, rankingStatement: 'Compare resource footprint, objective verdicts, uncertainty and experiment costs separately; no arbitrary weighted score or billing reduction is computed.' };
}

function rankCandidates(candidates, decisions = []) {
    if (!Array.isArray(candidates) || candidates.some(c => !contracts.verify(c))) fail('Valid canonical candidates are required');
    const byId = new Map(decisions.map(d => [d.candidateId, d]));
    const entries = candidates.map(candidate => {
        const decision = byId.get(candidate.id);
        return { candidateId: candidate.id, requestedCpuM: candidate.resourceEffects.proposedRequestedCpuM,
            cpuQuotaM: candidate.cpuLimitM, advice: decision?.overall || decision?.status || 'Inconclusive',
            objectiveVerdicts: decision?.verdicts || null, experimentalCostSeconds: decision?.nextExperiment?.costEstimateSeconds ?? null,
            infrastructureCost: null, paretoStatus: 'not-comparable-with-missing-objectives' };
    });
    for (const entry of entries) {
        if (entry.advice !== 'Supported') continue;
        const peers = entries.filter(e => e.advice === 'Supported');
        const dominated = peers.some(e => e.candidateId !== entry.candidateId && e.requestedCpuM <= entry.requestedCpuM && e.cpuQuotaM <= entry.cpuQuotaM
            && (e.requestedCpuM < entry.requestedCpuM || e.cpuQuotaM < entry.cpuQuotaM));
        entry.paretoStatus = dominated ? 'resource-dominated-among-supported' : 'resource-frontier-among-supported';
    }
    return { entries, preferredCandidateId: entries.filter(e => e.advice === 'Supported').sort((a, b) => a.requestedCpuM - b.requestedCpuM || a.cpuQuotaM - b.cpuQuotaM || a.candidateId.localeCompare(b.candidateId))[0]?.candidateId || null,
        statement: 'Only supported candidates form the resource frontier. Unknown SLO, rollout or cost dimensions remain unknown; this is not a calibrated risk/utility score.' };
}

module.exports = { generateCandidates, rankCandidates, resourceSummary, differences, validateEdits, historySummary, buildCandidate, billingStatement };
