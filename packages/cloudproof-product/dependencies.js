'use strict';

// Request edges come from the retained traced CPU application. Contention is a
// placement hypothesis, never an observed request edge or a measured outage.
const fs = require('node:fs');
const path = require('node:path');
const ROOT = path.resolve(__dirname, '../..');

function getDependencies(workload = 'checkout', snapshot = {}, options = {}) {
    const selected = typeof workload === 'string'
        ? snapshot.workloads?.find(row => row.id === workload) || { id: workload }
        : workload;
    const id = selected.id || selected.name;
    const supplied = options.changeGraph || selected.changeGraph;
    const historical = snapshot.source?.kind === 'historical-study' || options.historical === true;
    let graph = supplied;
    if (!graph && historical && ['checkout', 'api'].includes(id)) {
        const profile = options.profileId || 'F03W28';
        if (!/^[A-Z][0-9]{2}W[0-9]{2}$/.test(profile)) throw Error('Invalid study profile');
        const file = path.join(ROOT, 'cpu-live-study-evidence/20261122T133757Z-5003e0/initial', profile, 'public.json');
        if (fs.existsSync(file)) graph = JSON.parse(fs.readFileSync(file, 'utf8')).changeGraph;
    }
    if (!graph) return {
        kind: 'cloudproof.product-dependencies', schemaVersion: 1,
        workloadId: id, nodes: [{ id, type: 'workload', label: selected.displayName || selected.name || id }],
        edges: [], paths: [], slos: [], evidence: [], status: 'missing-telemetry',
        statement: 'No measured dependency graph was supplied for this workload. Import traced relationships before impact analysis.',
    };
    const evidence = graph.evidence ? [graph.evidence] : [];
    const nodes = [
        { id: 'route:checkout', type: 'route', label: 'GET /checkout', workloadId: 'frontend', measured: true },
        { id: 'service:frontend', type: 'service', label: 'Frontend', workloadId: 'frontend', measured: true },
        { id: 'service:api', type: 'service', label: 'Checkout API', workloadId: id, measured: true },
    ];
    const edges = [
        { id: 'checkout-frontend', from: 'route:checkout', to: 'service:frontend', kind: 'request', label: 'Serves /checkout', measured: true },
        { id: 'frontend-api', from: 'service:frontend', to: 'service:api', kind: 'request', label: 'GET /work · traced call', measured: true },
    ];
    const selectedNodeNames = selected.nodeNames || (selected.nodeName ? [selected.nodeName] : []);
    for (const nodeName of selectedNodeNames) {
        const nodeId = `node:${nodeName}`;
        nodes.push({ id: nodeId, type: 'node', label: nodeName, measured: false, source: 'supplied-placement' });
        edges.push({ id: `placement:${nodeName}:${id}`, from: 'service:api', to: nodeId,
            kind: 'contention', label: 'Shared CPU placement; contention is unmeasured', measured: false });
        for (const other of snapshot.workloads || []) {
            if (other.id === id || !(other.nodeNames || [other.nodeName]).includes(nodeName)) continue;
            const otherId = `workload:${other.id}`;
            if (!nodes.some(n => n.id === otherId)) nodes.push({ id: otherId, type: 'workload', label: other.displayName || other.name, workloadId: other.id, measured: false });
            edges.push({ id: `placement:${nodeName}:${other.id}`, from: otherId, to: nodeId,
                kind: 'contention', label: 'Co-located; causal contention has not been measured', measured: false });
        }
    }
    return { kind: 'cloudproof.product-dependencies', schemaVersion: 1, workloadId: id,
        nodes, edges, paths: [{ id: 'checkout-request', nodes: ['route:checkout', 'service:frontend', 'service:api'],
            label: graph.affectedPath || 'GET /checkout → frontend → api GET /work', source: 'retained-trace' }],
        slos: [{ id: 'checkout-p99', name: 'Checkout scheduled-arrival p99', targetMs: options.latencyTargetMs || 250,
            maxErrors: 0, source: 'frozen CPU study protocol', scope: 'historical-staging' }],
        evidence, status: 'observed-request-path',
        statement: graph.interpretation || 'Observed call dependency identifies impact; it does not establish a latency guarantee under a new CPU quota.' };
}

