#!/usr/bin/env node
'use strict';

// Offline only. Never shell out, authenticate or save raw exports.
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { parseJson } = require('../apps/platform/render-review');
const { project } = require('../packages/cloudproof-decision/collector');
const { normalizeInventory } = require('../packages/cloudproof-decision/inventory');
const { importMetrics, usableHistory } = require('../packages/cloudproof-decision/evidence-imports');
const { assertNoSecrets, hashBytes } = require('../packages/cloudproof-decision/provenance');

const MAX = 12 * 1024 * 1024;
const lists = [
    ['deployments', 'deployments', 'Deployment', 'apps/v1'],
    ['replicasets', 'replicaSets', 'ReplicaSet', 'apps/v1'],
    ['pods', 'allPods', 'Pod', 'v1'],
    ['nodes', 'nodes', 'Node', 'v1', true],
    ['quotas', 'resourceQuotas', 'ResourceQuota', 'v1', true],
];
function check(ok, message) {
    if (!ok) throw Object.assign(Error(message), { code: 'company-input' });
}
const text = value => typeof value === 'string' && value.trim() === value && value.length > 0;
function load(folder, key, optional = false) {
    const file = path.join(folder, key + '.json');
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat && optional) return null;
    check(stat?.isFile() && stat.size > 0 && stat.size <= MAX, 'Expected a regular ' + key + '.json file up to 12 MiB.');
    const bytes = fs.readFileSync(file);
    let data;
    try {
        data = parseJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes), true);
        assertNoSecrets(data);
    } catch {
        check(false, 'Check ' + key + '.json for invalid UTF-8, duplicate keys, unsafe content, size or credentials.');
    }
    return { data, sha256: hashBytes(bytes) };
}
function timestamp(value) {
    check(text(value) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value) &&
        Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,19) === value.slice(0,19),
        'Use a real UTC receipt timestamp ending in Z, with at most millisecond precision.');
    return Date.parse(value);
}

