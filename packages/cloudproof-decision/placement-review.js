'use strict';

const {digest}=require('./contracts');
const limits=require('./freshness');
const constraints=['cpu','memory','pod-slots','selector','taints','ready','schedulable'];

function coverage(snapshot,workload,placement) {
    const gaps=[];
    if (placement.stale) gaps.push('Collect a fresh inventory. The placement window has expired.');
    const caps=snapshot.capabilities;
    if (caps?.nodeAllocatable===false || !snapshot.nodes.length)
        gaps.push('Node capacity is unavailable. Confirm which Nodes this reader can observe.');
    if (snapshot.collection?.incompleteNodeCount)
        gaps.push('Check Node readiness and allocatable CPU, memory and pod count. Missing observations cannot prove a shortfall.');
    if (caps?.completeGlobalReservations===false)
        gaps.push('Global pod reservations are missing. Namespace visibility cannot establish free cluster capacity.');
    if (snapshot.collection?.completeRequiredReceipts===false)
        gaps.push('Supply the collection intervals for Nodes, Deployments and Pods.');
    if (snapshot.collection?.skewMs>snapshot.collection?.maxSkewMs || snapshot.collectionSkewMs>30000)
        gaps.push('The resource reads span too much time. Collect them in a tighter interval.');
    if (snapshot.collection?.completeResourceAccounting===false || workload.missingResourceDeclarations)
        gaps.push('Check CPU and memory requests for the workload and competing Pods.');
    if (snapshot.collection?.unboundActivePodIds?.length)
        gaps.push('Recheck pending workload assignments before assuming available capacity.');
    if (snapshot.consistency?.stableBetweenReads===false)
        gaps.push('Resources changed between observations. Collect a consistent inventory.');
    if (caps?.resourceQuotas===false)
        gaps.push('Namespace quota visibility is missing.');
    if (snapshot.resourceQuotas?.some(q=>!q.namespace || q.namespace===workload.namespace))
        gaps.push('Review ResourceQuota admission separately. Node capacity alone cannot establish admissibility.');
    if (workload.unsupportedPlacement?.length || placement.unsupported?.length)
        gaps.push('The placement model does not cover all scheduling rules for this workload.');
    // The evaluator messages are fixed descriptions. No quota objects, node
    // names, workload identifiers or arbitrary snapshot fields enter the report.
    if (!gaps.length) gaps.push(placement.reason);
    return gaps;
}

function allocated(verdict) {
    return verdict.allocation?.reduce((n,row)=>n+row.slotsAllocated,0) ?? null;
}

function explain({decision,snapshot,workload,candidate,reviewedAt},model,exclusions) {
    const inputs={snapshot,workload,candidate,historical:decision.historical,now:Date.parse(decision.evaluatedAt)};
    const placement=model(inputs,null);
    if (digest(placement)!==digest(decision.verdicts.placement))
        throw Error('Placement no longer reproduces the saved verdict. Evaluate again.');
    const {status}=placement;
    const resolved=status==='Pass' || status==='Fail';
    const expires=Date.parse(snapshot.observedAt)+limits.placement+1;
    if (resolved && !decision.historical && reviewedAt>=expires)
        throw Error('Placement expired during review. Refresh and evaluate again.');
    const requiredPods=placement.additionalPods ?? null;
    const allocatedPods=allocated(placement);
    const report={
        kind:'cloudproof.placement-review',schemaVersion:1,
        decisionId:decision.id,decisionDigest:decision.contentDigest,snapshotDigest:snapshot.digest,
        manifestDigest:decision.manifestDigest,source:snapshot.provenance.mode,historical:decision.historical,
        reviewedAt:new Date(reviewedAt).toISOString(),observedAt:snapshot.observedAt,
        expiresAt:resolved && !decision.historical ? new Date(expires).toISOString() : null,
        status,overall:decision.overall,requiredPods,allocatedPods,
        firstUnplaced:status==='Fail'?allocatedPods+1:null,
        requestCpuM:placement.requestCpuM ?? null,requestMemoryBytes:placement.requestMemoryBytes ?? null,
        gaps:resolved?[]:coverage(snapshot,workload,placement),nodes:[],trials:[],
        advisoryOnly:true,productionApproval:false,automaticSync:false,automaticExecution:false,infrastructureWrites:false,
        limitation:'First wave only. A hypothetical fit does not establish rollout health, admission, latency or reserved capacity.'
    };
    const nodeNames=[];
    if (resolved) {
        let cursor=0;
        for (const [index,node] of snapshot.nodes.entries()) {
            const excludedBy=exclusions(node,candidate.manifest.spec.template.spec);
            nodeNames.push(node.name);
            const row={index,excludedBy,allocated:0,deficits:null,remaining:null,released:false};
            if (!excludedBy.length) {
                const before=placement.nodes[cursor], after=placement.allocation[cursor++];
                if (node.name!==after.node) throw Error('Node order differs from the original placement.');
                row.allocated=after.slotsAllocated;
                row.released=before.freePodSlots<after.freePodSlots+row.allocated;
                row.remaining={cpuM:after.freeCpuM,memoryBytes:after.freeMemoryBytes,podSlots:after.freePodSlots};
                if (status==='Fail') row.deficits={
                    cpuM:Math.max(0,placement.requestCpuM-after.freeCpuM),
                    memoryBytes:Math.max(0,placement.requestMemoryBytes-after.freeMemoryBytes),
                    podSlots:Math.max(0,1-after.freePodSlots)
                };
            }
            report.nodes.push(row);
        }
        if (status==='Fail') {
            // Never chain trials. Every scenario starts from the unmodified
            // snapshot and keeps all six other constraints in force.
            for (const constraint of constraints) {
                const trial=model(inputs,constraint);
                report.trials.push({constraint,status:trial.status,allocatedPods:allocated(trial)});
            }
        }
    }
    return {nodeNames,report:{...report,reportDigest:digest(report)}};
}

module.exports={explain};