function affectedDependencies(graph, workloadId = graph.workloadId) {
    const start = graph.nodes.filter(node => node.workloadId === workloadId || node.id === workloadId).map(node => node.id);
    const impacted = new Set(start);
    let changed = true;
    while (changed) {
        changed = false;
        for (const edge of graph.edges) {
            // A caller depends on the latency of its callee; walk request edges backwards.
            if (edge.kind === 'request' && impacted.has(edge.to) && !impacted.has(edge.from)) {
                impacted.add(edge.from); changed = true;
            }
        }
    }
    const shared = graph.edges.filter(edge => edge.kind === 'contention' && (impacted.has(edge.from) || impacted.has(edge.to)));
    const nodeIds = new Set(shared.flatMap(edge => [edge.from, edge.to]));
    const contention = graph.edges.filter(edge => edge.kind === 'contention' && (nodeIds.has(edge.from) || nodeIds.has(edge.to)));
    return { workloadId, nodeIds: [...impacted], services: graph.nodes.filter(node => impacted.has(node.id)),
        requestEdges: graph.edges.filter(edge => edge.kind === 'request' && impacted.has(edge.from) && impacted.has(edge.to)),
        contention, slos: start.length ? graph.slos : [],
        certainty: graph.status === 'missing-telemetry' ? 'unknown' : 'observed-call-path; contention-unmeasured' };
}

function replayEvents({ measurements = [], candidateId = null, workloadId = 'checkout', latencyTargetMs = 250 } = {}) {
    const rows = measurements.filter(row => !candidateId || row.candidateId === candidateId);
    const ids = new Set();
    return rows.map(row => {
        const id = row.id || row.windowId;
        if (!id || ids.has(id)) throw Error('Replay needs distinct measured window IDs');
        ids.add(id);
        const timestamp = row.received?.utc || row.receivedAt || row.finished?.utc || null;
        if (timestamp && !Number.isFinite(Date.parse(timestamp))) throw Error('Invalid measurement timestamp');
        const observed = Number.isFinite(row.p99Ms) && Number.isInteger(row.errors);
        return { id: `window:${id}`, windowId: id, candidateId: row.candidateId, workloadId,
            timestamp, kind: 'measurement-receipt', observed,
            p99Ms: row.p99Ms ?? null, errors: row.errors ?? null,
            status: !observed ? 'missing-telemetry' : row.p99Ms <= latencyTargetMs && row.errors === 0 ? 'observed-pass' : 'observed-violation',
            source: { path: row.path || null, sha256: row.sha256 || null, recordSha256: row.recordSha256 || null },
            affectedNodeIds: ['route:checkout', 'service:frontend', 'service:api'],
            statement: 'A retained staging measurement receipt; replay does not execute a new staging test.' };
    }).sort((a, b) => (a.timestamp || '').localeCompare(b.timestamp || '') || a.id.localeCompare(b.id));
}

function replayCapacity({ scenario = 'competitor-first', checkpoint = '06-final', root = ROOT } = {}) {
    if (!['competitor-first', 'replacement-first', 'conditional'].includes(scenario)) throw Error('Unknown retained capacity replay');
    if (!['01-baseline', '02-competitor-initially-pending', '03-old-slot-released', '04-competitor-wins-slot', '04-replacement-wins-first-slot', '05-stall-start', '05-rollout-complete', '06-final'].includes(checkpoint)) throw Error('Unknown replay checkpoint');
    const filename = path.join(root, 'rollout-replay-evidence', `${scenario}.input.json`);
    const { replay } = require('../../tools/cloudproof-rollout-replay');
    const result = replay(JSON.parse(fs.readFileSync(filename, 'utf8')), { inputDirectory: path.dirname(filename), checkpoint });
    return { ...result, integrationScope: 'Separate retained controlled-interleaving CPU-capacity study; not the latency candidate experiment.' };
}

module.exports = { getDependencies, affectedDependencies, replayEvents, replayCapacity };
