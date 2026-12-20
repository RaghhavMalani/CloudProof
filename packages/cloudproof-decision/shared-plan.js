'use strict';

const { digest } = require('./contracts');
const limits = require('./freshness');
const { usableHistory } = require('./evidence-imports');
const { resourceSummary } = require('./optimization');
const iso = t => new Date(t).toISOString();
const order = ['placement-refresh','readiness','rollout-replay','staging-latency'];

function requirePlan(condition,message) {
    if (!condition) throw Object.assign(Error(message),{code:'invalid-shared-plan'});
}

// Accept only server-revalidated decisions and registered inputs. This is a
// collection itinerary. It cannot create receipts, reserve capacity or execute.
function buildSharedPlan(entries,now) {
    const {snapshot,workload,decision:first,archive,history}=entries[0];
    const source=snapshot.provenance.mode;
    const {mode,checkpoint,policy}=first;
    const observed=Date.parse(snapshot.observedAt);
    requirePlan(Number.isFinite(observed) && observed<=now,'Inventory time is invalid or in the future. Refresh the inventory.');
    const placementExpiry=observed+limits.placement+1;
    const stale=snapshot.stale===true || now>=placementExpiry;
    const scopeDigest=digest({snapshot:snapshot.digest,environment:snapshot.environmentId,workload:workload.id,
        uid:workload.uid,namespace:workload.namespace,scope:snapshot.scope || null,source,mode,checkpoint,policy,
        implementation:first.identity.sourceDigest,history:history?.contentDigest || null});
    // A short planning horizon also bounds historical and already stale inputs.
    // Expired inputs can only request a new observation, never extend its age.
    let horizon=now+limits.placement+1;
    if (!stale) horizon=Math.min(horizon,placementExpiry);
    if (!archive) {
        const usable=usableHistory(history,now);
        requirePlan(usable.usable,usable.reason);
        horizon=Math.min(horizon,Date.parse(history.coverage.to)+limits.history+1);
    }
    const {cpuRequestM:baseRequest,cpuLimitM:baseLimit,replicas:baseReplicas}=resourceSummary(first.candidate.baselineManifest);
    const baseline={cpuRequestM:baseRequest,cpuLimitM:baseLimit,replicas:baseReplicas};
    const candidates=[],jobs=[],refreshes=new Map(),manifests=new Set();
    const quota=(snapshot.resourceQuotas || []).some(q=>!q.namespace || q.namespace===workload.namespace);
    for (const {decision:d,staging} of entries) {
        requirePlan(d.snapshotDigest===snapshot.digest && d.environmentId===snapshot.environmentId &&
            d.workloadId===workload.id && d.mode===mode && d.checkpoint===checkpoint && d.policy===policy &&
            d.identity.sourceDigest===first.identity.sourceDigest,
            'Compare one workload, environment, snapshot, mode, checkpoint and policy at a time.');
        requirePlan(!manifests.has(d.manifestDigest),'Choose each candidate manifest only once.');
        manifests.add(d.manifestDigest);
        const plan=d.nextProbe;
        requirePlan(plan?.policy?.productApplicable===true && ['Rejected','NoFurtherProbe','Planned'].includes(plan.state),
            'Shared planning requires a supported product policy. Select Cheapest-first and evaluate again.');
        const index=candidates.length;
        requirePlan(d.candidate.baseManifestDigest===first.candidate.baseManifestDigest,
            'Compare alternatives for the same baseline manifest.');
        const {cpuLimitM,cpuRequestM,replicas}=d.candidate.resources;
        const placement=d.verdicts.placement.status,rollout=d.verdicts.rollout.status;
        const blockers=[];
        if (quota || d.verdicts.placement.scope==='namespace-quota-admission')
            blockers.push('Review quota admission independently. A capacity refresh cannot resolve it.');
        else if (placement==='Unsupported' || workload.unsupportedPlacement?.length)
            blockers.push('Placement needs an adapter for these scheduling constraints.');
        if (rollout==='Unsupported' || (!archive && cpuRequestM!==workload.resources.requestCpuM))
            blockers.push('The rollout model cannot compare changed reservations or replica counts.');
        if (d.verdicts.rollout.preExistingFailure) blockers.push('Resolve the baseline readiness deficit first.');
        const candidate={placement,rollout,blockers,decisionId:d.id,decisionDigest:d.contentDigest,manifestDigest:d.manifestDigest,
            latency:d.verdicts.latency.status,errors:d.verdicts.errors.status,windows:d.applicationWindows.length,
            stagingSource:archive?'archive':staging?.provenance?.mode || 'none',
            cpuLimitM,cpuRequestM,replicas,verdict:d.overall,state:plan.state,steps:[]};
        candidates.push(candidate);
        let deadline=horizon;
        if (staging?.windows?.length) {
            const end=Date.parse(staging.windows.at(-1).receivedAt);
            requirePlan(Number.isFinite(end) && end<=now,'Staging time is invalid or in the future.');
            const expiry=end+limits.staging+1;
            if (expiry>now) deadline=Math.min(deadline,expiry);
        }
        candidate.expiresAt=iso(deadline);
        if (plan.state!=='Planned') continue;
        requirePlan(d.overall!=='Rejected' && plan.availableProbes.length,'Inconsistent decision and probe list.');
        for (const probe of plan.availableProbes) {
            const type=probe.probeType;
            requirePlan(order.includes(type) && probe.snapshotDigest===snapshot.digest &&
                probe.candidateManifestDigest===d.manifestDigest && probe.workloadId===d.workloadId &&
                probe.environmentId===d.environmentId && probe.candidateId===d.candidateId &&
                !candidate.steps.some(id=>jobs[id].type===type),'Probe scope does not match its decision.');
            // Only raw collection can be shared, never the placement calculation.
            const shareable=type==='placement-refresh' && !!workload.uid && !!workload.namespace;
            const key=shareable ? digest({type,scopeDigest,deadline,limit:limits.placement,
                preconditions:probe.preconditions,target:probe.targetUncertainty}) : null;
            let job=key && refreshes.get(key);
            if (!job) {
                job={id:jobs.length,type,forCandidates:[],probeIds:[],requires:[],expiresAt:iso(deadline)};
                jobs.push(job);
                if (key) refreshes.set(key,job);
            }
            if (type!=='placement-refresh' && blockers.length) job.blocked=true;
            job.forCandidates.push(index);
            job.probeIds.push(probe.id);
            if (candidate.steps.length) job.requires.push(candidate.steps.at(-1));
            candidate.steps.push(job.id);
        }
    }
    const requests=candidates.reduce((n,c)=>n+c.steps.length,0);
    const gaps=[];
    if (source==='fixture') gaps.push('Synthetic inventory. Replace it with actual observations for a real assessment.');
    if (source!=='fixture' && history?.provenance?.mode==='fixture') gaps.push('Synthetic CPU history. Use independently mapped demand before reviewing real candidates.');
    if (archive) gaps.push('Historical checkout archive. No current cluster capacity is established.');
    if (stale) gaps.push('Placement observations have expired. Collect new inventory before relying on capacity.');
    if (!archive) {
        const caps=snapshot.capabilities;
        if (!caps.nodeAllocatable) gaps.push('Node capacity is unavailable in this scope.');
        if (!caps.completeGlobalReservations) gaps.push('Missing global pod reservations. Namespace visibility alone cannot establish free capacity.');
        if (quota) gaps.push('ResourceQuota admission is outside the placement model. Check applicable hard limits and usage.');
        if (!caps.resourceQuotas) gaps.push('Resource quota observations are missing.');
        if (workload.missingResourceDeclarations) gaps.push('The workload has incomplete resource declarations.');
        if (workload.unsupportedPlacement?.length) gaps.push('Unsupported scheduling constraints need independent review.');
        if (snapshot.collectionSkewMs>(snapshot.collection?.maxSkewMs ?? 30000)) gaps.push('Collect a tighter observation window. The current skew exceeds the allowed interval.');
        if (!caps.placement) gaps.push('The placement model requires more complete inputs. A repeated read alone may be insufficient.');
    }
    if (jobs.some(j=>j.type==='placement-refresh') && (!workload.uid || !workload.namespace))
        gaps.push('Missing controller identity prevents shared collection.');
    const report={kind:'cloudproof.shared-probe-plan',schemaVersion:1,scopeDigest,snapshotDigest:snapshot.digest,
        source,historySource:history?.provenance?.mode || (archive?'archive':'unknown'),mode,checkpoint,policy,plannedAt:iso(now),expiresAt:iso(Math.min(...candidates.map(c=>Date.parse(c.expiresAt)))),
        placement:{observedAt:iso(observed),expired:stale,maxAgeMs:limits.placement},
        inventory:{nodes:snapshot.nodes.length,workloads:snapshot.workloads.length,replicas:workload.replicas,
            globalReservations:snapshot.capabilities?.completeGlobalReservations===true},
        baseline,candidates,jobs,gaps,totals:{requests,jobs:jobs.length,duplicates:requests-jobs.length,
            sharedReads:jobs.filter(j=>j.forCandidates.length>1).length},
        instructions:[
            'Revalidate the environment, controller UID and scope before collecting any inventory.',
            'After a refresh, regenerate candidates on the new snapshot and rerun placement separately for every manifest. Stop on a failed gate.',
            'Keep readiness, rollout, image identity, load and repeated latency/error windows bound to each candidate.',
            'Staging needs a separately authorized disposable environment. No probes are executed by this plan.'
        ],
        elapsedSavingsSeconds:null,productionApproval:false,automaticSync:false,automaticExecution:false,
        infrastructureWrites:false,advisoryOnly:true};
    return {target:{environment:snapshot.environmentId,namespace:workload.namespace,workload:workload.name,
        containers:entries.map(e=>e.decision.candidate.generation?.targetContainer || null),
        candidateIds:entries.map(e=>e.decision.candidateId)},report:{...report,reportDigest:digest(report)}};
}

module.exports={buildSharedPlan};
