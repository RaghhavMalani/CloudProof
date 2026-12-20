#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createDecisionService } = require('../packages/cloudproof-decision/service');
async function main(argv = process.argv.slice(2)) {
    const command = argv[0];
    const value = name => { const i = argv.indexOf('--' + name); return i < 0 ? undefined : argv[i + 1]; };
    const read = name => JSON.parse(fs.readFileSync(value(name), 'utf8'));
    let result;
    if (command === 'collect') { const inventory = await require('../packages/cloudproof-decision/collector').collect({ enabled: true,
        context: value('context'), namespaces: (value('namespaces') || '').split(',').filter(Boolean),
        nodeMode: value('node-mode'), credentialScope: argv.includes('--dedicated-read-only') ? 'dedicated-read-only' : null, kubeconfig: process.env.CLOUDPROOF_KUBECONFIG,
        expectedClusterFingerprint: value('cluster-fingerprint') });
        result = { schema: 'cloudproof.collection-package.v1', environmentId: inventory.identity.environmentId, inventory, snapshot: require('../packages/cloudproof-decision/inventory').normalizeInventory(inventory, { mode: 'connected', environmentId: inventory.identity.environmentId }) };
    }
    else if (command === 'fixture') result = require('./fixtures/cloudproof-infrastructure').fixture(value('at') || new Date().toISOString());
    else if (command === 'analyze') {
        const service = createDecisionService({ persist: false });
        const input = read('inventory');
        const snapshot = service.importSnapshot({ snapshot: input.inventory || input, environmentId: value('environment') || input.environmentId });
        const context = { snapshotDigest: snapshot.digest, workloadId: snapshot.workloads.find(w => w.name === value('workload'))?.id || snapshot.workloads[0]?.id,
            allowedEdits: ['cpu-request', 'cpu-limit'] };
        if (value('telemetry')) service.importMetrics({ ...context, data: read('telemetry').telemetry || read('telemetry') });
        else if (input.telemetry && !argv.includes('--without-telemetry')) service.importMetrics({ ...context, data: input.telemetry });
        const workspace = service.workspace(context);
        result = { disclaimer: input.disclaimer || 'Imported operator inputs; no live collection or experiment is implied.', workspace,
            decisions: workspace.candidates.map(candidate => service.evaluate({ ...context, candidateId: candidate.id, mode: 'current' })) };
    } else throw Error('Commands: fixture [--at ISO] --out file; analyze --inventory file [--telemetry file] [--environment id] [--workload name] [--without-telemetry]; collect --context name --namespaces a,b --dedicated-read-only [--cluster-fingerprint hash] --out file. Never applies RBAC or changes infrastructure.');
    const text = JSON.stringify(result, null, 2) + '\n';
    if (value('out')) { fs.mkdirSync(path.dirname(path.resolve(value('out'))), { recursive: true }); fs.writeFileSync(value('out'), text, { flag: 'wx' }); } else process.stdout.write(text);
    return result;
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { main };
