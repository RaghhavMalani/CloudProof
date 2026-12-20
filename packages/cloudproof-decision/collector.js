'use strict';

// One-shot, namespace-scoped collection. Never applies RBAC or changes a context.
const { execFile } = require('node:child_process');
const { digest, assertNoSecrets } = require('./contracts');
const fail = (message, code = 'collector-rejected') => { throw Object.assign(Error(message), { code }); };
const NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const READ = new Set(['get', 'list', 'watch']);
const reader = require('./reader-plan');
const RESOURCES = new Set(reader.resources.map(row => row.resource));
const REVIEWS = new Set(['selfsubjectaccessreviews.authorization.k8s.io', 'selfsubjectrulesreviews.authorization.k8s.io', 'selfsubjectreviews.authentication.k8s.io']);
function defaultRun(command, args, options) {
    return new Promise((resolve, reject) => execFile(command, args, options, (error, stdout, stderr) => error && !(error.code === 1 && /^no(?:\s+-[^\r\n]*)?\s*$/.test(stdout.trim())) ? reject(error) : resolve({ stdout, stderr })));
}
function accessAnswer(text) {
    const match = /^(yes|no)(?:\s+-[^\r\n]*)?\s*$/.exec(String(text).trim());
    if (!match) fail('Unsupported authorization-check output.');
    return match[1];
}
function permissionRules(text) {
    if (typeof text !== 'string' || !text.trim() || text.length > 256000 || /incomplete|warning:/i.test(text)) fail('Permission rules are absent or incomplete.');
    const rules = text.trim().split(/\r?\n/).map(line => {
        const columns = line.trim().split(/\s{2,}/);
        if (columns.length === 3 && columns[0].startsWith('[')) columns.unshift('[]');
        if (columns.length !== 4 || !/^\[.*\]$/.test(columns[3])) fail('Unsupported permission-review output; no collection was attempted.');
        const [resource, urls, names, verbsText] = columns;
        const verbs = verbsText.slice(1, -1).split(/[ ,]+/).filter(Boolean);
        if (!verbs.length || names !== '[]') fail('Resource-name restricted or empty permission rules require review.');
        if (resource === '' || resource === '[]') {
            if (!verbs.every(v => ['get', 'head', 'options'].includes(v)) || urls === '[]') fail('Unexpected non-resource permission.');
        } else if (REVIEWS.has(resource)) {
            if (!verbs.every(v => v === 'create')) fail('Unexpected self-review permission.');
        } else if (!RESOURCES.has(resource) || !verbs.every(v => READ.has(v))) {
            fail('Credentials include unrelated resources, privileged subresources or mutation permissions.');
        }
        return { resource, verbs };
    });
    return rules;
}
function metadata(value = {}) {
    return Object.fromEntries(['name', 'namespace', 'uid', 'resourceVersion', 'generation', 'deletionTimestamp', 'deletionGracePeriodSeconds'].filter(k => value[k] !== undefined).map(k => [k, value[k]]));
}
function project(type, object) {
    const inventory = require('./inventory');
    const meta = metadata(object.metadata);
    if (type === 'deployments') {
        const projected = inventory.projectManifest(object);
        const original = object.spec.template.spec;
        for (const key of ['nodeName', 'schedulerName', 'runtimeClassName', 'priorityClassName', 'schedulingGates', 'resourceClaims', 'overhead', 'resources']) {
            if (original[key] !== undefined) projected.spec.template.spec[key] = original[key];
        }
        if (original.volumes) projected.spec.template.spec.volumes = original.volumes.map(v => ({ name: v.name,
            ...(v.persistentVolumeClaim ? { persistentVolumeClaim: {} } : {}), ...(v.csi ? { csi: {} } : {}), ...(v.hostPath ? { hostPath: {} } : {}) }));
        return { ...projected, metadata: { ...meta, labels: object.metadata?.labels || {} }, observedStrategy: object.spec.strategy || null, status: Object.fromEntries(['readyReplicas', 'availableReplicas', 'updatedReplicas', 'replicas', 'observedGeneration'].filter(k => object.status?.[k] !== undefined).map(k => [k, object.status[k]])) };
    }
    if (type === 'nodes') return { metadata: { ...meta, labels: object.metadata?.labels || {} }, spec: { unschedulable: Boolean(object.spec?.unschedulable), taints: object.spec?.taints || [] },
        status: { allocatable: object.status?.allocatable, conditions: (object.status?.conditions || []).filter(c => c.type === 'Ready').map(c => ({ type: c.type, status: c.status, ...(c.reason ? { reason: c.reason } : {}) })) } };
    if (type === 'allPods') return { metadata: { ...meta, labels: object.metadata?.labels || {}, ownerReferences: object.metadata?.ownerReferences || [] },
        spec: { nodeName: object.spec?.nodeName || null, containers: (object.spec?.containers || []).map(c => ({ name: c.name, resources: c.resources || {} })),
            ...(object.spec?.initContainers ? { initContainers: object.spec.initContainers.map(c => ({ name: c.name, resources: c.resources || {}, ...(c.restartPolicy ? { restartPolicy: c.restartPolicy } : {}) })) } : {}),
            ...(object.spec?.overhead ? { overhead: object.spec.overhead } : {}), ...(object.spec?.resources ? { resources: object.spec.resources } : {}) },
        status: { phase: object.status?.phase || 'Unknown', conditions: (object.status?.conditions || []).filter(c => ['Ready', 'PodScheduled'].includes(c.type)).map(c => ({ type: c.type, status: c.status, ...(c.reason ? { reason: c.reason } : {}) })),
            containerStatuses: (object.status?.containerStatuses || []).map(c => ({ name: c.name, ready: c.ready === true, restartCount: c.restartCount || 0 })) } };
    if (type === 'replicaSets') return { metadata: { ...meta, ownerReferences: object.metadata?.ownerReferences || [] }, spec: { replicas: object.spec?.replicas ?? null, selector: object.spec?.selector || {} }, status: { replicas: object.status?.replicas ?? null, readyReplicas: object.status?.readyReplicas ?? null, availableReplicas: object.status?.availableReplicas ?? null, observedGeneration: object.status?.observedGeneration ?? null } };
    if (type === 'resourceQuotas') return { metadata: meta, spec: { hard: object.spec?.hard || {}, scopes: object.spec?.scopes || [], scopeSelector: object.spec?.scopeSelector || null },
        status: { hard: object.status?.hard || {}, used: object.status?.used || {} } };
    return { metadata: meta, reason: object.reason || null, reportingComponent: object.reportingComponent || object.source?.component || null,
        involvedObject: { uid: object.involvedObject?.uid || object.regarding?.uid || null }, lastTimestamp: object.lastTimestamp || object.eventTime || object.metadata?.creationTimestamp || null };
}
async function collect(options = {}) {
    if (!options.enabled) fail('Connected read-only collection is disabled.', 'provider-disabled');
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._/@:-]{0,199}$/.test(options.context || '')) fail('An explicit Kubernetes context is required.');
    if (!Array.isArray(options.namespaces) || !options.namespaces.length || options.namespaces.length > 10 || options.namespaces.some(n => !NAME.test(n)) || new Set(options.namespaces).size !== options.namespaces.length) fail('Select one to ten explicit namespaces.');
    if (options.credentialScope !== 'dedicated-read-only') fail('Dedicated read-only credential attestation is required.');
    const nodeMode = options.nodeMode || 'namespace-and-nodes';
    if (!['namespace-only', 'namespace-and-nodes'].includes(nodeMode)) fail('Unsupported node observation mode.');
    const run = options.run || defaultRun, deadline = Date.now() + 40000;
    const common = ['--context', options.context, '--request-timeout=8s', ...(options.kubeconfig ? ['--kubeconfig', options.kubeconfig] : [])];
    async function call(args, limit = 24 * 1024 * 1024) {
        try {
            const remaining = deadline - Date.now();
            if (remaining <= 0) fail('Collection deadline expired.');
            const result = await run(options.kubectl || 'kubectl', [...common, ...args], { timeout: Math.min(10000, remaining), maxBuffer: limit, windowsHide: true, encoding: 'utf8' });
            if (result?.stderr && /incomplete|warning:/i.test(result.stderr)) fail('The permission review or API response requires review.');
            const stdout = typeof result === 'string' ? result : result.stdout;
            return args.includes('auth') && args.includes('can-i') && !args.includes('--list') ? accessAnswer(stdout) : stdout;
        } catch { fail('Read-only request failed; review context, connectivity and scoped permissions.', 'provider-disconnected'); }
    }
    const checks = [], missingPermissions = [];
    for (const namespace of options.namespaces) {
        const rules = permissionRules(await call(['auth', 'can-i', '--list', '--no-headers', '--namespace', namespace], 256000));
        checks.push({ namespace, rulesDigest: digest(rules), acceptedReadOnlyRules: true });
        for (const { resource } of reader.required) {
            if ((await call(['auth', 'can-i', 'list', resource, '--namespace', namespace])).trim() !== 'yes') fail('Required namespace list permission is missing.');
        }
    }
    const nodesAuthorized = nodeMode !== 'namespace-only' && (await call(['auth', 'can-i', 'list', 'nodes', '--all-namespaces'])).trim() === 'yes';
    if (nodeMode !== 'namespace-only' && !nodesAuthorized) missingPermissions.push({ resource: 'nodes', namespace: null, state: 'forbidden', effect: 'Namespace inventory only; node capacity is unknown.' });
    if ((await call(['auth', 'can-i', 'list', 'pods', '--all-namespaces'])).trim() !== 'no') fail('Use namespace-scoped dedicated credentials; cluster-wide pod access is not accepted.');
    const definitions = reader.definitions(nodesAuthorized);
    const objects = { nodes: { items: [] } }, receipts = {}, observations = new Map(), changes = [], missingVersions = [];
    async function read(key, resource, namespace, pass) {
        const startedAt = new Date().toISOString();
        // Disable kubectl's implicit pager so partial lists cannot be hidden by client aggregation.
        const response = JSON.parse(await call(['get', resource, ...(namespace ? ['--namespace', namespace] : []), '--chunk-size=0', '-o', 'json']));
        if (!Array.isArray(response.items) || response.metadata?.continue) fail('Paginated or invalid collection is incomplete; no partial inventory is admitted.');
        if (namespace && response.items.some(o => o.metadata?.namespace !== namespace)) fail('Returned objects cross the selected namespace boundary.');
        if (response.items.some(o => typeof o.metadata?.uid !== 'string' || !o.metadata.uid || typeof o.metadata?.name !== 'string' || !o.metadata.name)) fail('API object identity is missing.');
        const projected = response.items.map(o => project(key, o));
        const versionsComplete = typeof response.metadata?.resourceVersion === 'string' && Boolean(response.metadata.resourceVersion) && projected.every(o => typeof o.metadata.resourceVersion === 'string' && Boolean(o.metadata.resourceVersion));
        if (!versionsComplete) missingVersions.push({ resource: key, namespace, pass });
        const observation = { startedAt, receivedAt: new Date().toISOString(), listResourceVersion: response.metadata?.resourceVersion || null,
            objectVersions: projected.map(o => ({ uid: o.metadata.uid, name: o.metadata.name, namespace: o.metadata.namespace || null, resourceVersion: o.metadata.resourceVersion || null })).sort((a,b) => a.uid.localeCompare(b.uid)),
            contentDigest: digest(projected), versionsComplete };
        const id = key + ':' + (namespace || 'cluster'), prior = observations.get(id);
        if (prior && (prior.last.contentDigest !== observation.contentDigest || digest(prior.last.objectVersions) !== digest(observation.objectVersions))) changes.push({ resource: key, namespace,
            before: prior.last.objectVersions, after: observation.objectVersions, reason: 'Objects changed between bounded reads; this is not an atomic snapshot.' });
        observations.set(id, { resource: key, namespace, first: prior?.first || observation, last: observation });
        return projected;
    }
    const passes = options.verifyConsistency === false ? 1 : 2;
    for (let pass = 0; pass < passes; pass++) for (const { key, resource, recheck } of definitions) {
        if (pass && !recheck) continue; // Event streams naturally advance; retain their own interval.
        const items = []; let optionalFailure = false;
        for (const namespace of key === 'nodes' ? [null] : options.namespaces) {
            try { items.push(...await read(key, resource, namespace, pass)); }
            catch (error) {
                if (key !== 'events' || error.code !== 'provider-disconnected') throw error;
                optionalFailure = true;
                missingPermissions.push({ resource: 'events', namespace, state: 'unavailable' });
            }
        }
        if (optionalFailure) continue;
        objects[key] = { items };
    }
    const selectorKeys = new Set(objects.deployments.items.flatMap(d => Object.keys(d.spec.selector?.matchLabels || {})));
    const nodeKeys = new Set(['kubernetes.io/hostname','kubernetes.io/os','kubernetes.io/arch','topology.kubernetes.io/zone', ...objects.deployments.items.flatMap(d => Object.keys(d.spec.template.spec.nodeSelector || {}))]);
    for (const node of objects.nodes.items) node.metadata.labels = Object.fromEntries(Object.entries(node.metadata.labels).filter(([k]) => nodeKeys.has(k)));
    for (const pod of objects.allPods.items) pod.metadata.labels = Object.fromEntries(Object.entries(pod.metadata.labels).filter(([k]) => selectorKeys.has(k)));
    for (const key of Object.keys(objects)) {
        const rows = [...observations.values()].filter(o => o.resource === key);
        if (!rows.length) continue;
        receipts[key] = { startedAt: rows.map(o => o.first.startedAt).sort()[0], receivedAt: rows.map(o => o.last.receivedAt).sort().at(-1),
            sha256: digest(objects[key]), resourceVersions: Object.fromEntries(rows.map(o => [o.namespace || 'cluster', o.last.listResourceVersion])) };
    }
    const clusterFingerprint = nodesAuthorized ? digest(objects.nodes.items.map(n => n.metadata.uid).sort()) : null;
    if (options.expectedClusterFingerprint && options.expectedClusterFingerprint !== clusterFingerprint) fail('Observed cluster identity differs from the selected fingerprint or Node access is absent.');
    const raw = { kind: 'cloudproof.kubernetes-inventory', schemaVersion: 1, observedAt: new Date().toISOString(), objects, receipts,
        identity: { environmentId: options.environmentId || 'connected:' + digest(options.context).slice(0, 24), clusterFingerprint, contextDigest: digest(options.context),
            clusterIdentityScope: nodesAuthorized ? 'context digest plus observed node UID set; node-set changes are separately reported' : 'declared context only; cluster identity is not independently established without Node access' },
        scope: { namespaces: options.namespaces, globalPodAccounting: false, nodeAccess: nodesAuthorized ? 'observed' : nodeMode === 'namespace-only' ? 'not-requested' : 'forbidden' },
        consistency: { atomic: false, passes, stableBetweenReads: passes === 2 && changes.length === 0 && missingVersions.length === 0,
            changes, missingVersions, observations: [...observations.values()], statement: 'Each List has its own resource version and read interval. A bounded recheck detects observed drift; even unchanged versions do not establish atomicity across resource types.' },
        permissionReview: { checks, dedicatedCredentialAttested: true, limitation: 'Rules were checked for selected namespaces. Other namespace RoleBindings cannot be enumerated with these credentials.' }, missingPermissions };
    assertNoSecrets(raw);
    return raw;
}
async function collectPackage(options) {
    const raw = await collect(options);
    const snapshot = require('./inventory').normalizeInventory(raw, { mode: 'connected', environmentId: raw.identity.environmentId, now: options.now ?? Date.now(),
        missingPermissions: raw.missingPermissions, sourceRefs: [{ kind: 'namespace-scoped-kubernetes-collection', digest: digest(raw), observedAt: raw.observedAt, clusterFingerprint: raw.identity.clusterFingerprint }] });
    return { raw, snapshot };
}
async function collectSnapshot(options) { return (await collectPackage(options)).snapshot; }
module.exports = { collect, collectPackage, collectSnapshot, permissionRules, accessAnswer, project };
