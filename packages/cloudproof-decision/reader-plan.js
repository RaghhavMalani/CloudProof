'use strict';

// Shared by the collector and the offline browser. No context, credentials,
// authorization probes or transport belong in this module.
(function expose() {
    const resources = [
        ['nodes', 'nodes', 'Node allocatable, labels and taints', 'cluster', false],
        ['deployments', 'deployments.apps', 'Deployment configuration and replicas', 'namespace', true],
        ['allPods', 'pods', 'Pod readiness and scheduling conditions', 'namespace', true],
        ['replicaSets', 'replicasets.apps', 'ReplicaSet ownership and replicas', 'namespace', true],
        ['events', 'events', 'Recorded scheduler events', 'namespace', false],
        ['resourceQuotas', 'resourcequotas', 'Quota limits and usage', 'namespace', true]
    ].map(([key, resource, fact, scope, required]) => Object.freeze({
        key, resource, fact, scope, required, verb: 'list', recheck: key !== 'events'
    }));
    const questions = [
        ['readiness', 'Which Pods are ready?', ['pods']],
        ['deployment', 'What resources does a Deployment request?', ['deployments.apps']],
        ['ownership', 'Which Deployment owns a Pod?', ['pods', 'replicasets.apps', 'deployments.apps']],
        ['quota', 'What are the namespace quota limits and usage?', ['resourcequotas']],
        ['scheduling', 'Which scheduling events match a Pod?', ['pods', 'events']],
        ['nodes', 'What allocatable resources do Nodes report?', ['nodes']],
        ['placement', 'Can the cluster fit another replica?', [],
            'The scoped reader lacks reservations outside the selected namespaces. Node allocatable alone cannot prove free capacity. Do not broaden the reader.'],
        ['demand', 'What CPU demand did this workload have?', [],
            'Import recent CPU history mapped to the workload. Inventory lists contain configuration, not measured demand.'],
        ['latency', 'Will this change meet the latency target?', [],
            'Use matched, repeated staging measurements. Inventory permissions cannot establish latency.']
    ].map(([id, label, needs, limitation]) => Object.freeze({ id, label, needs: Object.freeze(needs), limitation }));
    // Preserve the collector's Pods-first authorization order, independently of read order.
    const required = resources.filter(row => row.required).sort((a,b) =>
        Number(b.resource === 'pods') - Number(a.resource === 'pods'));
    function definitions(withNodes) {
        return resources.filter(row => withNodes || row.scope === 'namespace');
    }

    function preview(input) {
        const allowed = ['question', 'namespaceCount', 'denied', 'allPodsAllowed'];
        if (!input || typeof input !== 'object' || Array.isArray(input) ||
            Object.keys(input).some(k => !allowed.includes(k))) throw Error('Use only anonymous reader scenario fields.');
        const { question, namespaceCount = 1, denied = [], allPodsAllowed = false } = input;
        const target = questions.find(q => q.id === question);
        if (!target || !Number.isInteger(namespaceCount) || namespaceCount < 1 || namespaceCount > 10 ||
            typeof allPodsAllowed !== 'boolean') throw Error('Choose a question and one to ten namespaces.');
        const withNodes = target.needs.includes('nodes');
        const selected = target.limitation ? [] : definitions(withNodes);
        if (!Array.isArray(denied) || new Set(denied).size !== denied.length ||
            denied.some(name => !selected.some(r => r.resource === name))) throw Error('Denials must belong to the proposed scope.');
        const rows = selected.map(row => ({ ...row, neededForQuestion: target.needs.includes(row.resource),
            denied: denied.includes(row.resource) }));
        const missing = rows.filter(r => r.denied && r.required).map(r => r.resource);
        const blocked = !target.limitation && (missing.length > 0 || allPodsAllowed);
        const unavailable = rows.filter(r => r.denied && r.neededForQuestion);
        const status = target.limitation ? 'outside-inventory' : blocked ? 'blocked' :
            unavailable.length ? 'partial' : 'covered';
        const reasons = [];
        if (target.limitation) reasons.push(target.limitation);
        if (missing.length) reasons.push('Required list denied in a selected namespace for ' + missing.join(', ') + '. Collection stops before inventory reads.');
        if (!target.limitation && allPodsAllowed) reasons.push('The collector rejects cluster-wide Pod list access. Use a dedicated scoped reader.');
        if (!blocked && denied.includes('nodes')) reasons.push('Node list denied. Namespace facts survive. Node capacity and the Node UID fingerprint are unknown.');
        if (!blocked && denied.includes('events')) reasons.push('One denied namespace drops the combined Event list. Pod scheduling conditions remain visible.');
        if (!reasons.length) reasons.push('The proposed lists cover the question if matching objects and fields are present. Access has not been checked.');
        // A denied optional Event list is attempted. A denied Node list is
        // skipped after authorization review. Required denials stop all lists.
        const readable = blocked ? [] : rows.filter(row => !row.denied);
        const listAttempts = blocked ? 0 : rows.reduce((total, row) => total +
            (row.scope === 'cluster' ? Number(!row.denied) : namespaceCount) * (row.recheck ? 2 : 1), 0);
        return {
            kind: 'cloudproof.reader-preview', schemaVersion: 1, question, label: target.label, namespaceCount,
            mode: target.limitation ? null : withNodes ? 'namespace-and-nodes' : 'namespace-only',
            status, reasons, permissions: rows, allPodsAllowed: target.limitation ? null : allPodsAllowed,
            minimumForQuestion: target.limitation ? null : rows.filter(row => row.required || row.neededForQuestion).map(row => row.resource),
            retained: readable.map(row => row.fact), listAttempts,
            assumptions: 'Simulation only. Denials affect one selected namespace or the cluster Node list. Assumes the standard two passes, successful self-review, no pinned fingerprint and otherwise valid responses. Counts exclude authorization and discovery.',
            globalPlacement: false, accessChecked: false, advisoryOnly: true, productionApproval: false, automaticSync: false
        };
    }
    const api = Object.freeze({ resources: Object.freeze(resources), required: Object.freeze(required),
        questions: Object.freeze(questions), definitions, preview });
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else window.cloudProofReader = api;
})();
