'use strict';
const { digest } = require('./contracts');
const get = (value, dotted) => dotted.split('.').reduce((v, key) => v?.[key], value) ?? null;
const FIELDS = {
    nodes: ['metadata.uid','metadata.name','metadata.resourceVersion','metadata.deletionTimestamp','status.allocatable','spec.unschedulable','spec.taints'],
    deployments: ['metadata.uid','metadata.name','metadata.namespace','metadata.resourceVersion','metadata.generation','metadata.deletionTimestamp','spec.replicas','spec.selector','status.readyReplicas','status.availableReplicas','status.updatedReplicas','status.observedGeneration'],
    allPods: ['metadata.uid','metadata.name','metadata.namespace','metadata.resourceVersion','metadata.ownerReferences','metadata.deletionTimestamp','spec.nodeName','spec.overhead','spec.resources','status.phase'],
    replicaSets: ['metadata.uid','metadata.name','metadata.namespace','metadata.resourceVersion','metadata.deletionTimestamp','metadata.ownerReferences','spec.replicas','spec.selector','status.replicas','status.readyReplicas','status.availableReplicas','status.observedGeneration'],
    events: ['metadata.uid','metadata.name','metadata.namespace','metadata.resourceVersion','reason'],
    resourceQuotas: ['metadata.uid','metadata.name','metadata.namespace','metadata.resourceVersion','spec.hard','spec.scopes','spec.scopeSelector','status.hard','status.used'],
};
const value = (object, field) => {
    const v = get(object, field);
    if (['spec.taints','spec.scopes','metadata.ownerReferences'].includes(field)) return v || [];
    if (['spec.overhead','spec.resources','spec.scopeSelector'].includes(field)) return v || null;
    if (field === 'spec.unschedulable') return Boolean(v);
    return v;
};
function containers(object) {
    const spec = object.kind === 'Deployment' || object.spec?.template ? object.spec.template.spec : object.spec;
    return ['containers','initContainers'].flatMap(type => (spec?.[type] || []).map(c => ({ type, name: c.name, resources: c.resources || {}, restartPolicy: c.restartPolicy || null }))).sort((a,b) => a.name.localeCompare(b.name));
}
function constraints(object) {
    const s = object.spec?.template?.spec || {};
    return Object.fromEntries(['nodeSelector','tolerations','affinity','topologySpreadConstraints','schedulerName','nodeName','runtimeClassName','priorityClassName','schedulingGates','resourceClaims'].map(k => [k, s[k] ?? null]));
}
function compare(collected, independentlyRead) {
    const mismatches = [], drifts = [], checked = [], missing = [];
    for (const [type, fields] of Object.entries(FIELDS)) {
        const left = collected.objects?.[type]?.items, right = independentlyRead.objects?.[type]?.items;
        if (!left || !right) { missing.push({ type, collector: Boolean(left), independent: Boolean(right) }); continue; }
        const lookup = new Map(right.map(o => [o.metadata.uid, o]));
        for (const object of left) {
            const actual = lookup.get(object.metadata.uid);
            if (!actual) { drifts.push({ type, uid: object.metadata.uid, change: 'deleted-or-replaced-between-reads' }); continue; }
            const row = { type, uid: object.metadata.uid, namespace: object.metadata.namespace || null, name: object.metadata.name, fields: [] };
            const versionChanged = object.metadata.resourceVersion !== actual.metadata.resourceVersion;
            if (!object.metadata.uid || !actual.metadata.uid || !object.metadata.resourceVersion || !actual.metadata.resourceVersion) missing.push({ type, uid: object.metadata.uid || null, field: 'uid/resourceVersion', reason: 'Both observations require object identity and an opaque version.' });
            for (const field of fields) {
                row.fields.push(field);
                if (digest(value(object, field)) !== digest(value(actual, field))) (versionChanged ? drifts : mismatches).push({ type, uid: object.metadata.uid, field, collected: value(object, field), independent: value(actual, field), classification: versionChanged ? 'different-observation-version' : 'same-version-field-mismatch' });
            }
            for (const [field, a, b] of ['allPods','deployments'].includes(type) ? [['container requests and limits', containers(object), containers(actual)]] : []) {
                row.fields.push(field);
                if (digest(a) !== digest(b)) (versionChanged ? drifts : mismatches).push({ type, uid: object.metadata.uid, field, collected: a, independent: b });
            }
            if (type === 'deployments') {
                row.fields.push('placement constraints');
                if (digest(constraints(object)) !== digest(constraints(actual))) (versionChanged ? drifts : mismatches).push({ type, uid: object.metadata.uid, field: 'placement constraints', collected: constraints(object), independent: constraints(actual) });
            }
            if (['nodes','allPods'].includes(type)) {
                // Compare every label retained for selectors/placement, without requiring unrelated private labels.
                const keys = Object.keys(object.metadata.labels || {}).sort();
                row.fields.push('retained placement and selector labels');
                const labels = o => Object.fromEntries(keys.map(k => [k, o.metadata.labels?.[k] ?? null]));
                if (digest(labels(object)) !== digest(labels(actual))) (versionChanged ? drifts : mismatches).push({ type, uid: object.metadata.uid, field: 'retained placement and selector labels', collected: labels(object), independent: labels(actual) });
                const types = type === 'nodes' ? ['Ready'] : ['Ready','PodScheduled'];
                const conditions = o => (o.status?.conditions || []).filter(c => types.includes(c.type)).map(c => ({ type: c.type, status: c.status, reason: type === 'allPods' ? c.reason || null : null })).sort((a,b) => a.type.localeCompare(b.type));
                row.fields.push('readiness and scheduling conditions');
                if (digest(conditions(object)) !== digest(conditions(actual))) (versionChanged ? drifts : mismatches).push({ type, uid: object.metadata.uid, field: 'readiness and scheduling conditions', collected: conditions(object), independent: conditions(actual) });
            }
            if (type === 'deployments') {
                row.fields.push('server-observed rollout strategy');
                if (digest(object.observedStrategy ?? object.spec.strategy ?? null) !== digest(actual.spec.strategy ?? null)) (versionChanged ? drifts : mismatches).push({ type, uid: object.metadata.uid, field: 'server-observed rollout strategy' });
            }
            checked.push(row); lookup.delete(object.metadata.uid);
        }
        for (const added of lookup.values()) drifts.push({ type, uid: added.metadata.uid, change: 'added-between-reads' });
    }
    return { schema: 'cloudproof.kubernetes-comparison.v1', checked, checkedObjects: checked.length, mismatches, drifts, missing,
        noSameVersionFieldMismatches: mismatches.length === 0, allResourcesCompared: missing.length === 0,
        unresolvedObservationDrift: drifts.length > 0,
        collectorInterval: { from: Object.values(collected.receipts || {}).map(r => r.startedAt || r.requested).filter(Boolean).sort()[0] || null, to: collected.observedAt },
        independentInterval: independentlyRead.interval || null,
        statement: 'Separate reads are compared by UID and opaque resource version. Drift is recorded, not hidden or mistaken for an atomic snapshot. This comparison alone does not establish overall live conformance.' };
}
function compareSnapshots(before, after, savedDecision = null) {
    if (before.environmentId !== after.environmentId) throw Error('Snapshot comparison requires the same declared environment.');
    if (savedDecision && savedDecision.snapshotDigest !== before.digest) throw Error('Decision belongs to another baseline.');
    if (before.provenance?.mode !== after.provenance?.mode) throw Error('Snapshot source modes differ. Compare like sources.');
    const changes = [], gaps = [];
    const categories = {
        workloads: ['resources','readyReplicas','availableReplicas','replicas','scheduling','observedStrategy','missingResourceDeclarations'],
        pods: ['requestCpuM','requestMemoryBytes','phase','ready','restartCount','schedulingState','nodeName','workloadId'],
        nodes: ['ready','allocatableCpuM','allocatableMemoryBytes','taints','unschedulable'],
        replicaSets: ['deploymentUid','replicas','readyReplicas'],
        resourceQuotas: ['hard','used','scopes','scopeSelector'],
        schedulerEvents: ['reason','involvedUid']
    };
    const capabilities = { nodes:'nodeAllocatable', replicaSets:'replicaSetOwnership',
        resourceQuotas:'resourceQuotas', schedulerEvents:'schedulerEvents' };
    const visible = (s,type) => Array.isArray(s[type]) && s.capabilities?.[capabilities[type]] !== false &&
        !(type === 'nodes' && s.scope?.nodeAccess && s.scope.nodeAccess !== 'observed');
    const interval = Date.parse(after.observedAt) - Date.parse(before.observedAt);
    const chronology = before.digest === after.digest ? 'same snapshot' : !Number.isFinite(interval) ? 'unknown time' :
        interval === 0 ? 'same observation time' : interval > 0 ? 'later observation' : 'earlier observation';
    for (const [type,fields] of Object.entries(categories)) {
        if (!visible(before,type) || !visible(after,type)) {
            gaps.push({ type, reason:'Unavailable in one or both observations' });
            continue;
        }
        const namespaces = [before,after].map(s=>s.scope?.namespaces);
        const included = row => type === 'nodes' || namespaces.every(ns=>!Array.isArray(ns) || ns.includes(row.namespace));
        const rows = [before,after].map(s => s[type].filter(included));
        if (rows[0].length !== before[type].length || rows[1].length !== after[type].length)
            gaps.push({type,reason:'Only overlapping namespace observations are compared'});
        if (rows.some(list=>list.some(r=>!r.uid) || new Set(list.map(r=>r.uid)).size !== list.length)) {
            gaps.push({type,reason:'Missing or ambiguous UID'});
            continue;
        }
        const later = new Map(rows[1].map(row=>[row.uid,row]));
        const identity = r => ({type, uid:r.uid, name:r.name || null, namespace:r.namespace || null});
        for (const old of rows[0]) {
            const current = later.get(old.uid);
            if (!current) { changes.push({...identity(old), change:'baseline-only'}); continue; }
            later.delete(old.uid);
            if (old.namespace !== current.namespace || old.name !== current.name) {
                gaps.push({...identity(old), reason:'Name or namespace changed for the same UID'});
                continue;
            }
            for (const field of ['resourceVersion','deletionTimestamp',...fields]) {
                const a=old[field] ?? null, b=current[field] ?? null;
                if (digest(a) !== digest(b)) changes.push({...identity(old),field,before:a,after:b});
            }
        }
        for (const row of later.values()) changes.push({...identity(row), change:'selection-only'});
    }
    return { kind: 'cloudproof.snapshot-comparison', schemaVersion: 1, before: { digest: before.digest, observedAt: before.observedAt }, after: { digest: after.digest, observedAt: after.observedAt }, changes, gaps, chronology,
        environmentId:before.environmentId, sourceMode:before.provenance?.mode || 'unknown',
        savedDecision: savedDecision ? { id: savedDecision.id, snapshotDigest: savedDecision.snapshotDigest, overall: savedDecision.overall, retainedOnly: true } : null,
        status: 'Inconclusive', statement: 'Observation differences alone cannot prove creation or deletion. Any saved recommendation stays bound to its original snapshot and requires independent reevaluation.', productionApproval: false, automaticSync: false };
}
module.exports = { compare, compareSnapshots, FIELDS };
