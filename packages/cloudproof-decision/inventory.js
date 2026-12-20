'use strict';

const legacy = require('../cloudproof-product/fleet');
const contracts = require('./contracts');
const clone = value => JSON.parse(JSON.stringify(value));
const fail = (message, code = 'invalid-inventory') => { throw Object.assign(new Error(message), { code }); };
const parseTime = value => typeof value === 'string' ? Date.parse(value) : NaN;
const SOURCE_MODES = new Set(['import', 'connected', 'fixture', 'archive']);

function source(mode, refs, limitations) { return { mode, sourceRefs: refs || [], limitations: limitations || [] }; }
function objectList(raw, name, required = false) {
    const value = raw.objects?.[name];
    if (!value) { if (required) fail(`Missing ${name} inventory`); return null; }
    if (!Array.isArray(value.items)) fail(`Invalid ${name} list`);
    return value.items;
}
const { projectManifest } = require('./manifest-projection');
function unsupportedPlacement(spec) {
    const values = [];
    for (const key of ['affinity', 'topologySpreadConstraints', 'schedulingGates', 'resourceClaims', 'runtimeClassName', 'priorityClassName', 'schedulerName', 'nodeName']) {
        if (spec[key] && !(key === 'schedulerName' && spec[key] === 'default-scheduler')) values.push(key);
    }
    if ((spec.tolerations || []).some(t => t.effect === 'NoExecute' && t.tolerationSeconds !== undefined)) values.push('time-bounded-NoExecute');
    if ((spec.containers || []).some(c => Object.keys({ ...c.resources?.limits, ...c.resources?.requests }).some(k => !['cpu','memory'].includes(k)))) values.push('extended-resource-placement');
    if (spec.overhead && Object.keys(spec.overhead).length) values.push('runtime-overhead-rollout');
    if (spec.volumes?.some(v => v.persistentVolumeClaim || v.csi || v.hostPath)) values.push('volume-topology');
    if (spec.containers?.some(c => c.ports?.some(p => p.hostPort))) values.push('host-ports');
    if (spec.initContainers?.length) values.push('init-container-rollout');
    if (spec.resources) values.push('pod-level-resource-rollout');
    return values;
}
function missingPodResources(pod) {
    const spec = pod.spec || {};
    if (!Array.isArray(spec.containers) || !spec.containers.length) return true;
    return [...spec.containers, ...(spec.initContainers || [])].some(c =>
        c.resources?.requests?.cpu === undefined || c.resources?.requests?.memory === undefined);
}
function normalizeInventory(input, options = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('An inventory object is required');
    const raw = input.snapshot || input;
    if (raw.kind === 'cloudproof.kubernetes-inventory' && raw.schemaVersion !== 1) fail('Unsupported Kubernetes inventory schema version');
    if (raw.kind === 'Secret' || raw.objects?.secrets) fail('Kubernetes Secrets are not accepted');
    const mode = options.mode || 'import';
    if (!SOURCE_MODES.has(mode)) fail('Unsupported inventory source mode');
    const now = options.now ?? Date.now();
    if (!Number.isFinite(now)) fail('Invalid evaluation time');
    // Restricted readers can carry leftover rows from an earlier capture.
    // Preserve the declared visibility gap, never use or expose those rows.
    const nodeHidden=raw.scope?.nodeAccess!==undefined && raw.scope.nodeAccess!=='observed';
    const visible=nodeHidden ? {...raw, objects:{...raw.objects,nodes:{items:[]}}} : raw;
    const nodes = objectList(visible, 'nodes', true);
    const deployments = objectList(raw, 'deployments', true);
    const pods = objectList(raw, 'allPods', true);
    const replicasets = objectList(raw, 'replicaSets') || objectList(raw, 'replicasets');
    const events = objectList(raw, 'events');
    const quotas = objectList(raw, 'resourceQuotas') || objectList(raw, 'resourcequotas');
    const namespaces=raw.scope?.namespaces;
    if (namespaces!==undefined && (!Array.isArray(namespaces) || !namespaces.length ||
        namespaces.some(n=>typeof n!=='string' || !n.trim()) || new Set(namespaces).size!==namespaces.length ||
        deployments.some(d=>!namespaces.includes(d.metadata?.namespace))))
        fail('Deployment is outside the declared namespace scope or scope is invalid');
    const completeGlobal=raw.scope?.globalPodAccounting===true;
    if (pods.some(p => !p.metadata?.uid || !p.metadata?.name || !p.metadata?.namespace) || new Set(pods.map(p => p.metadata.uid)).size !== pods.length) fail('Pod identities are incomplete or duplicated');
    if (replicasets && (replicasets.some(rs => !rs.metadata?.uid || !rs.metadata?.namespace) || new Set(replicasets.map(rs => rs.metadata.uid)).size !== replicasets.length)) fail('ReplicaSet identities are incomplete or duplicated');
    for (const deployment of deployments) {
        for (const container of [...(deployment.spec?.template?.spec?.containers || []), ...(deployment.spec?.template?.spec?.initContainers || [])]) {
            const resources = container.resources || {};
            for (const [resource, parse] of [['cpu', legacy.cpuM], ['memory', legacy.memoryBytes]]) {
                if (resources.requests?.[resource] !== undefined && resources.limits?.[resource] !== undefined
                    && parse(resources.requests[resource]) > parse(resources.limits[resource])) fail(`Container ${resource} request exceeds its limit`);
            }
        }
    }
    const observedAt = raw.observedAt || raw.sealed?.utc;
    const timestamp = parseTime(observedAt);
    if (!Number.isFinite(timestamp) || timestamp > now + 30000) fail('Observation timestamp is missing, invalid or in the future');
    const receipts = raw.receipts || {};
    const bounds = [];
    const receiptSummary = {};
    for (const [key, receipt] of Object.entries(receipts)) {
        const started = receipt.requested || receipt.startedAt;
        const finished = receipt.received || receipt.receivedAt;
        const a = parseTime(started), b = parseTime(finished);
        if (!Number.isFinite(a) || !Number.isFinite(b) || a > b || b > now + 30000) fail(`Conflicting collection timestamps for ${key}`);
        bounds.push(a, b);
        receiptSummary[key] = { requested: started, received: finished, ...(receipt.sha256 ? { sha256: receipt.sha256 } : {}) };
    }
    const skewMs = bounds.length ? Math.max(...bounds) - Math.min(...bounds) : null;
    const completeRequiredReceipts = ['nodes', 'deployments', 'allPods'].every(key => Object.hasOwn(receiptSummary, key));
    const maxSkewMs = options.maxSkewMs ?? 10000;
    if (bounds.length && timestamp < Math.max(...bounds) - maxSkewMs) fail('Observation time predates completed inventory collection');
    if (bounds.length && timestamp > Math.max(...bounds) + maxSkewMs)
        fail('Observation time is newer than the inventory receipts. Supply a coherent collection.');
    const sourceRefs = options.sourceRefs || [{ kind: 'inventory-import', digest: legacy.digest(raw), observedAt }];
    const environmentId = options.environmentId || options.clusterId || 'imported-cluster';
    if (typeof environmentId !== 'string' || !environmentId.trim()) fail('Environment identity is required');
    const sourceKind = mode === 'archive' ? 'historical-study' : mode === 'connected' ? 'live-kubernetes' : 'imported-fixture';
    const normalized = legacy.normalizeSnapshot(visible, { now, clusterId: environmentId, clusterName: options.clusterName || environmentId,
        source: { kind: sourceKind, label: mode === 'fixture' ? 'Explicit illustrative fixture' : mode === 'import' ? 'Imported Kubernetes inventory' : mode === 'archive' ? 'Retained historical inventory' : 'Last-observed read-only Kubernetes inventory' },
        staleAfterMs: options.staleAfterMs, originVerified: mode === 'connected' || mode === 'archive' });
    const limitations = [];
    if (raw.consistency) limitations.push(raw.consistency.statement);
    if (raw.scope?.nodeAccess && raw.scope.nodeAccess !== 'observed') limitations.push('Node access is absent; node allocatable and node-level placement questions are Inconclusive.');
    if (raw.consistency && !raw.consistency.stableBetweenReads) limitations.push('Observed resource-version drift or missing versions prevents a coherent capacity assertion.');
    if (!completeGlobal) limitations.push('Namespace-scoped collection cannot account for reservations in unrelated namespaces; global placement capability is withheld.');
    if (!replicasets) limitations.push('ReplicaSet observations are absent; Deployment ownership may require a label-based inference.');
    if (!events) limitations.push('Scheduler events are unavailable.');
    if (!quotas) limitations.push('Namespace ResourceQuota observations are unavailable.');
    if (skewMs === null) limitations.push('Per-resource collection receipts are absent; collection skew is unknown.');
    if (!completeRequiredReceipts) limitations.push('One or more required inventory resources lack a collection receipt; placement freshness is not established.');
    if (skewMs !== null && skewMs > maxSkewMs) limitations.push('Collection skew exceeds the admitted placement interval.');
    const incompletePods = pods.filter(p => !['Succeeded', 'Failed'].includes(p.status?.phase) && missingPodResources(p)).map(p => p.metadata?.uid || p.metadata?.name || 'unknown');
    if (incompletePods.length) limitations.push('Some active pod resource declarations are incomplete; available capacity cannot be certified.');
    // Missing allocatable fields default to zero in the legacy projection.
    // A missing observation cannot serve as a witnessed lack of capacity.
    const incompleteNodeCount=nodes.filter(node=>{
        const capacity=node.status?.allocatable;
        const ready=(node.status?.conditions || []).filter(c=>c.type==='Ready');
        return capacity?.cpu==null || capacity?.memory==null || !/^\d+$/.test(String(capacity?.pods)) ||
            !Number.isSafeInteger(Number(capacity.pods)) || ready.length!==1 || !['True','False'].includes(ready[0].status);
    }).length;
    if (incompleteNodeCount) limitations.push('Node capacity or readiness is unobserved. Placement is unresolved.');
    const deploymentByUid = new Map(deployments.map(d => [d.metadata.uid, d]));
    const workloadByUid = new Map(normalized.workloads.map(w => [w.uid, w]));
    const rsOwners = new Map((replicasets || []).map(rs => [rs.metadata?.uid, rs.metadata?.ownerReferences?.find(o => o.kind === 'Deployment' && o.controller !== false)?.uid]));
    for (const rs of replicasets || []) {
        const parent = deploymentByUid.get(rsOwners.get(rs.metadata.uid));
        if (parent && parent.metadata.namespace !== rs.metadata.namespace) fail('ReplicaSet owner crosses a namespace boundary');
    }
    for (const pod of pods) {
        const owner = pod.metadata.ownerReferences?.find(o => o.controller !== false);
        const rs = owner?.kind === 'ReplicaSet' ? (replicasets || []).find(row => row.metadata.uid === owner.uid) : null;
        const deployment = owner?.kind === 'Deployment' ? deploymentByUid.get(owner.uid) : null;
        if ((rs && rs.metadata.namespace !== pod.metadata.namespace) || (deployment && deployment.metadata.namespace !== pod.metadata.namespace)) fail('Pod owner crosses a namespace boundary');
    }
    normalized.nodes = normalized.nodes.map(n => ({ ...n, uid: n.id, resourceVersion: nodes.find(row => row.metadata.uid === n.id)?.metadata?.resourceVersion || null }));
    normalized.workloads = normalized.workloads.map(w => {
        const deployment = deploymentByUid.get(w.uid), spec = deployment.spec.template.spec;
        const unsupported = unsupportedPlacement(spec);
        return { ...w, availableReplicas: deployment.status?.availableReplicas ?? null, environmentId, manifest: projectManifest(deployment), manifestComplete: false,
            deletionTimestamp: deployment.metadata?.deletionTimestamp || null, observedStrategy: clone(deployment.observedStrategy || deployment.spec.strategy || null),
            rawManifestDigest: legacy.digest(deployment),
            manifestCoverage: 'resource-projection-only; export patches against the original reviewed manifest',
            unsupportedPlacement: unsupported, scheduling: { nodeSelector: clone(spec.nodeSelector || {}), tolerations: clone(spec.tolerations || []),
                affinity: clone(spec.affinity || null), topologySpreadConstraints: clone(spec.topologySpreadConstraints || []) },
            missingResourceDeclarations: missingPodResources({ spec }),
            provenance: source(mode, sourceRefs, ['This manifest projection omits application configuration, credentials and admission defaults.']) };
    });
    const normalizedPods = pods.map(pod => {
        const owner = pod.metadata?.ownerReferences?.find(o => o.controller !== false);
        const workloadUid = owner?.kind === 'Deployment' ? owner.uid : owner?.kind === 'ReplicaSet' ? rsOwners.get(owner.uid) : null;
        const workload = workloadByUid.get(workloadUid);
        return { id: pod.metadata?.uid || `${pod.metadata?.namespace}/${pod.metadata?.name}`, uid: pod.metadata?.uid || null,
            resourceVersion: pod.metadata?.resourceVersion || null, deletionTimestamp: pod.metadata?.deletionTimestamp || null,
            name: pod.metadata?.name || null, namespace: pod.metadata?.namespace || null, environmentId,
            workloadId: workload?.id || null, workloadUid: workloadUid || null,
            ownership: workload ? 'observed-owner-reference' : 'unresolved', nodeName: pod.spec?.nodeName || null,
            phase: pod.status?.phase || 'Unknown', requestCpuM: missingPodResources(pod) ? null : legacy.podRequest(pod.spec, 'cpu', legacy.cpuM),
            requestMemoryBytes: missingPodResources(pod) ? null : legacy.podRequest(pod.spec, 'memory', legacy.memoryBytes),
            ready: pod.status?.conditions?.find(c => c.type === 'Ready')?.status === 'True', restartCount: (pod.status?.containerStatuses || []).reduce((n,c) => n + (c.restartCount || 0), 0),
            schedulingState: pod.metadata?.deletionTimestamp ? 'terminating' : pod.spec?.nodeName ? 'bound' : ['Succeeded','Failed'].includes(pod.status?.phase) ? 'terminal' : 'unbound',
            observedAt, provenance: source(mode, sourceRefs, workload ? [] : ['Pod-to-workload controller chain is incomplete.']) };
    });
    const result = { ...normalized, environmentId, mode, pods: normalizedPods,
        replicaSets: (replicasets || []).map(rs => ({ uid: rs.metadata?.uid, resourceVersion: rs.metadata?.resourceVersion || null, deletionTimestamp: rs.metadata?.deletionTimestamp || null, replicas: rs.spec?.replicas ?? null, readyReplicas: rs.status?.readyReplicas ?? null, name: rs.metadata?.name, namespace: rs.metadata?.namespace,
            deploymentUid: rs.metadata?.ownerReferences?.find(o => o.kind === 'Deployment')?.uid || null })),
        schedulerEvents: (events || []).filter(e => e.reason?.includes('Schedul') || e.reportingComponent === 'default-scheduler' || e.source?.component === 'default-scheduler').map(e => ({
            uid: e.metadata?.uid || null, resourceVersion: e.metadata?.resourceVersion || null, name: e.metadata?.name || null, namespace: e.metadata?.namespace || null, reason: e.reason || null,
            involvedUid: e.involvedObject?.uid || e.regarding?.uid || null, observedAt: e.lastTimestamp || e.eventTime || e.metadata?.creationTimestamp || observedAt })),
        resourceQuotas: (quotas || []).map(q => ({ name: q.metadata?.name, uid: q.metadata?.uid || null, resourceVersion: q.metadata?.resourceVersion || null, namespace: q.metadata?.namespace,
            scopes: clone(q.spec?.scopes || []), scopeSelector: clone(q.spec?.scopeSelector || null), hard: clone(q.status?.hard || q.spec?.hard || {}), used: clone(q.status?.used || {}) })),
        consistency: clone(raw.consistency || null), collectionSkewMs: skewMs,
        scope: { namespaces: [...new Set(deployments.map(d => d.metadata.namespace))], globalPodAccounting: null, ...clone(raw.scope || {}) },
        collectorIdentity: clone(raw.identity || null), permissionReview: clone(raw.permissionReview || null),
        collection: { receipts: receiptSummary, incompleteNodeCount, skewMs, maxSkewMs, completeRequiredReceipts, completeResourceAccounting: incompletePods.length === 0, unboundActivePodIds: pods.filter(p => !p.spec?.nodeName && !['Succeeded','Failed'].includes(p.status?.phase)).map(p => p.metadata.uid),
            incompletePodIds: incompletePods, missingPermissions: clone(options.missingPermissions || []) },
        capabilities: { inventory: true, nodeAllocatable: nodes.length > 0, completeGlobalReservations: completeGlobal, placement: nodes.length > 0 && !incompleteNodeCount && completeGlobal && raw.consistency?.stableBetweenReads !== false && !pods.some(p => p.metadata?.deletionTimestamp) && !pods.some(p => !p.spec?.nodeName && !['Succeeded','Failed'].includes(p.status?.phase)) && completeRequiredReceipts && incompletePods.length === 0 && skewMs !== null && skewMs <= maxSkewMs && quotas !== null && normalized.workloads.every(w => !w.unsupportedPlacement.length),
            schedulerEvents: events !== null, replicaSetOwnership: replicasets !== null, resourceQuotas: quotas !== null,
            historicalCpu: false, traces: false, applicationSlo: false, automaticInfrastructureWrites: false },
        supportedObservations: [...(nodes.length ? ['nodes'] : []), 'deployments', 'pods', ...(replicasets ? ['replicaSets'] : []), ...(events ? ['schedulerEvents'] : []), ...(quotas ? ['resourceQuotas'] : [])],
        unsupportedObservations: ['historical-demand-without-telemetry', 'application-latency-without-measurements', ...new Set(normalized.workloads.flatMap(w => w.unsupportedPlacement))],
        provenance: source(mode, sourceRefs, limitations), warnings: [...normalized.warnings, ...limitations] };
    if (!completeGlobal || !nodes.length || incompleteNodeCount) {
        result.capacity = { ...result.capacity, availableCpuM: null, availableMemoryBytes: null, scope: 'Capacity or reservation coverage is incomplete. Free cluster capacity is unknown.' };
        if (!result.nodes.length) result.capacity = { ...result.capacity, allocatableCpuM: null, allocatedCpuM: null, allocatableMemoryBytes: null, availableMemoryBytes: null };
        result.nodes = result.nodes.map(n => ({ ...n, availableCpuM: null, availableMemoryBytes: null }));
    }
    delete result.digest;
    return contracts.seal('InfrastructureSnapshot', result);
}

// Older persisted snapshots can have a valid content hash but predate the
// explicit visibility checks. Never restore a stronger claim from those files.
function compatibleCoverage(snapshot) {
    const scope=snapshot.scope;
    if (snapshot.workloads.some(w=>!Array.isArray(scope?.namespaces) || !scope.namespaces.includes(w.namespace))) return false;
    if (snapshot.nodes.length && scope?.nodeAccess!==undefined && scope.nodeAccess!=='observed') return false;
    const receipts=Object.values(snapshot.collection?.receipts || {}).map(r=>parseTime(r.received));
    if (receipts.length && parseTime(snapshot.observedAt)>Math.max(...receipts)+snapshot.collection.maxSkewMs) return false;
    if (snapshot.nodes.length && scope?.globalPodAccounting===true) return true;
    return snapshot.capabilities.placement===false && snapshot.nodes.every(n=>n.availableCpuM===null && n.availableMemoryBytes===null);
}

async function collectReadOnly(options = {}) {
    return require('./collector').collectSnapshot(options);
}

module.exports = { compatibleCoverage, normalizeInventory, collectReadOnly, projectManifest, unsupportedPlacement,
    cpuM: legacy.cpuM, memoryBytes: legacy.memoryBytes, podRequest: legacy.podRequest };
