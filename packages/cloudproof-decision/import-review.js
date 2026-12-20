'use strict';

const {digest,assertNoSecrets,validate}=require('./contracts');
const {usableHistory}=require('./evidence-imports');
const limits=require('./freshness');
const {generateCandidates}=require('./optimization');

// Review only the proposed file. No lookup of telemetry, staging data or
// candidate rules from the active workspace, even for an identical snapshot.
function review(input,{snapshot,owner,mapped},now) {
    const history=mapped?.history;
    const cpu=usableHistory(history,now);
    const gaps=[];
    let candidateCount=0;
    if (!cpu.usable) gaps.push(cpu.reason);
    else {
        const generated=generateCandidates({snapshot,workloadId:owner.id,baselineManifest:owner.manifest,
            history,containerName:history.containerName,allowedEdits:['cpu-request','cpu-limit']});
        const rows=Array.isArray(generated)?generated:generated.candidates;
        rows.forEach(c=>validate('OptimizationCandidate',c));
        candidateCount=rows.length;
        if (!candidateCount) gaps.push('No distinct CPU candidate. Check demand and the selected container’s requests and limits.');
    }
    const cap=snapshot.capabilities, collection=snapshot.collection;
    const global=cap.completeGlobalReservations===true;
    const deadline=Date.parse(snapshot.observedAt)+limits.placement+1;
    const current=now>=Date.parse(snapshot.observedAt) && now<deadline;
    if (!current) gaps.push('Inventory is outside the five-minute placement window. Obtain a fresh, time-aligned capture.');
    if (!global) gaps.push('Global pod reservations are missing. A namespace capture cannot establish free cluster capacity.');
    if (!cap.nodeAllocatable || collection.incompleteNodeCount)
        gaps.push('Node capacity is missing or incomplete. Keep placement unresolved without authorized Node observations.');
    if (!cap.resourceQuotas) gaps.push('Quota coverage is unknown. Supply the actual ResourceQuota list, even when empty.');
    if (!collection.completeRequiredReceipts || collection.skewMs===null || collection.skewMs>collection.maxSkewMs)
        gaps.push('Check Node, Deployment and Pod receipts. Required reads must be complete and within the allowed collection skew.');
    if (!collection.completeResourceAccounting || collection.unboundActivePodIds.length ||
        snapshot.consistency?.stableBetweenReads===false || snapshot.pods.some(p=>p.deletionTimestamp))
        gaps.push('Check resource requests and repeat collection after unbound, terminating or changing workloads settle.');
    if (snapshot.workloads.some(w=>w.unsupportedPlacement.length))
        gaps.push('The capture includes scheduling constraints outside the placement model. Review them separately.');
    if (mapped && mapped.sourceMode!==snapshot.provenance.mode)
        gaps.push('Inventory and telemetry have different source modes. Fixture evidence cannot establish a real recommendation.');
    const report={
        kind:'cloudproof.import-review',schemaVersion:1,inputDigest:digest(input),snapshotDigest:snapshot.digest,
        source:snapshot.provenance.mode,checkedAt:new Date(now).toISOString(),observedAt:snapshot.observedAt,
        status:candidateCount?'Plan available':'Inventory only',candidateCount,
        counts:{deployments:snapshot.workloads.length,pods:snapshot.pods.length,nodes:snapshot.nodes.length},
        history:{usable:cpu.usable,samples:history?.coverage?.sampleCount || 0,source:mapped?.sourceMode || null,
            durationSeconds:history?.coverage?.durationSeconds || 0,replicas:history?.coverage?.mappedPodCount || 0,
            expiresAt:cpu.usable?new Date(Date.parse(history.coverage.to)+limits.history+1).toISOString():null},
        placement:{completeGlobalReservations:global,eligible:current && cap.placement===true,
            current,expiresAt:new Date(deadline).toISOString()},
        gaps,advisoryOnly:true,infrastructureWrites:false,automaticExecution:false,productionApproval:false,automaticSync:false
    };
    assertNoSecrets(report);
    return {...report,reportDigest:digest(report)};
}

module.exports={review};
