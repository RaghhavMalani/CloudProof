'use strict';

// Whole NVIDIA GPU reservation feasibility, not GPU utilization or performance.
const { ReplayError, requireFact, equal, cpuM } = require('./cpu-rollout-replay');
const RESOURCE = 'nvidia.com/gpu';
const demand = (ok, message, code = 'missing-evidence') => requireFact(ok, message, code);
function whole(value) {
    demand(/^(0|[1-9]\d*)$/.test(String(value)), `Expected integer whole GPU quantity: ${value}`, 'unsupported-input');
    const result = Number(value);
    demand(Number.isSafeInteger(result), 'GPU quantity overflow', 'unsupported-input');
    return result;
}
function memoryBytes(value = '0') {
    const m = /^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti|K|M|G|T)?$/.exec(String(value));
    demand(m, `Unsupported memory quantity: ${value}`, 'unsupported-input');
    const scales = { Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, K: 1000, M: 1e6, G: 1e9, T: 1e12 };
    const bytes = Number(m[1]) * (scales[m[2]] || 1);
    demand(Number.isSafeInteger(bytes), 'Memory quantity overflow or fractional byte', 'unsupported-input');
    return bytes;
}
function requests(spec) {
    demand(spec && Array.isArray(spec.containers) && spec.containers.length > 0, 'Missing container requests');
    demand(!spec.initContainers?.length && !spec.overhead && !spec.resources && !spec.resourceClaims?.length,
        'Init/sidecar initialization, pod-level resources, overhead and DRA are not modeled', 'unsupported-input');
    const total = { gpu: 0, cpuM: 0, memory: 0, pods: 1 };
    for (const container of spec.containers) {
        const req = container.resources?.requests || {}, limit = container.resources?.limits || {};
        demand(Object.keys({ ...req, ...limit }).every(k => ['cpu', 'memory', RESOURCE].includes(k)), 'MIG and other extended resources are outside whole-GPU mode', 'unsupported-input');
        if (req[RESOURCE] !== undefined) demand(limit[RESOURCE] !== undefined && whole(req[RESOURCE]) === whole(limit[RESOURCE]), 'GPU request and limit must agree', 'unsupported-input');
        total.gpu += whole(limit[RESOURCE] ?? 0); // limits-only defaults to request in Kubernetes.
        total.cpuM += cpuM(req.cpu ?? limit.cpu ?? '0');
        total.memory += memoryBytes(req.memory ?? limit.memory ?? '0');
    }
    return total;
}
function stamp(value) {
    demand(value && /^\d+$/.test(value.monotonicNs) && /(?:Z|[+-]\d\d:\d\d)$/.test(value.utc)
        && Number.isFinite(Date.parse(value.utc)), 'Missing collector receipt stamp');
    return BigInt(value.monotonicNs);
}
function validateReceipts(input) {
    demand(input.kind === 'cloudproof.gpu-promotion-input' && input.schemaVersion === 1, 'Expected GPU promotion input v1');
    const s = input.snapshot;
    demand(s?.kind === 'cloudproof.gpu-promotion-snapshot' && s.schemaVersion === 1, 'Missing GPU snapshot');
    demand(input.clockDomain && input.clockDomain === s.clockDomain, 'Clock domains differ', 'invalid-evidence');
    demand(stamp(s.sealed) <= stamp(input.evaluation), 'Snapshot is later than evaluation', 'future-evidence');
    for (const key of ['nodes', 'allPods', 'pods', 'deployments', 'replicasets', 'events']) {
        const r = s.receipts?.[key];
        demand(r && Array.isArray(s.objects?.[key]?.items), `Missing ${key} capacity/receipt evidence`);
        demand(stamp(r.requested) <= stamp(r.received) && stamp(r.received) <= stamp(r.persisted)
            && stamp(r.persisted) <= stamp(s.sealed), `Future/inconsistent ${key} evidence`, 'future-evidence');
    }
}
function tolerates(taint, tolerations = []) {
    return tolerations.some(t => (!t.effect || t.effect === taint.effect)
        && ((t.operator || 'Equal') === 'Exists' ? (!t.key || t.key === taint.key)
            : t.key === taint.key && (t.value || '') === (taint.value || ''))
        );
}
function eligibility(node, spec) {
    const reasons = [];
    if (Object.entries(spec.nodeSelector || {}).some(([k, v]) => node.metadata.labels?.[k] !== v)) reasons.push('nodeSelector mismatch');
    if (node.spec?.unschedulable) reasons.push('node cordoned');
    if (reasons.length) return reasons;
    const ready = node.status?.conditions?.find(c => c.type === 'Ready');
    demand(ready, `Missing Ready state for ${node.metadata.name}`);
    if (ready.status !== 'True') reasons.push('node not Ready');
    for (const taint of node.spec?.taints || []) {
        if (['NoSchedule', 'NoExecute'].includes(taint.effect) && !tolerates(taint, spec.tolerations)) reasons.push(`untolerated ${taint.key}:${taint.effect}`);
        else demand(['NoSchedule', 'NoExecute', 'PreferNoSchedule'].includes(taint.effect), 'Unknown taint effect', 'unsupported-input');
    }
    return reasons;
}
function supportedPlacement(spec) {
    demand(spec && Array.isArray(spec.containers) && !spec.nodeName && !spec.affinity && !spec.topologySpreadConstraints?.length && !spec.schedulingGates?.length
        && !spec.runtimeClassName && !spec.priorityClassName && (!spec.schedulerName || spec.schedulerName === 'default-scheduler')
        && !spec.containers.some(c => c.ports?.some(p => p.hostPort)), 'Unsupported placement constraint, scheduler, runtime or unresolved PriorityClass', 'unsupported-input');
}
function ready(pod) { return pod.status?.conditions?.some(c => c.type === 'Ready' && c.status === 'True') === true; }
function owns(object, uid, kind) { return object.metadata?.ownerReferences?.some(r => r.uid === uid && r.kind === kind && r.controller); }
function fit(free, need) { return free.gpu >= need.gpu && free.cpuM >= need.cpuM && free.memory >= need.memory && free.pods >= 1; }
function adviseWholeGpu(input) {
    try {
        validateReceipts(input);
        const raw = input.snapshot.objects, candidate = input.candidate;
        const dep = raw.deployments.items[0];
        demand(raw.deployments.items.length === 1 && dep?.metadata?.name === 'api' && dep.spec.replicas === 1
            && candidate?.metadata?.name === 'api' && candidate.spec.replicas === 1, 'Expected single-replica api Deployment');
        demand(candidate.spec.strategy?.type === 'RollingUpdate' && equal(candidate.spec.strategy.rollingUpdate, { maxSurge: 1, maxUnavailable: 0 }), 'Whole-GPU rollout requires maxSurge=1, maxUnavailable=0', 'unsupported-input');
        const spec = candidate.spec.template.spec;
        supportedPlacement(spec);
        demand(!candidate.metadata.namespace || candidate.metadata.namespace === dep.metadata.namespace, 'Candidate namespace differs from baseline', 'evidence-mismatch');
        demand(['Never', 'PreemptLowerPriority'].includes(spec.preemptionPolicy || 'PreemptLowerPriority')
            && (spec.priority === undefined || Number.isSafeInteger(spec.priority)), 'Unknown priority or preemption policy', 'unsupported-input');
        const need = requests(spec);
        demand(need.gpu === 1 && requests(dep.spec.template.spec).gpu === 1, 'Old and candidate must request one whole GPU', 'unsupported-input');
        demand(dep.spec.template.metadata.labels.revision === 'old' && candidate.spec.template.metadata.labels.revision === 'new'
            && equal(candidate.spec.selector, dep.spec.selector), 'Expected unchanged baseline and candidate revision labels', 'evidence-mismatch');
        const sets = raw.replicasets.items.filter(r => owns(r, dep.metadata.uid, 'Deployment'));
        const old = raw.pods.items.filter(p => sets.some(r => owns(p, r.metadata.uid, 'ReplicaSet')));
        demand(sets.length === 1 && old.length === 1 && ready(old[0]) && !old[0].metadata.deletionTimestamp && requests(old[0].spec).gpu === 1
            && dep.status?.availableReplicas === 1 && old[0].spec.nodeName, 'Need one ready old replica before promotion', 'evidence-mismatch');
        demand(sets[0].spec?.template?.metadata?.labels?.revision === 'old' && old[0].metadata.labels?.revision === 'old'
            && raw.pods.items.every(p => p.metadata.labels?.revision !== 'new'), 'Advice checkpoint must precede the candidate rollout', 'future-evidence');
        demand(raw.pods.items.every(p => raw.allPods.items.some(q => q.metadata.uid === p.metadata.uid && q.spec.nodeName === p.spec.nodeName
            && equal(requests(q.spec), requests(p.spec)))), 'Namespace and all-pod evidence disagree', 'evidence-mismatch');
        demand(new Set(raw.allPods.items.map(p => p.metadata.uid)).size === raw.allPods.items.length, 'Duplicate assigned Pod UID', 'evidence-mismatch');
        const inventory = input.inventory;
        demand(inventory?.kind === 'cloudproof.whole-gpu-inventory' && Array.isArray(inventory.nodes), 'Missing whole-GPU inventory/configuration evidence');
        demand(stamp(inventory.received) <= stamp(input.snapshot.sealed), 'GPU inventory was not available at checkpoint', 'future-evidence');
        const uuids = inventory.nodes.flatMap(n => n.gpuUuids || []);
        demand(uuids.length === new Set(uuids).size, 'Same physical GPU UUID advertised more than once', 'evidence-mismatch');
        const eligible = [], excluded = [];
        for (const node of raw.nodes.items) {
            const reasons = eligibility(node, spec);
            if (reasons.length) { excluded.push({ node: node.metadata.name, reasons }); continue; }
            const name = node.metadata.name, profile = inventory.nodes.find(p => p.node === name && p.nodeUid === node.metadata.uid);
            demand(profile && profile.resource === RESOURCE && profile.sharing === 'none' && profile.migEnabled === false && profile.gpuUuids?.length,
                `Missing whole-device, non-MIG/non-sharing evidence for ${name}`);
            const labels = node.metadata.labels || {};
            demand(!labels['nvidia.com/gpu.sharing-strategy'] || labels['nvidia.com/gpu.sharing-strategy'] === 'none', 'GPU sharing is not a whole-GPU allocation', 'unsupported-input');
            demand(!labels['nvidia.com/mig.strategy'] || labels['nvidia.com/mig.strategy'] === 'none', 'MIG mode is outside scope', 'unsupported-input');
            const alloc = node.status?.allocatable;
            demand(alloc && [RESOURCE, 'cpu', 'memory', 'pods'].every(k => alloc[k] !== undefined), `Missing per-node allocatable evidence for ${name}`);
            const capacity = { gpu: whole(alloc[RESOURCE]), cpuM: cpuM(alloc.cpu), memory: memoryBytes(alloc.memory), pods: whole(alloc.pods) };
            demand(capacity.gpu <= profile.gpuUuids.length, 'Advertised GPU count exceeds whole-device inventory', 'evidence-mismatch');
            const assigned = raw.allPods.items.filter(p => p.spec.nodeName === name && !['Succeeded', 'Failed'].includes(p.status?.phase));
            const used = assigned.reduce((sum, p) => { const r = requests(p.spec); for (const k of Object.keys(sum)) sum[k] += r[k]; return sum; }, { gpu: 0, cpuM: 0, memory: 0, pods: 0 });
            const free = Object.fromEntries(Object.keys(capacity).map(k => [k, capacity[k] - used[k]]));
            demand(Object.values(free).every(n => n >= 0), `Allocatable and assigned requests disagree for ${name}`, 'evidence-mismatch');
            eligible.push({ node: name, nodeUid: node.metadata.uid, capacity, assigned: used, free, fits: fit(free, need), assignedPodUids: assigned.map(p => p.metadata.uid) });
            if (!fit(free, need) && (spec.preemptionPolicy || 'PreemptLowerPriority') !== 'Never') {
                const priority = spec.priority ?? 0;
                if (!assigned.every(p => Number.isInteger(p.spec.priority))) { eligible.at(-1).preemptionUnknown = true; continue; }
                const reclaimable = { ...free };
                for (const pod of assigned.filter(p => p.spec.priority < priority)) {
                    const r = requests(pod.spec); for (const key of Object.keys(reclaimable)) reclaimable[key] += r[key];
                }
                eligible.at(-1).preemptionCouldFit = fit(reclaimable, need);
            }
        }
        const feasible = eligible.filter(n => n.fits);
        if (!feasible.length && eligible.some(n => n.preemptionUnknown)) throw new ReplayError('missing-evidence', 'Missing victim priority evidence for a preemption-dependent placement');
        if (!feasible.length && eligible.some(n => n.preemptionCouldFit)) throw new ReplayError('preemption-dependent', 'Placement would depend on preempting existing Pods');
        return { kind: 'cloudproof.whole-gpu-advice', schemaVersion: 1, advisoryOnly: true,
            scope: 'Whole nvidia.com/gpu reservations; compatibility is constrained by supplied selectors and verified inventory. No MIG, sharing, preemption simulation or GPU-performance prediction.',
            asOf: input.snapshot.sealed, evaluation: input.evaluation, clockDomain: input.clockDomain,
            placement: { resource: RESOURCE, request: need.gpu, eligible, excluded, feasibleNodes: feasible.map(n => n.node),
                eligibleAllocatableGpus: eligible.reduce((s, n) => s + n.capacity.gpu, 0), eligibleFreeGpus: eligible.reduce((s, n) => s + n.free.gpu, 0) },
            observed: { oldPodUid: old[0].metadata.uid, oldNode: old[0].spec.nodeName, oldAvailable: true,
                competitor: raw.pods.items.filter(p => p.metadata.name === 'competitor').map(p => ({ uid: p.metadata.uid, node: p.spec.nodeName || null })) },
            recommendation: feasible.length ? { status: 'conditional', statement: 'One whole GPU replacement can fit on an eligible node. Completion assumes no new reservations, stable hardware and successful readiness.', resolvingFact: 'Observe the replacement binding and Ready condition after sync; a competing reservation can consume the spare before then.' }
                : { status: 'blocked', statement: 'No eligible node currently fits the one-GPU surge replacement without preemption. maxUnavailable=0 retains the ready old replica.', resolvingFact: 'Receive fresh evidence of one whole GPU plus other required resources free on a candidate-eligible node.' } };
    } catch (error) {
        if (!(error instanceof ReplayError)) throw error;
        return { kind: 'cloudproof.whole-gpu-advice', schemaVersion: 1, advisoryOnly: true, asOf: input?.snapshot?.sealed,
            evaluation: input?.evaluation, recommendation: { status: 'inconclusive', statement: error.message }, error: { code: error.code, message: error.message } };
    }
}

