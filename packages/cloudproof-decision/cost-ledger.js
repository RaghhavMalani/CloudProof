'use strict';

const crypto = require('node:crypto');
const { gunzipSync } = require('node:zlib');
const { digest, assertNoSecrets } = require('./contracts');
const { FIXED, readPinned } = require('./probes');

const seconds = n => Number.isFinite(n) && n >= 0;
const near = (a,b) => Math.abs(a-b) < 1e-7;
function requireEvidence(ok) {
    if (!ok) throw Object.assign(Error('Recorded cost or receipt identity is inconsistent.'), { code:'research-integrity' });
}

function product(decision) {
    const plan = decision.nextProbe;
    return {
        scope:'product', decisionId:decision.id, decisionDigest:decision.contentDigest,
        snapshotDigest:decision.snapshotDigest, candidateId:decision.candidateId,
        manifestDigest:decision.manifestDigest, checkpoint:decision.checkpoint, mode:decision.mode,
        policy:decision.policy, decision:decision.overall, planState:plan.state,
        explanation:plan.reason, elapsedSeconds:null, budgetSeconds:null, contention:null,
        rows:(plan.availableProbes || []).map((p,index) => ({
            index, probe:p.probeType, probeId:p.id, candidateId:p.candidateId,
            selected:p.id === plan.selectedProbe?.id, estimateSeconds:p.expectedCostSeconds,
            acquisitionSeconds:null, spentSeconds:null, counted:false, state:'Planned',
            reason:p.rationale, executionScope:p.execution.reason
        }))
    };
}

