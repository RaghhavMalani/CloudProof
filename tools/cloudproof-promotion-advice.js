#!/usr/bin/env node
'use strict';

// Read only the explicitly supplied current snapshot and plans. No cluster
// access, final traces, or outcomes are consulted by this advisory process.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { adviseCpuPromotion, equal, requireFact } = require('../packages/cloudproof-ops/cpu-rollout-replay');

function analyzeFile(filename) {
    const input = JSON.parse(fs.readFileSync(filename, 'utf8'));
    for (const [key, receipt] of Object.entries(input.snapshot.receipts)) {
        const source = path.resolve(path.dirname(filename), receipt.path);
        requireFact(path.dirname(source) === path.dirname(path.resolve(filename)), 'Snapshot receipt must reference a sibling raw file');
        const bytes = fs.readFileSync(source);
        requireFact(crypto.createHash('sha256').update(bytes).digest('hex') === receipt.sha256, `Raw ${key} receipt hash mismatch`, 'evidence-mismatch');
        requireFact(equal(JSON.parse(bytes), input.snapshot.objects[key]), `Embedded ${key} differs from raw receipt`, 'evidence-mismatch');
    }
    return adviseCpuPromotion(input);
}
if (require.main === module) {
    try {
        requireFact(process.argv.length === 3, 'Usage: node tools/cloudproof-promotion-advice.js <input.json>');
        console.log(JSON.stringify(analyzeFile(path.resolve(process.argv[2])), null, 2));
    } catch (error) {
        console.log(JSON.stringify({ kind: 'cloudproof.cpu-promotion-advice', advisoryOnly: true,
            recommendation: { status: 'inconclusive', statement: error.message }, error: { code: error.code || 'invalid-input', message: error.message } }, null, 2));
        process.exitCode = 2;
    }
}
module.exports = { analyzeFile };
