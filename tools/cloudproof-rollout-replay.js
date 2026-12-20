#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { KIND, LABEL, SCOPE, ReplayError, requireFact, controlledOrderings, analyzeView } = require('../packages/cloudproof-ops/cpu-rollout-replay');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_RUN = 'rollout-race-evidence/20261119T090057Z-217fdb';
const CASES = ['replacement-first', 'competitor-first'];
const FILES = { pods: 'pods.json', deployments: 'deployments.json', replicasets: 'replicasets.json',
    nodes: 'nodes.json', allPods: 'all-pods.json', events: 'events.json' };
function stages(scenario) { return ['01-baseline', '02-competitor-initially-pending', '03-old-slot-released',
    scenario === 'competitor-first' ? '04-competitor-wins-slot' : '04-replacement-wins-first-slot',
    scenario === 'competitor-first' ? '05-stall-start' : '05-rollout-complete', '06-final']; }
function digest(text) { return crypto.createHash('sha256').update(text).digest('hex'); }
function parseTime(value) {
    requireFact(typeof value === 'string' && /(?:Z|[+-]\d\d:\d\d)$/.test(value) && Number.isFinite(Date.parse(value)), 'Evidence needs an explicit UTC-offset timestamp', 'invalid-evidence');
    return Date.parse(value);
}
function readJson(filename) {
    try { return JSON.parse(fs.readFileSync(filename, 'utf8')); }
    catch (error) { throw new ReplayError(error.code === 'ENOENT' ? 'missing-evidence' : 'invalid-evidence', `Cannot read ${filename}: ${error.message}`); }
}
function inside(root, relative) {
    requireFact(typeof relative === 'string' && relative.length > 0 && !path.isAbsolute(relative), 'Evidence file paths must be relative to runDirectory');
    const resolved = path.resolve(root, relative);
    requireFact(!path.relative(root, resolved).startsWith('..') && path.relative(root, resolved) !== '', 'Evidence path escapes runDirectory');
    return resolved;
}
function projectCheckpoint(input, inputDirectory, checkpoint) {
    requireFact(input.kind === KIND && input.schemaVersion === 1, `Expected ${KIND} schemaVersion=1`);
    requireFact(CASES.includes(input.scenario), 'Unknown CPU fixture scenario');
    requireFact(typeof input.runDirectory === 'string' && input.runDirectory.length > 0, 'Supply runDirectory', 'missing-evidence');
    const run = path.resolve(inputDirectory, input.runDirectory);
    const orderedStages = stages(input.scenario);
    const last = orderedStages.indexOf(checkpoint);
    requireFact(last >= 0, `Unknown recorded checkpoint: ${checkpoint}`);
    const timeline = readJson(path.join(run, 'timeline.json'));
    requireFact(Array.isArray(timeline), 'Missing timeline array', 'missing-evidence');
    const capture = (stage) => {
        const rows = timeline.filter((row) => row.case === input.scenario && row.event === stage);
        requireFact(rows.length === 1, `Need exactly one recorded capture time for ${stage}`, 'missing-evidence');
        parseTime(rows[0].observedAt);
        return rows[0].observedAt;
    };
    const cutoff = capture(checkpoint);
    const sources = [];
    const read = (relative, availableAt, role) => {
        const filename = inside(run, relative);
        const bytes = fs.readFileSync(filename); // Caller never supplies a future snapshot path.
        let value;
        try { value = JSON.parse(bytes.toString('utf8')); }
        catch (error) { throw new ReplayError('invalid-evidence', `Invalid JSON in ${relative}: ${error.message}`); }
        sources.push({ path: relative, availableAt, role, sha256: digest(bytes) });
        return value;
    };
    // Manifests and orderings are declared proposed inputs, never observations.
    // Their availability is a caller assertion, documented in the input schema.
    const candidate = read(input.candidateManifest, null, 'supplied-plan');
    const competitorManifest = read(input.competitorManifest, null, 'supplied-plan');
    const snapshots = [];
    let previous = -Infinity;
    for (const stage of orderedStages.slice(0, last + 1)) {
        const at = capture(stage);
        requireFact(parseTime(at) >= previous && parseTime(at) <= parseTime(cutoff), 'Non-monotonic checkpoint capture times', 'invalid-evidence');
        previous = parseTime(at);
        const objects = Object.fromEntries(Object.entries(FILES).map(([key, filename]) => [key, read(`${input.scenario}/${stage}/${filename}`, at, 'observation')]));
        snapshots.push({ name: stage, availableAt: at, objects });
    }
    // Watch arrays have object times/resourceVersions, but no receipt times.
    // Final-run metadata, result summaries, hashes and watch files are not read.
    let stallSamples = [];
    if (input.scenario === 'competitor-first' && checkpoint === '06-final') {
        const filename = `${input.scenario}/stall-samples.json`;
        const all = readJson(inside(run, filename));
        requireFact(Array.isArray(all), 'Missing stall sample array', 'missing-evidence');
        stallSamples = all.filter((sample) => parseTime(sample.observedAt) <= parseTime(cutoff));
        requireFact(stallSamples.length >= 2, 'Final blocked-outcome verification needs at least two visible stall samples', 'missing-evidence');
        requireFact(stallSamples.every((s, i) => parseTime(s.observedAt) > parseTime(capture('05-stall-start'))
            && (i === 0 || parseTime(s.observedAt) > parseTime(stallSamples[i - 1].observedAt))), 'Stall sample times must follow stall-start and increase', 'invalid-evidence');
        sources.push({ path: filename, availableAt: cutoff, role: 'observation-projection',
            sha256: digest(JSON.stringify(stallSamples)), hashScope: 'visible samples only' });
    }
    return { checkpoint: { name: checkpoint, availableThrough: cutoff, label: 'replay checkpoint',
        visibilityPolicy: 'Only snapshots completed by this recorded checkpoint; supplied manifests/orderings are plans. Untimestamped watch streams and later outcomes are excluded.' },
        candidate, competitorManifest, baseline: snapshots[0].objects, latest: snapshots.at(-1).objects,
        snapshots, stallSamples, sources };
}
function replay(input, { inputDirectory = ROOT, checkpoint = '06-final' } = {}) {
    try { return analyzeView(input, projectCheckpoint(input, inputDirectory, checkpoint)); }
    catch (error) {
        if (!(error instanceof ReplayError) && error.code !== 'ENOENT') throw error;
        return { kind: `${KIND}.result`, schemaVersion: 1, label: LABEL, mode: 'replay checkpoint', scope: SCOPE,
            checkpoint: { name: checkpoint }, recommendation: { status: 'inconclusive', statement: error.message,
                resolvingFact: 'Supply valid, complete evidence available at this checkpoint and an explicit supported ordering.' },
            error: { code: error.code === 'ENOENT' ? 'missing-evidence' : error.code, message: error.message } };
    }
}
function writeJson(filename, value) {
    fs.mkdirSync(path.dirname(filename), { recursive: true });
    fs.writeFileSync(filename, `${JSON.stringify(value, null, 2)}\n`);
}
function makeInput(runDirectory, scenario, orderings) {
    return { kind: KIND, schemaVersion: 1, runDirectory: runDirectory.replaceAll('\\', '/'), scenario,
        candidateManifest: `${scenario}/manifests/rollout-deployment.json`,
        competitorManifest: `${scenario}/manifests/competitor.json`, orderings };
}
function demo(runDirectory, out) {
    requireFact(!fs.existsSync(out), 'Demo output directory already exists; choose a fresh directory');
    const inputs = {
        'replacement-first': makeInput(path.relative(out, runDirectory), 'replacement-first', [controlledOrderings()[0]]),
        'competitor-first': makeInput(path.relative(out, runDirectory), 'competitor-first', [controlledOrderings()[1]]),
        conditional: makeInput(path.relative(out, runDirectory), 'competitor-first', controlledOrderings()),
    };
    const reports = {};
    for (const [name, input] of Object.entries(inputs)) {
        writeJson(path.join(out, `${name}.input.json`), input);
        for (const checkpoint of name === 'conditional' ? ['03-old-slot-released', '04-competitor-wins-slot'] : ['06-final']) {
            const key = name === 'conditional' ? `refresh-${checkpoint.slice(0, 2)}` : name;
            reports[key] = replay(input, { inputDirectory: out, checkpoint });
            writeJson(path.join(out, `${key}.json`), reports[key]);
        }
    }
    const summary = { label: LABEL, mode: 'replay checkpoint', run: path.basename(runDirectory),
        replay: Object.fromEntries(['replacement-first', 'competitor-first'].map((key) => [key, {
            modeled: reports[key].modeled?.[0].outcome, verification: reports[key].verification?.[0].status,
            availableReplicas: reports[key].observed?.availableReplicas }])),
        refresh: Object.fromEntries(['refresh-03', 'refresh-04'].map((key) => [key, {
            checkpoint: reports[key].checkpoint, recommendation: reports[key].recommendation,
            freeCpuM: reports[key].observed?.freeCpuM, replacementFailureObserved: reports[key].observed?.replacementFailureObserved }])), scope: SCOPE };
    const ok = summary.replay['replacement-first'].verification === 'confirmed'
        && summary.replay['competitor-first'].verification === 'confirmed'
        && summary.refresh['refresh-03'].recommendation.status === 'conditional'
        && summary.refresh['refresh-04'].recommendation.status === 'blocked';
    writeJson(path.join(out, 'summary.json'), { ...summary, demonstrationPassed: ok });
    return { ...summary, demonstrationPassed: ok };
}
function parseArgs(argv) {
    const args = {};
    for (let i = 0; i < argv.length; i += 1) {
        if (argv[i] === 'demo' && i === 0) { args.demo = true; continue; }
        if (argv[i] === '--help') { args.help = true; continue; }
        requireFact(['--input', '--checkpoint', '--run', '--out'].includes(argv[i]) && argv[i + 1] && !argv[i + 1].startsWith('--'), `Unknown option or missing value: ${argv[i]}`);
        args[argv[i].slice(2)] = argv[++i];
    }
    return args;
}
function main(argv = process.argv.slice(2)) {
    const args = parseArgs(argv);
    if (args.help) {
        console.log('node tools/cloudproof-rollout-replay.js demo --out rollout-replay-evidence\nnode tools/cloudproof-rollout-replay.js --input <input.json> --checkpoint <recorded-stage> [--out <result.json>]');
        return 0;
    }
    if (args.demo) {
        requireFact(args.out, 'Supply a fresh --out directory for the demo');
        const result = demo(path.resolve(args.run || DEFAULT_RUN), path.resolve(args.out));
        console.log(JSON.stringify(result, null, 2));
        return result.demonstrationPassed ? 0 : 2;
    }
    requireFact(args.input, 'Supply --input or use demo --out <directory>');
    const filename = path.resolve(args.input);
    const result = replay(readJson(filename), { inputDirectory: path.dirname(filename), checkpoint: args.checkpoint || '06-final' });
    if (args.out) writeJson(path.resolve(args.out), result);
    console.log(JSON.stringify(args.out ? { recommendation: result.recommendation, verification: result.verification, output: path.resolve(args.out) } : result, null, 2));
    if (result.error) return 2;
    if (result.verification?.length && result.verification.every((v) => v.status === 'disagrees')) return 1;
    return result.recommendation.status === 'inconclusive' ? 2 : 0;
}
if (require.main === module) {
    try { process.exitCode = main(); }
    catch (error) { console.error(JSON.stringify({ status: 'inconclusive', code: error.code || 'invalid-input', message: error.message })); process.exitCode = 2; }
}
module.exports = { projectCheckpoint, replay, makeInput, demo, parseArgs, main };
