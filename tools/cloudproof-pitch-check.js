'use strict';

const path=require('node:path');
const {createDecisionService}=require('../packages/cloudproof-decision/service');
const {digest}=require('../packages/cloudproof-decision/contracts');
const {loadPitchAssets}=require('./cloudproof-pitch-assets');

function verify(condition,message) {
    if (!condition) throw Object.assign(Error(message),{code:'pitch-check'});
}

// The exact same admission checks run before a meeting and before listen().
// None of the synthetic workspaces can see the persistent decision store.
function preparePitch(root=path.resolve(__dirname,'..')) {
    verify(Number(process.versions.node.split('.')[0])>=22,'Use Node.js 22 or later.');
    const assets=loadPitchAssets(root);
    const service=createDecisionService({root,persist:false,allowLive:false});
    const data=service.bootstrap(),identity=data.implementation,caps=data.capabilities;
    verify(assets.matches(identity),'The running source and platform assets differ. Restore one matching checkout and retry.');
    verify(data.advisoryOnly===true && data.productionApproval===false &&
        caps.archive==='verified-retained-evidence' && caps.connectedInventory==='disabled' &&
        caps.providerWrites==='absent' && caps.automaticArgoSync==='absent',
        'The local demo requires a verified archive, disabled collection and advisory-only capabilities.');
    const checks={};
    for (const coverage of ['limited','complete','constrained']) {
        const {report,sampleRequests,examples}=service.sharedExample({coverage});
        const {reportDigest,...plan}=report;
        const ok=report.source==='fixture' && report.automaticExecution===false && report.infrastructureWrites===false &&
            report.productionApproval===false && digest(plan)===reportDigest && report.candidates.length===2 &&
            sampleRequests.length===2 && sampleRequests.every(r=>r.previewOnly===true) &&
            (coverage==='limited' ? report.totals.sharedReads===1 && report.totals.jobs===5 &&
                report.candidates.every(c=>c.placement==='Inconclusive') :
            coverage==='complete' ? report.totals.sharedReads===0 && report.totals.jobs===2 &&
                sampleRequests.every(r=>r.status==='Ready') :
            report.totals.jobs===0 && report.candidates.every(c=>c.verdict==='Rejected') &&
                examples.every(e=>e.report.nodes.some(n=>n.deficits.cpuM>0)));
        verify(ok,'The '+coverage+' synthetic case failed. Check the local demo fixtures and decision engine.');
        checks[coverage]=true;
    }
    const report={
        kind:'cloudproof.pitch-readiness',schemaVersion:1,ok:true,checkedAt:new Date().toISOString(),
        assetCount:assets.assetCount,assetDigest:assets.assetDigest,
        sourceDigest:identity.sourceDigest,archiveDigest:data.archive.contentDigest,
        checks,liveCollection:false,persistence:false,infrastructureWrites:false,
        automaticExecution:false,productionApproval:false
    };
    const receipt={...report,reportDigest:digest(report)};
    return {assets,service,receipt};
}

function explain(error) {
    if (['pitch-assets','pitch-check'].includes(error.code)) return error.message;
    if (error.code==='archive-integrity' || error.code==='ENOENT')
        return 'Check that the pinned checkout archive and its original bytes are present in this worktree.';
    return 'Check the original source, retained archive and Node.js runtime. Run npm run pitch:check before retrying.';
}

if (require.main===module) {
    try { console.log(JSON.stringify(preparePitch().receipt,null,2)); }
    catch (error) { console.error('CloudProof demo check failed. '+explain(error)); process.exitCode=1; }
}
module.exports={preparePitch,explain};