function placementReadiness(pod, observations) {
    const scheduled = pod.status?.conditions?.find(c => c.type === 'PodScheduled' && c.status === 'True');
    const readyCondition = pod.status?.conditions?.find(c => c.type === 'Ready' && c.status === 'True');
    const history = observations.filter(o => o.pod?.metadata?.uid === pod.metadata.uid);
    const binding = history.find(o => o.pod.spec?.nodeName && o.pod.status?.conditions?.some(c => c.type === 'PodScheduled' && c.status === 'True'));
    const firstReady = history.find(o => ready(o.pod));
    const delta = scheduled && readyCondition ? (Date.parse(readyCondition.lastTransitionTime) - Date.parse(scheduled.lastTransitionTime)) / 1000 : null;
    const validDuration = delta !== null && Number.isFinite(delta) && delta >= 0;
    return { uid: pod.metadata.uid, placement: pod.spec.nodeName ? 'bound' : 'pending', node: pod.spec.nodeName || null,
        applicationReady: ready(pod), scheduledAt: scheduled?.lastTransitionTime || null, readyAt: readyCondition?.lastTransitionTime || null,
        schedulingToReadySeconds: validDuration ? delta : null,
        timingInconclusiveReason: delta !== null && !validDuration ? 'Invalid or non-monotonic Kubernetes condition timestamps' : null,
        firstBindingReceipt: binding?.received || null, firstReadyReceipt: firstReady?.received || null,
        collectorObservationDeltaSeconds: binding && firstReady ? Number(stamp(firstReady.received) - stamp(binding.received)) / 1e9 : null,
        timingDefinition: 'Condition duration uses Kubernetes occurrence timestamps; collector delta measures observation receipts, not exact startup latency.' };
}
module.exports = { RESOURCE, whole, requests, eligibility, tolerates, adviseWholeGpu, placementReadiness };
