'use strict';

const { seal, digest } = require('./contracts');

const copy = value => JSON.parse(JSON.stringify(value));
const workloadNode = workload => `workload:${workload.id}`;
const sourceOf = (snapshot, statement) => ({ kind: snapshot.provenance?.mode || snapshot.source?.kind || 'unavailable', snapshotDigest: snapshot.contentDigest || snapshot.digest, observedAt: snapshot.observedAt, statement });

function buildGraph({ snapshot, archive = null, candidate = null, traceEdges = [], serviceMappings = [] } = {}) {
    if (!snapshot || !Array.isArray(snapshot.workloads) || !Array.isArray(snapshot.nodes)) throw new TypeError('A validated infrastructure snapshot is required');
    const nodes = [], edges = [], unknowns = [];
    const addNode = node => { if (!nodes.some(item => item.id === node.id)) nodes.push(node); };
    const addEdge = edge => {
        if (!nodes.some(node => node.id === edge.from) || !nodes.some(node => node.id === edge.to)) throw new TypeError('Dependency edge has an unmapped endpoint');
        edges.push({ id: `edge:${digest(edge).slice(0, 24)}`, confidence: null, ...edge });
    };
    for (const workload of snapshot.workloads) addNode({ id: workloadNode(workload), type: 'workload', workloadId: workload.id,
        label: workload.displayName || workload.name, namespace: workload.namespace, uid: workload.uid });
    for (const node of snapshot.nodes) addNode({ id: `node:${node.name}`, type: 'node', label: node.name, uid: node.id || node.uid });
    const raw = archive?.rawSnapshot || archive?.placementInput?.snapshot;
    const rawPods = raw?.objects?.allPods?.items || [];
    const replicaSets = raw?.objects?.replicasets?.items || [];
    const capturedPods = snapshot.pods?.length ? snapshot.pods : rawPods;
    const pods = capturedPods.map(pod => {
        const rawPod = pod.metadata ? pod : rawPods.find(item => item.metadata?.uid === (pod.uid || pod.id));
        const owner = (pod.ownerReferences || rawPod?.metadata?.ownerReferences || []).find(item => item.kind === 'ReplicaSet' && item.controller);
        const rs = replicaSets.find(item => item.metadata?.uid === owner?.uid);
        const depOwner = rs?.metadata?.ownerReferences?.find(item => item.kind === 'Deployment' && item.controller);
        const namespace = pod.namespace || rawPod?.metadata?.namespace;
        const workload = snapshot.workloads.find(item => item.uid === depOwner?.uid && item.namespace === namespace);
        return { uid: pod.uid || pod.id || rawPod?.metadata?.uid, name: pod.name || rawPod?.metadata?.name, namespace,
            nodeName: pod.nodeName || rawPod?.spec?.nodeName, workloadId: pod.workloadId || workload?.id || null };
    });
    for (const pod of pods) {
        if (!pod.uid || !pod.name) continue;
        const id = `pod:${pod.uid}`;
        addNode({ id, type: 'pod', label: pod.name, workloadId: pod.workloadId, namespace: pod.namespace, uid: pod.uid });
        if (pod.workloadId && snapshot.workloads.some(workload => workload.id === pod.workloadId)) addEdge({ from: id, to: `workload:${pod.workloadId}`, relation: 'pod-belongs-to-workload', status: 'observed',
            source: sourceOf(snapshot, 'Pod controller ownership joined through ReplicaSet/Deployment identity.') });
        if (pod.nodeName && nodes.some(node => node.id === `node:${pod.nodeName}`)) addEdge({ from: id, to: `node:${pod.nodeName}`,
            relation: 'pod-runs-on-node', status: 'observed', source: sourceOf(snapshot, 'The captured pod spec records nodeName.') });
    }
    for (const workload of snapshot.workloads) {
        const spec = workload.manifest?.spec?.template?.spec || {};
        const selector = spec.nodeSelector || {};
        const unsupported = workload.unsupportedPlacement || [];
        for (const node of snapshot.nodes.filter(item => Object.entries(selector).every(([key, value]) => item.labels?.[key] === value))) {
            addEdge({ from: workloadNode(workload), to: `node:${node.name}`, relation: 'workload-competes-for-placement-capacity',
                status: 'inferred', applicability: unsupported.length ? 'Additional scheduling mechanisms are unverified.' : 'Declared selector overlap; CPU/memory request capacity is shared.',
                source: sourceOf(snapshot, 'Shared eligible capacity is a scheduling dependency, not measured causal CPU contention.') });
        }
    }
    const sameArchive = archive && (archive.snapshot?.contentDigest || archive.snapshot?.digest) === (snapshot.contentDigest || snapshot.digest);
    const originalGraph = sameArchive ? archive.graph : null;
    if (originalGraph?.evidence?.traceId) {
        const api = snapshot.workloads.find(workload => workload.id === archive.workloadId);
        const frontend = snapshot.workloads.find(workload => workload.name === 'frontend' && workload.namespace === api?.namespace);
        if (api && frontend) {
            const source = { kind: 'retained-joined-trace', ...copy(originalGraph.evidence),
                statement: 'Joined load, frontend-server, frontend-client and API-server span identifiers from the retained experiment.' };
            addNode({ id: 'route:checkout', type: 'request-path', label: 'GET /checkout' });
            addNode({ id: 'service:frontend', type: 'service', label: 'Frontend', workloadId: frontend.id });
            addNode({ id: 'service:api', type: 'service', label: 'Checkout API', workloadId: api.id });
            addEdge({ from: 'route:checkout', to: 'service:frontend', relation: 'request-path-includes-service', status: 'observed', source });
            addEdge({ from: 'service:frontend', to: 'service:api', relation: 'service-calls-service', status: 'observed', source });
            for (const [id, workload] of [['service:frontend', frontend], ['service:api', api]]) addEdge({ from: id, to: workloadNode(workload),
                relation: 'service-maps-to-workload', status: 'observed', source: { ...source, statement: 'Explicit experiment service/namespace/workload identity mapping.' } });
        } else unknowns.push('The retained trace cannot be mapped to both workload identities in this snapshot.');
    } else unknowns.push('No verified joined application trace is bound to this snapshot; application dependency scope is unknown.');
    for (const mapping of serviceMappings) {
        const workload = snapshot.workloads.find(item => item.id === mapping.workloadId && (!mapping.namespace || item.namespace === mapping.namespace));
        if (!workload || !mapping.serviceId || !mapping.source) throw new TypeError('Service mapping requires a known workload and explicit source');
        addNode({ id: mapping.serviceId, type: 'service', label: mapping.label || mapping.serviceId, workloadId: workload.id });
        addEdge({ from: mapping.serviceId, to: workloadNode(workload), relation: 'service-maps-to-workload', status: mapping.status || 'inferred', source: mapping.source });
    }
    for (const edge of traceEdges) {
        if (!['service-calls-service', 'request-path-includes-service'].includes(edge.relation) || !edge.source) throw new TypeError('Imported request edges need a supported relation and explicit source');
        addEdge({ ...copy(edge), status: edge.status || 'observed' });
    }
    if (candidate) {
        const workload = snapshot.workloads.find(item => item.id === candidate.workloadId);
        if (!workload) throw new TypeError('Candidate workload is not in the dependency snapshot');
        addNode({ id: `candidate:${candidate.id}`, type: 'candidate', label: candidate.label || candidate.id, workloadId: workload.id });
        addNode({ id: `objective:${workload.id}:latency`, type: 'objective', label: 'Application latency and errors', workloadId: workload.id });
        addNode({ id: `objective:${workload.id}:placement`, type: 'objective', label: 'Placement and rollout availability', workloadId: workload.id });
        addEdge({ from: `candidate:${candidate.id}`, to: workloadNode(workload), relation: 'rollout-changes-workload', status: 'inferred',
            source: { kind: 'exact-manifest-diff', manifestDigest: candidate.manifestDigest || candidate.manifestSha256, statement: 'Proposed configuration only; not an applied change.' } });
        const changed = (candidate.changes || []).map(change => change.path || '');
        const requestChanged = changed.some(path => /requests\/(cpu|memory)|\/replicas|rollingUpdate/.test(path));
        const limitChanged = changed.some(path => /limits\/(cpu|memory)/.test(path));
        for (const objective of [...(limitChanged ? ['latency'] : []), ...(requestChanged ? ['placement', 'latency'] : [])]) addEdge({
            from: `candidate:${candidate.id}`, to: `objective:${workload.id}:${objective}`, relation: 'candidate-may-affect-objective', status: 'inferred',
            source: { kind: 'resource-semantics', statement: objective === 'placement' ? 'Requests/replicas/rollout strategy can alter reservation and temporary capacity.' : 'Resource headroom can affect application performance; independent evidence is required.' } });
    }
    return seal('DependencyGraph', { id: `graph:${digest({ snapshot: snapshot.contentDigest || snapshot.digest, candidate: candidate?.manifestDigest || null, edges }).slice(0, 24)}`,
        environmentId: snapshot.environmentId || snapshot.clusters?.[0]?.id, snapshotDigest: snapshot.contentDigest || snapshot.digest,
        nodes, edges, unknowns, provenance: snapshot.provenance,
        statement: 'Observed request paths and infrastructure capacity dependencies have distinct semantics. No propagation probability or causal root-cause claim is inferred.' });
}

