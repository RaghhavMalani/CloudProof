'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');

const RUN_ID = '20261122T133757Z-5003e0';
const DEFAULT_STALE_MS = 5 * 60 * 1000;
const clone = value => JSON.parse(JSON.stringify(value));
function stable(value) {
    return Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
}
function digest(value) { return crypto.createHash('sha256').update(JSON.stringify(stable(value))).digest('hex'); }
function fail(message, code = 'invalid-snapshot') { throw Object.assign(new Error(message), { code }); }
function cpuM(value = '0') {
    const match = /^(\d+(?:\.\d+)?)(m|u|n)?$/.exec(String(value));
    if (!match) fail('Unsupported Kubernetes CPU quantity');
    const amount = Number(match[1]) * ({ m: 1, u: .001, n: .000001 }[match[2]] || 1000);
    if (!Number.isFinite(amount) || amount < 0) fail('Invalid CPU quantity');
    return amount;
}
function memoryBytes(value = '0') {
    const match = /^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti|K|M|G|T)?$/.exec(String(value));
    if (!match) fail('Unsupported Kubernetes memory quantity');
    const amount = Number(match[1]) * ({ Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, K: 1e3, M: 1e6, G: 1e9, T: 1e12 }[match[2]] || 1);
    if (!Number.isFinite(amount) || amount < 0) fail('Invalid Kubernetes memory quantity');
    return amount;
}
function podRequest(spec, resource, parse) {
    // Pod-level budgets override container aggregation for this resource;
    // runtime overhead remains additional to the declared budget.
    if (spec.resources?.requests?.[resource] !== undefined) return parse(spec.resources.requests[resource]) + parse(spec.overhead?.[resource]);
    const ordinary = (spec.containers || []).reduce((sum, container) => sum + parse(container.resources?.requests?.[resource]), 0);
    let runningSidecars = 0, initPeak = 0;
    for (const container of spec.initContainers || []) {
        const request = parse(container.resources?.requests?.[resource]);
        if (container.restartPolicy === 'Always') runningSidecars += request;
        initPeak = Math.max(initPeak, runningSidecars + (container.restartPolicy === 'Always' ? 0 : request));
    }
    return Math.max(ordinary + runningSidecars, initPeak) + parse(spec.overhead?.[resource]);
}
function list(objects, key) {
    if (!objects[key] || !Array.isArray(objects[key].items)) fail(`Missing Kubernetes ${key} list`);
    return objects[key].items;
}
function normalizeSnapshot(input, options = {}) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) fail('Expected a Kubernetes snapshot object');
    const raw = input.snapshot || input;
    if (!raw.objects || typeof raw.objects !== 'object') fail('Snapshot must contain Kubernetes object lists');
    const nodes = list(raw.objects, 'nodes');
    const deployments = list(raw.objects, 'deployments');
    const pods = list(raw.objects, 'allPods');
    const observedAt = raw.sealed?.utc || raw.observedAt;
    const timestamp = Date.parse(observedAt);
    const now = options.now === undefined ? Date.now() : Number(options.now);
    if (!Number.isFinite(timestamp) || timestamp > now + 30_000) fail('Snapshot observation time is missing or in the future');
    if (nodes.length > 5000 || deployments.length > 20000 || pods.length > 100000) fail('Snapshot exceeds import limits');
    const clusterId = options.clusterId || 'imported-cluster';
    const source = options.source || { kind: 'imported-fixture', label: 'Imported Kubernetes fixture; unverified provenance' };
    const workloads = deployments.map(deployment => {
        if (deployment.kind !== 'Deployment' || !deployment.metadata?.name || !deployment.metadata?.namespace || !deployment.metadata?.uid || !deployment.metadata?.resourceVersion || !deployment.spec?.template?.spec) fail('Deployment identity or pod specification is missing');
        const spec = deployment.spec.template.spec;
        if (!Array.isArray(spec.containers) || !spec.containers.length) fail('Deployment containers are missing');
        const name = deployment.metadata.name;
        const resources = {
            requestCpuM: podRequest(spec, 'cpu', cpuM),
            limitCpuM: spec.resources?.limits?.cpu !== undefined ? cpuM(spec.resources.limits.cpu)
                : spec.containers.every(c => c.resources?.limits?.cpu !== undefined) ? spec.containers.reduce((sum, c) => sum + cpuM(c.resources.limits.cpu), 0) : null,
            requestMemoryBytes: podRequest(spec, 'memory', memoryBytes),
            limitMemoryBytes: spec.resources?.limits?.memory !== undefined ? memoryBytes(spec.resources.limits.memory)
                : spec.containers.every(c => c.resources?.limits?.memory !== undefined) ? spec.containers.reduce((sum, c) => sum + memoryBytes(c.resources.limits.memory), 0) : null,
        };
        const historicalCheckout = source.kind === 'historical-study' && name === 'api' && deployment.metadata.namespace === 'cpu-stage';
        const matchLabels = deployment.spec.selector?.matchLabels;
        const workloadPods = matchLabels && Object.keys(matchLabels).length ? pods.filter(pod =>
            pod.metadata?.namespace === deployment.metadata.namespace && pod.spec?.nodeName &&
            !['Succeeded', 'Failed'].includes(pod.status?.phase) &&
            Object.entries(matchLabels).every(([key, value]) => pod.metadata.labels?.[key] === value)) : [];
        return {
            id: historicalCheckout ? 'checkout' : source.kind === 'historical-study' && name === 'frontend' ? 'frontend' : `${clusterId}/${deployment.metadata.namespace}/${name}`,
            name, displayName: historicalCheckout ? 'Checkout API' : name === 'frontend' ? 'Checkout frontend' : name,
            kind: 'Deployment', namespace: deployment.metadata.namespace, clusterId,
            uid: deployment.metadata.uid, resourceVersion: deployment.metadata.resourceVersion,
            replicas: deployment.spec.replicas ?? 1, readyReplicas: deployment.status?.readyReplicas || 0,
            updatedReplicas: deployment.status?.updatedReplicas || 0,
            nodeNames: [...new Set(workloadPods.map(pod => pod.spec.nodeName))],
            status: deployment.status?.observedGeneration !== deployment.metadata.generation ? 'reconciling'
                : (deployment.status?.readyReplicas || 0) >= (deployment.spec.replicas ?? 1) ? 'ready' : 'degraded',
            resources, manifest: clone(deployment), telemetry: null,
            telemetryState: 'not-connected', observedAt,
        };
    });
    if (new Set(workloads.map(w => w.uid)).size !== workloads.length || new Set(workloads.map(w => w.id)).size !== workloads.length) fail('Duplicate workload identities');
    const normalizedNodes = nodes.map(node => {
        if (!node.metadata?.name || !node.metadata?.uid || !node.status?.allocatable) fail('Node identity or allocatable resources missing');
        const assigned = pods.filter(p => p.spec?.nodeName === node.metadata.name && !['Succeeded', 'Failed'].includes(p.status?.phase));
        const allocatedCpuM = assigned.reduce((sum, pod) => sum + podRequest(pod.spec, 'cpu', cpuM), 0);
        const allocatableCpuM = cpuM(node.status.allocatable.cpu);
        const allocatedMemoryBytes = assigned.reduce((sum, pod) => sum + podRequest(pod.spec, 'memory', memoryBytes), 0);
        const allocatableMemoryBytes = memoryBytes(node.status.allocatable.memory);
        return {
            id: node.metadata.uid, name: node.metadata.name, clusterId,
            ready: node.status.conditions?.some(c => c.type === 'Ready' && c.status === 'True') || false,
            schedulable: !node.spec?.unschedulable,
            zone: node.metadata.labels?.['topology.kubernetes.io/zone'] || null,
            allocatableCpuM, allocatedCpuM, availableCpuM: allocatableCpuM - allocatedCpuM,
            allocatableMemoryBytes, allocatedMemoryBytes, availableMemoryBytes: allocatableMemoryBytes - allocatedMemoryBytes,
            allocatedPods: assigned.length, allocatablePods: Number(node.status.allocatable.pods || 0),
            allocatableGpus: Number(node.status.allocatable['nvidia.com/gpu'] || 0),
            labels: clone(node.metadata.labels || {}), taints: clone(node.spec?.taints || []),
        };
    });
    if (new Set(normalizedNodes.map(n => n.id)).size !== normalizedNodes.length) fail('Duplicate node identities');
    const namespaceNames = [...new Set(workloads.map(w => w.namespace).concat(pods.map(p => p.metadata?.namespace).filter(Boolean)))].sort();
    const stale = source.kind === 'historical-study' || now - timestamp > (options.staleAfterMs || DEFAULT_STALE_MS);
    const snapshot = {
        kind: 'cloudproof.fleet-snapshot', schemaVersion: 1, id: raw.clockDomain || digest(raw),
        source, observedAt, importedAt: source.kind === 'historical-study' ? observedAt : new Date(now).toISOString(),
        stale, historical: source.kind === 'historical-study', readOnly: true,
        clusters: [{ id: clusterId, name: options.clusterName || clusterId, context: options.context || null,
            status: source.kind === 'live-kubernetes' ? 'connected-readonly' : source.kind === 'historical-study' ? 'historical-snapshot' : 'imported-fixture', observedAt }],
        namespaces: namespaceNames.map(name => ({ id: `${clusterId}/${name}`, name, clusterId })),
        workloads, nodes: normalizedNodes,
        capacity: {
            allocatableCpuM: normalizedNodes.reduce((sum, node) => sum + node.allocatableCpuM, 0),
            allocatedCpuM: normalizedNodes.reduce((sum, node) => sum + node.allocatedCpuM, 0),
            availableCpuM: normalizedNodes.reduce((sum, node) => sum + node.availableCpuM, 0),
            allocatableMemoryBytes: normalizedNodes.reduce((sum, node) => sum + node.allocatableMemoryBytes, 0),
            availableMemoryBytes: normalizedNodes.reduce((sum, node) => sum + node.availableMemoryBytes, 0),
            allocatableGpus: normalizedNodes.reduce((sum, node) => sum + node.allocatableGpus, 0),
            scope: 'Kubernetes request reservations; scheduling constraints still apply. Not billable provider capacity.',
        },
        integrity: { originVerified: Boolean(options.originVerified), rawSnapshotSha256: digest(raw) },
        warnings: [
            ...(stale ? ['Snapshot is stale. Refresh current capacity before any promotion decision.'] : []),
            ...(source.kind !== 'live-kubernetes' ? ['Retained or imported snapshot, not a current provider connection.'] : []),
            'CPU requests reserve scheduler capacity; CPU limits control quota. Neither alone proves a cloud billing reduction.',
            'Telemetry ingestion is separate. Kubernetes readiness is not latency verification.',
        ],
    };
    snapshot.digest = digest(snapshot);
    return snapshot;
}
function loadHistoricalFleet(root = path.resolve(__dirname, '../..'), options = {}) {
    const relative = `cpu-live-study-evidence/${RUN_ID}/initial/F03W28/input.json`;
    const bytes = fs.readFileSync(path.join(root, relative));
    const input = JSON.parse(bytes);
    const fleet = normalizeSnapshot(input.snapshot, {
        ...options, clusterId: 'study-kind', clusterName: 'CPU staging · retained study',
        context: `kind-cp-live-${RUN_ID.toLowerCase()}`,
        source: { kind: 'historical-study', label: 'Real retained kind staging snapshot · 22 Nov 2026', runId: RUN_ID,
            path: relative, fileSha256: crypto.createHash('sha256').update(bytes).digest('hex') }, originVerified: true,
    });
    return fleet;
}
function verifySnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object' || typeof snapshot.digest !== 'string') return false;
    const { digest: expected, ...payload } = snapshot;
    return digest(payload) === expected;
}
function defaultRun(command, args, options) {
    return new Promise((resolve, reject) => execFile(command, args, options, (error, stdout) => error ? reject(error) : resolve(stdout)));
}
async function connectReadOnly({ context, kubeconfig, kubectl = 'kubectl', enabled = false, run = defaultRun, now = Date.now() } = {}) {
    if (!enabled) fail('Live Kubernetes is disabled. Start with CLOUDPROOF_ALLOW_LIVE_READONLY=1 and an explicit context.', 'provider-disabled');
    if (typeof context !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._/@:-]{0,199}$/.test(context)) fail('An explicit Kubernetes context is required', 'context-required');
    if (kubeconfig && typeof kubeconfig !== 'string') fail('Invalid configured kubeconfig');
    const common = ['--context', context, '--request-timeout=8s'];
    if (kubeconfig) common.push('--kubeconfig', kubeconfig);
    const commands = [ ['nodes', 'nodes'], ['deployments', 'deployments', '--all-namespaces'], ['allPods', 'pods', '--all-namespaces'] ];
    const objects = {};
    const receipts = {};
    try {
        await Promise.all(commands.map(async ([key, resource, ...flags]) => {
            const requested = new Date().toISOString();
            const stdout = await run(kubectl, [...common, 'get', resource, ...flags, '-o', 'json'], { timeout: 10000, maxBuffer: 24 * 1024 * 1024, windowsHide: true, encoding: 'utf8' });
            objects[key] = JSON.parse(stdout);
            receipts[key] = { requested, received: new Date().toISOString(), sha256: crypto.createHash('sha256').update(stdout).digest('hex') };
        }));
    } catch (error) {
        fail(`Read-only Kubernetes connection failed (${error.code || 'request-failed'}). Check context, connectivity and get/list permissions.`, 'provider-disconnected');
    }
    const observedAt = new Date(Math.max(now, Date.now())).toISOString();
    return normalizeSnapshot({ kind: 'cloudproof.readonly-kubernetes-snapshot', objects, receipts, observedAt }, {
        clusterId: `live:${context}`, clusterName: context, context,
        source: { kind: 'live-kubernetes', label: 'Live read-only Kubernetes get/list' }, originVerified: true,
    });
}

module.exports = { RUN_ID, DEFAULT_STALE_MS, cpuM, memoryBytes, podRequest, normalizeSnapshot, loadHistoricalFleet, verifySnapshot, connectReadOnly, digest };