// A retrospective view of one hash-pinned session. Nothing here can select a
// probe, change a policy input, consume a live budget or promote a decision.
function historical({ policy, caseId, budgetSeconds }, root) {
    const base = 'research/p06/evidence/';
    readPinned(root,'research/p06/frozen-protocol.json',FIXED.protocolSha256);
    readPinned(root,'research/p06/policies.py',FIXED.policySha256);
    const model = JSON.parse(readPinned(root,base+'calibration/training-model.json',FIXED.trainingModelSha256));
    const manifest = JSON.parse(readPinned(root,base+'release-manifest.json',FIXED.releaseManifestSha256));
    const paths = new Map(manifest.files.map(f => [f.path,f.sha256]));
    const folder = base+'stage-a/sessions/'+caseId+'/budget-'+budgetSeconds+'/'+policy+'/';
    const sha = file => paths.get(folder+file);
    function pinned(file) {
        requireEvidence(sha(file));
        return readPinned(root,folder+file,sha(file));
    }
    const s = JSON.parse(pinned('session.json'));
    requireEvidence(s.schema === 'cloudproof.p06.session.v1' && s.policy === policy &&
        s.case.id === caseId && s.budgetSeconds === budgetSeconds && s.productionApproval === false &&
        s.ledger.length > 0 && s.ledger.length <= 8192);
    const rows = [];
    let lastReceipt = 0, lastSpent = 0;
    // Some sessions persisted a final selection before the budget closed.
    // Its absence from session.ledger is not evidence of zero-cost execution.
    for (let index=0; index<=s.ledger.length; index++) {
        const prefix = String(index).padStart(4,'0');
        const file = prefix+'-selection.json';
        const e = s.ledger[index];
        if (!e && !sha(file)) break;
        const selection = JSON.parse(pinned(file));
        const { candidateId, probe, blocks } = selection.action;
        const estimateSeconds = model.cells[candidateId]?.meanCostSeconds[probe];
        requireEvidence(selection.index === index && selection.selectedMonotonicNs > lastReceipt &&
            selection.initialEvidenceHash === s.initialEvidenceHash && selection.trainingModelDigest === s.trainingModelDigest &&
            selection.observationCountBefore === index && seconds(estimateSeconds));
        const row = {
            index, candidateId, probe, blocks:blocks ?? null, estimateSeconds,
            selectedAt:selection.selectedAtUtc, selectionSha256:sha(file), viewDigest:selection.viewDigest,
            observedBefore:selection.observationCountBefore, acquisitionSeconds:null, runtimeSeconds:null,
            spentSeconds:null, counted:false, state:'Unacquired', outcome:null
        };
        if (!e) {
            requireEvidence(!sha(prefix+'-result.json.gz'));
            rows.push(row);
            break;
        }
        const name = prefix+'-result.json.gz';
        requireEvidence(Object.keys(selection).every(k => digest(selection[k]) === digest(e[k])) &&
            e.resultReceipt.path === name && e.resultReceipt.sha256 === sha(name));
        const raw = gunzipSync(pinned(name), {maxOutputLength:16*1024*1024});
        requireEvidence(crypto.createHash('sha256').update(raw).digest('hex') === e.resultReceipt.decodedSha256);
        const r = JSON.parse(raw);
        const runtime = (r.finishedMonotonicNs-r.startedMonotonicNs)/1e9;
        const acquired = e.actualAcquisitionSeconds;
        requireEvidence(r.receiptId === [policy,index,candidateId,probe].join(':') &&
            r.candidateId === candidateId && r.probe === probe &&
            e.selectedMonotonicNs < r.startedMonotonicNs && r.finishedMonotonicNs <= e.receivedMonotonicNs &&
            seconds(runtime) && near(runtime,r.cost.totalSeconds) && seconds(acquired) && acquired >= runtime &&
            seconds(e.spentSeconds) && e.spentSeconds >= lastSpent && e.spentSeconds <= s.elapsedSeconds &&
            e.countedInDecision === (e.spentSeconds <= budgetSeconds));
        rows.push({ ...row, receivedAt:e.receivedAtUtc, receiptSha256:sha(name),
            acquisitionSeconds:acquired, runtimeSeconds:runtime, spentSeconds:e.spentSeconds,
            counted:e.countedInDecision, state:e.countedInDecision ? 'Counted' : 'Censored',
            outcome:e.countedInDecision ? r.status : null });
        lastReceipt = e.receivedMonotonicNs;
        lastSpent = e.spentSeconds;
    }
    const components = { runtime:s.probeRuntimeSeconds, persistence:s.persistenceSeconds,
        search:s.configurationSearchSeconds, other:s.otherSessionSeconds };
    const receipts = rows.filter(row => row.state !== 'Unacquired');
    const sum = key => receipts.reduce((n,row) => n+row[key],0);
    const censored = rows.filter(row => row.state === 'Censored').length;
    requireEvidence(Object.values(components).every(seconds) &&
        near(Object.values(components).reduce((n,v)=>n+v,0),s.elapsedSeconds) &&
        near(sum('runtimeSeconds'),components.runtime) && s.censoredOverrun === Boolean(censored) &&
        s.finalView.observations.length === receipts.length-censored);
    return {
        scope:'stage-a', policy, caseId, family:s.case.family, budgetSeconds,
        elapsedSeconds:s.elapsedSeconds, components, contention:null, rows,
        decision:s.decision, recommendedCandidate:s.candidateId, abstained:s.decision === 'Inconclusive',
        firstSupportSeconds:s.timeToSupportedRecommendation, finalSupportSeconds:s.timeToSupportedFinalRecommendation,
        receiptCount:receipts.length, counted:receipts.length-censored, censored, unacquired:rows.length-receipts.length,
        acquisitionSeconds:sum('acquisitionSeconds'), estimateForReceiptsSeconds:sum('estimateSeconds'),
        overrunSeconds:Math.max(0,s.elapsedSeconds-budgetSeconds),
        evidence:{ ...FIXED, sessionSha256:sha('session.json'), trainingModelDigest:s.trainingModelDigest },
        explanation:'Recorded local synthetic fixture work. The frozen training mean and the acquisition interval include result persistence. Runtime is nested within acquisition. The session clock also charges search and other work. No measured host contention or remote staging cost is attributed.'
    };
}

function buildLedger(input, {root, getDecision}) {
    const exact = keys => Object.keys(input).length === keys.length && keys.every(k => Object.hasOwn(input,k));
    let payload;
    if (exact(['decisionId']) && typeof input.decisionId === 'string' && /^decision-[a-f0-9]{64}$/.test(input.decisionId)) {
        payload = product(getDecision(input.decisionId));
    } else if (exact(['policy','caseId','budgetSeconds','reveal']) && input.reveal === true &&
        ['B0','B1','B2','B3','B4','B5','B5-cost-blind'].includes(input.policy) &&
        typeof input.caseId === 'string' && /^heldout-[0-3]-[01]$/.test(input.caseId) &&
        [1.029,2.058].includes(input.budgetSeconds)) {
        payload = historical(input,root);
    } else {
        throw Error('Choose a saved decision or explicitly open one recorded Stage A session.');
    }
    const report = { kind:'cloudproof.probe-cost-ledger', schemaVersion:1, ...payload,
        acquisitionExecuted:false, independentValidation:false, efficiencyClaim:false,
        productionApproval:false, automaticSync:false, advisoryOnly:true };
    assertNoSecrets(report);
    return { ...report, reportDigest:digest(report) };
}
module.exports = { buildLedger };