function scopeImpact(graph, candidate) {
    const direct = `workload:${candidate.workloadId}`;
    const affected = new Set([direct, `candidate:${candidate.id}`]);
    for (const node of graph.nodes) if (node.type === 'service' && node.workloadId === candidate.workloadId) affected.add(node.id);
    let changed = true;
    while (changed) {
        changed = false;
        for (const edge of graph.edges) if (['service-calls-service', 'request-path-includes-service'].includes(edge.relation)
            && affected.has(edge.to) && !affected.has(edge.from)) { affected.add(edge.from); changed = true; }
    }
    const paths = (candidate.changes || []).map(change => change.path || '');
    const capacityChanged = paths.some(path => /requests\/(cpu|memory)|\/replicas|rollingUpdate/.test(path));
    if (capacityChanged) {
        const capacity = graph.edges.filter(edge => edge.from === direct && edge.relation === 'workload-competes-for-placement-capacity');
        const sharedNodes = new Set(capacity.map(edge => edge.to));
        for (const edge of graph.edges) if (edge.relation === 'workload-competes-for-placement-capacity' && sharedNodes.has(edge.to)) {
            affected.add(edge.from); affected.add(edge.to);
        }
    }
    for (const edge of graph.edges) if (edge.from === `candidate:${candidate.id}` && edge.relation === 'candidate-may-affect-objective') affected.add(edge.to);
    const nodeIds = [...affected].filter(id => graph.nodes.some(node => node.id === id));
    return { workloadId: candidate.workloadId, candidateId: candidate.id, nodeIds, affectedNodeIds: nodeIds,
        services: graph.nodes.filter(node => affected.has(node.id) && node.type === 'service'),
        directlyChangedObjects: graph.nodes.filter(node => node.id === direct),
        edges: graph.edges.filter(edge => affected.has(edge.from) && affected.has(edge.to)),
        objectives: graph.nodes.filter(node => affected.has(node.id) && node.type === 'objective'),
        capacityChanged, mechanisms: [
            ...(paths.some(path => /limits\/cpu/.test(path)) ? ['CPU limit changes quota/throttling headroom; it does not change scheduling request reservations.'] : []),
            ...(capacityChanged ? ['Request/replica/strategy changes can affect placement headroom and shared capacity; contention remains a hypothesis.'] : []),
        ], unknowns: copy(graph.unknowns || []), confidence: null };
}

module.exports = { buildGraph, buildDependencyGraph: buildGraph, scopeImpact };
