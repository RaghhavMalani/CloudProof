#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createDecisionService } = require('../packages/cloudproof-decision/service');
async function main(argv = process.argv.slice(2)) {
    const command = argv[0] || 'demo';
    const args = Object.fromEntries(argv.slice(1).reduce((out, value, i, all) => value.startsWith('--') ? [...out, [value.slice(2), all[i + 1]]] : out, []));
    const service = createDecisionService({ persist: false, root: path.resolve(__dirname, '..') });
    const input = { candidateId: args.candidate || 'limit-500m', mode: args.mode || 'historical', policy: args.policy || 'cheapest-first' };
    let result;
    if (command === 'demo') {
        const decision = service.evaluate(input);
        result = { decision, advisory: service.exportDecision({ decisionId: decision.id }), outcome: service.outcome({ decisionId: decision.id }) };
    } else if (command === 'candidates') result = service.generate({});
    else if (command === 'plan') result = service.plan(input);
    else if (command === 'verify') {
        if (!args.file) throw Error('verify requires --file exported-decision.json');
        const bundle = JSON.parse(fs.readFileSync(path.resolve(args.file), 'utf8'));
        result = service.checkDecision({ bundle: bundle.advisory || bundle });
        if (!result.ok) process.exitCode = 1;
    } else if (command === 'import') {
        if (!args.file) throw Error('import requires --file snapshot.json');
        const snapshot = service.importSnapshot({ snapshot: JSON.parse(fs.readFileSync(path.resolve(args.file), 'utf8')), environmentId: args.environment });
        result = { snapshot, candidates: service.generate({ snapshotDigest: snapshot.digest, workloadId: args.workload || snapshot.workloads[0]?.id }) };
    } else throw Error('Commands: demo, candidates, plan, verify --file, import --file [--workload]');
    const text = JSON.stringify(result, null, 2) + '\n';
    if (args.out) fs.writeFileSync(path.resolve(args.out), text, { flag: 'wx' });
    else process.stdout.write(text);
    return result;
}
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
module.exports = { main };