function prepare(folder, now = Date.now()) {
    const { data: scope } = load(folder, 'scope');
    const { environmentId, namespace, workloadUid, containerName, query, receipts } = scope || {};
    check([environmentId,namespace,workloadUid,containerName,query].every(text) &&
        /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(environmentId) && receipts && typeof receipts === 'object',
        'Declare environmentId, namespace, workloadUid, containerName, query and receipts in scope.json.');
    check(Object.keys(scope).every(k=>['environmentId','namespace','workloadUid','containerName','query','receipts'].includes(k)),
        'Unsupported scope field. This adapter covers one namespace and cannot assert global reservations.');
    const inventory = {kind:'cloudproof.kubernetes-inventory',schemaVersion:1,sourceMode:'import',
        scope:{namespaces:[namespace],nodeAccess:'not-requested',globalPodAccounting:false,
            assertion:'Operator-supplied namespace capture. Reservations outside this namespace are unknown.'},
        objects:{nodes:{items:[]}},receipts:{}};
    const seen = new Set(), identities = new Set();
    let observed = -Infinity;
    for (const [file,key,kind,version,optional] of lists) {
        const raw = load(folder,file,optional);
        if (!raw) continue;
        const { data,sha256 } = raw;
        const receipt = receipts[file];
        check(receipt, 'Missing scope.json receipt for ' + file + '.');
        const requested = timestamp(receipt.requested), received = timestamp(receipt.received);
        check(requested <= received && received <= now, 'Reversed or future collection interval for ' + file + '.');
        observed = Math.max(observed,received);
        inventory.receipts[key] = {requested:receipt.requested,received:receipt.received,sha256};
        if (key === 'nodes') inventory.scope.nodeAccess = 'observed';
        const typed = data?.kind === kind+'List' && data.apiVersion === version;
        check((typed || (data?.kind === 'List' && data.apiVersion === 'v1')) &&
            Array.isArray(data.items) && !data.metadata?.continue && !data.metadata?.remainingItemCount,
            'Expected one complete Kubernetes ' + kind + ' list in ' + file + '.json.');
        const items = data.items.map(row=>{
            const m = row?.metadata;
            check((row?.kind === kind || (typed && row?.kind === undefined)) &&
                (row?.apiVersion === version || (typed && row?.apiVersion === undefined)) &&
                text(m?.name) && text(m.uid) && text(m.resourceVersion) &&
                (key === 'nodes' ? !m.namespace : m.namespace === namespace),
                'Check type, namespace, name, UID and resourceVersion in ' + file + '.json.');
            check(!seen.has(m.uid) && !identities.has(kind+'/'+m.name), 'Duplicate object identity in ' + file + '.json.');
            identities.add(kind+'/'+m.name);
            seen.add(m.uid);
            return project(key,row);
        });
        inventory.objects[key] = {items};
    }
    check(Object.keys(receipts).length === Object.keys(inventory.receipts).length,
        'Each inventory list must have exactly one matching receipt. Remove receipts for absent lists.');
    inventory.observedAt = new Date(observed).toISOString();
    const {data:matrix} = load(folder,'cpu');
    check(matrix?.status === 'success' && matrix.data?.resultType === 'matrix' &&
        Array.isArray(matrix.data.result) && !matrix.warnings?.length,
        'cpu.json must be a successful Prometheus range matrix without warnings.');
    const podByUid = new Map(inventory.objects.allPods.items.map(pod=>[pod.metadata.uid,pod]));
    const clusters = new Set();
    const result = matrix.data.result.map(row=>{
        const {namespace,deployment,pod,uid,container,environment} = row?.metric || {};
        check([namespace,deployment,pod,uid,container].every(text) &&
            (environment === undefined || environment === environmentId),
            'CPU series must identify namespace, deployment, pod, uid and container in the declared environment.');
        if (row.metric.cluster !== undefined) {
            check(text(row.metric.cluster), 'Use an unambiguous cluster label on CPU series.');
            clusters.add(row.metric.cluster);
            check(clusters.size === 1, 'CPU series span multiple clusters.');
        }
        check(podByUid.get(uid)?.spec.containers.filter(c=>c.name === container).length === 1,
            'The CPU series must identify one regular container in its captured Pod.');
        check(Array.isArray(row.values) && row.values.every(pair=>Array.isArray(pair) &&
            Number.isFinite(pair[0]) && pair[0]*1000 <= now), 'CPU samples require non-future numeric Unix timestamps in seconds.');
        return {metric:{namespace,deployment,pod,uid,container},values:row.values};
    });
    const telemetry = {kind:'cloudproof.telemetry-package',schemaVersion:1,sourceMode:'import',
        environmentId,workloadUid,containerName,metrics:[{metric:'cpu-usage-cores',unit:'cores',query,
            data:{status:'success',data:{resultType:'matrix',result}}}]};
    const value = {environmentId,inventory,telemetry};
    assertNoSecrets(value);
    const snapshot = normalizeInventory(inventory,{environmentId,now});
    const workload = snapshot.workloads.find(w=>w.uid === workloadUid);
    check(workload,'Selected Deployment UID is absent from deployments.json.');
    const {history} = importMetrics(telemetry,{snapshot,workload,now});
    const usable = usableHistory(history,now);
    return {value,summary:{source:'import',globalPodAccounting:false,nodeAccess:inventory.scope.nodeAccess,
        observedAt:inventory.observedAt,series:result.length,samples:history.coverage.sampleCount,
        historyUsable:usable.usable,historyGap:usable.reason || null}};
}

function run(args) {
    const {values:{input,output}} = parseArgs({args,options:{input:{type:'string'},output:{type:'string'}}});
    check(text(input) && text(output) && output.endsWith('.json'),
        'Usage: node tools/cloudproof-company-import.js --input ./capture --output ./team.json');
    const {value,summary} = prepare(input);
    const bytes = Buffer.from(JSON.stringify(value)+'\n');
    check(bytes.length <= MAX, 'Projected file exceeds the 12 MiB import limit. Narrow the capture.');
    fs.writeFileSync(output,bytes,{flag:'wx',mode:0o600});
    return {...summary,bytes:bytes.length,sha256:hashBytes(bytes)};
}
if (require.main === module) {
    try { console.log(JSON.stringify(run(process.argv.slice(2)),null,2)); }
    catch (error) {
        // Never echo supplied values, parser snippets, filesystem paths or server errors.
        const hint = error.code === 'EEXIST' ? 'Output already exists. Choose a new filename.' :
            error.code === 'company-input' ? error.message :
            error.code === 'invalid-evidence-import' || error.code === 'invalid-telemetry' ?
                'Verify complete aligned CPU series, running pod ownership and the Deployment/container mapping.' :
                'Check input files, object schemas and output permissions. See docs/cloudproof-company-import.md.';
        console.error(hint);
        process.exitCode = 1;
    }
}
module.exports = {prepare,run};
