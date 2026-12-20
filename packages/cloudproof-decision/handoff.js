'use strict';

const { digest } = require('./contracts');
const { importStaging, usableHistory } = require('./evidence-imports');
const limits = require('./freshness');

function check(ok,message) {
    if (!ok) throw Object.assign(Error(message),{code:'invalid-handoff'});
}
function exact(obj,keys,message) {
    check(obj && typeof obj==='object' && !Array.isArray(obj) &&
        Object.keys(obj).length===keys.length && keys.every(k=>Object.hasOwn(obj,k)),message);
}
const label=s=>typeof s==='string' && s.trim()===s && s.length>0 && s.length<=256;
const iso=ms=>new Date(ms).toISOString();
const ident=(field,s)=>digest([field,s]);
const imagesOf=candidate=>candidate.manifest.spec.template.spec.containers.map(c=>({name:c.name,image:c.image || null}));

// Date.parse normalizes impossible calendar dates and 24:00 into the next day.
function timestamp(value) {
    if (typeof value!=='string' ||
        !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(value) ||
        !Number.isFinite(Date.parse(value))) return false;
    const day=value.slice(0,10);
    return iso(Date.parse(day+'T00:00:00Z')).slice(0,10)===day;
}

function terms(contract) {
    exact(contract,['slo','loadProfile','durationSeconds'],'Specify SLO, load profile and window duration only.');
    const {slo,loadProfile,durationSeconds}=contract;
    exact(slo,['id','latencyTargetMs','maxErrorRatio'],'Declare an SLO ID, p99 ceiling and error fraction.');
    exact(loadProfile,['id','type','requestsPerSecond'],'Declare a fixed-rate load ID and rate.');
    const {latencyTargetMs,maxErrorRatio}=slo;
    const {requestsPerSecond,type}=loadProfile;
    check(label(slo.id) && label(loadProfile.id),'Use explicit profile and SLO IDs up to 256 characters without surrounding spaces.');
    check(Number.isFinite(latencyTargetMs) && latencyTargetMs>0 && Number.isFinite(maxErrorRatio) &&
        maxErrorRatio>=0 && maxErrorRatio<=1,'Use a positive latency target and an error fraction between 0 and 1.');
    check(type==='fixed-rate-complete-window' && Number.isFinite(requestsPerSecond) && requestsPerSecond>0 &&
        Number.isSafeInteger(durationSeconds) && durationSeconds>0,'Use a positive fixed rate and a whole number of seconds.');
    const scheduledRequests=Math.round(durationSeconds*requestsPerSecond);
    check(scheduledRequests>=100 && scheduledRequests<=100000,'Each window must schedule 100 to 100,000 requests.');
    return {slo:{idDigest:ident('slo',slo.id),latencyTargetMs,maxErrorRatio},
        loadProfile:{idDigest:ident('load',loadProfile.id),type,requestsPerSecond},
        durationSeconds,scheduledRequests,minimumWindows:2,nearTargetWindows:3,nearTargetFraction:0.75};
}

// The operator retains the actual target, image names and private profile IDs.
// The portable request carries commitments to those values and exact numeric terms.
function issue({decision:d,snapshot,workload,candidate,archive,staging,history},contract,now) {
    const gaps=[];
    const images=imagesOf(candidate);
    const previewOnly=snapshot.provenance.mode==='fixture' || history?.provenance?.mode==='fixture';
    const expires=Math.min(Date.parse(snapshot.observedAt)+limits.placement+1,
        history?.coverage?.to ? Date.parse(history.coverage.to)+limits.history+1 : Infinity);
    if (archive || d.historical) gaps.push('The archive is immutable. Import a current workload with mapped CPU history.');
    if (staging) gaps.push('An experiment already exists for this identity. Preserve it and prepare a new snapshot.');
    if (d.overall==='Rejected') gaps.push('Keep the failure witness. Evaluate a different configuration before requesting measurements.');
    if (!archive && !usableHistory(history,now).usable) gaps.push('Refresh mapped CPU history and regenerate the candidates.');
    if (d.verdicts.placement.status!=='Pass') {
        gaps.push('Resolve placement first. Use Explain placement for the evidence gaps.');
        if (snapshot.capabilities?.completeGlobalReservations===false)
            gaps.push('Global pod reservations are missing. A namespace-only capture cannot establish free capacity.');
    }
    if (d.verdicts.rollout.status!=='Pass') gaps.push('Establish rollout feasibility for the exact request and replica count.');
    if (!d.nextProbe?.availableProbes?.some(p=>p.probeType==='staging-latency'))
        gaps.push('No staging measurement is requested under the selected policy and checkpoint.');
    if (!images.length || images.some(i=>!/@sha256:[a-f0-9]{64}$/.test(i.image || '')))
        gaps.push('Pin every regular container image by digest and regenerate the candidates.');
    if (!archive && (!Number.isFinite(expires) || expires<=now || Date.parse(snapshot.observedAt)>now))
        gaps.push('Refresh the inventory and re-evaluate before issuing a request.');
    const declared=contract===undefined ? null : terms(contract);
    if (!gaps.length && declared && now+declared.durationSeconds*1000*declared.nearTargetWindows>=expires)
        gaps.push('Insufficient time for three complete windows. Refresh evidence or choose a valid collection design.');
    const status=gaps.length?'Blocked':declared?'Ready':'Specify terms';
    const request={
        kind:'cloudproof.evidence-request',schemaVersion:1,status,gaps,previewOnly,
        decisionId:d.id,decisionDigest:d.contentDigest,snapshotDigest:d.snapshotDigest,manifestDigest:d.manifestDigest,
        candidateSpecDigest:candidate.candidateSpecDigest,environmentDigest:ident('environment',snapshot.environmentId),
        workloadDigest:ident('workload',workload.uid),imagesDigest:digest(images),
        source:snapshot.provenance.mode,issuedAt:iso(now),expiresAt:status==='Ready'?iso(expires):null,
        contract:declared,responseFormat:{
            kind:'cloudproof.staging-measurements',schemaVersion:1,sourceMode:previewOnly?'fixture':'import',
            privateFields:['environmentId','workloadUid','experimentId','images','slo','loadProfile','independence'],
            bindingFields:['snapshotDigest','candidateManifestDigest','candidateSpecDigest'],
            imageFields:['name','image'],sloFields:['id','latencyTargetMs','maxErrorRatio'],
            loadProfileFields:['id','type','requestsPerSecond'],independenceFields:['attested','method'],
            windowFields:['id','startedAt','endedAt','receivedAt','latenciesMs','errors','scheduledRequests','droppedRequests','completeRequestAccounting']
        },requirements:[
            'Confirm authorization for a separate disposable environment. The request grants no permissions.',
            'Use the agreed environment, workload UID, manifest, ordered image digests, SLO and load profile.',
            'Copy manifestDigest to candidateManifestDigest. Include the agreed private IDs and numeric terms.',
            'Use ISO dates with timezone and millisecond precision. Report completeRequestAccounting and independence.attested as true only when verified.',
            'Return one cloudproof.staging-measurements v1 file with distinct complete non-overlapping windows.',
            'Start at or after issuance. Include every scheduled latency in milliseconds, error counts and the independence method.',
            'Retain failures. Supply three windows when any p99 reaches 75% of the target. No dropped requests are accepted.'
        ],advisoryOnly:true,productionApproval:false,automaticSync:false,automaticExecution:false,infrastructureWrites:false
    };
    return {...request,requestDigest:digest(request)};
}

function inspect(ctx,request,data,now) {
    check(request.status==='Ready' && Date.parse(request.issuedAt)<=now && now<Date.parse(request.expiresAt),
        'Request expired or clock changed. Re-evaluate and issue a new request.');
    const c=request.contract;
    exact(data,['kind','schemaVersion','experimentId','sourceMode','environmentId','snapshotDigest','workloadUid',
        'candidateManifestDigest','candidateSpecDigest','images','slo','loadProfile','independence','windows'],
        'Use a complete staging measurements v1 response with an explicit source mode.');
    check(data.sourceMode===(request.previewOnly?'fixture':'import'),'Response source mode differs from the request.');
    check(label(data.experimentId),'Declare a nonempty experiment ID.');
    const actual=terms({slo:data.slo,loadProfile:data.loadProfile,durationSeconds:c.durationSeconds});
    check(digest(actual.slo)===digest(c.slo),'SLO identity or thresholds differ from the request.');
    check(digest(actual.loadProfile)===digest(c.loadProfile),'Load identity or offered rate differs from the request.');
    exact(data.independence,['attested','method'],'Supply only the independence attestation and method.');
    check(Array.isArray(data.windows) && data.windows.length>=1 && data.windows.length<=100,'Return 1 to 100 windows.');
    for (const w of data.windows) {
        exact(w,['id','startedAt','endedAt','receivedAt','latenciesMs','errors','scheduledRequests','droppedRequests',
            'completeRequestAccounting'],'Provide only the documented raw fields on every window.');
        check(label(w.id),'Each window needs an explicit ID.');
        const stamps=[w.startedAt,w.endedAt,w.receivedAt];
        check(stamps.every(timestamp),'Use valid ISO timestamps with a timezone and at most millisecond precision.');
        const [start,end,received]=stamps.map(Date.parse);
        check(start>=Date.parse(request.issuedAt) && received<=now,'A window precedes the request or has a future receipt.');
        check(end-start===c.durationSeconds*1000 && w.scheduledRequests===c.scheduledRequests,
            'Window duration or scheduled count differs from the request.');
    }
    // Reuse the ingestion gate for identity, image pinning, chronology,
    // independence and all raw sample/accounting invariants. No store is touched.
    const record=importStaging(data,{...ctx,now});
    const windows=record.windows.map(w=>({p99Ms:w.p99Ms,errors:w.errors,requests:w.requestCount,
        latencyExceeded:w.p99Ms>c.slo.latencyTargetMs,errorExceeded:w.errors/w.requestCount>c.slo.maxErrorRatio}));
    const near=windows.some(w=>w.p99Ms>=c.slo.latencyTargetMs*c.nearTargetFraction);
    const requiredWindows=near?c.nearTargetWindows:c.minimumWindows;
    const result={kind:'cloudproof.handoff-check',schemaVersion:1,requestDigest:request.requestDigest,
        decisionId:request.decisionId,manifestDigest:request.manifestDigest,snapshotDigest:request.snapshotDigest,
        responseDigest:record.inputDigest,previewOnly:request.previewOnly,
        status:windows.length>=requiredWindows?'Matched':'Insufficient',
        windowCount:windows.length,requiredWindows,nearBoundary:near,windows,
        violationObserved:windows.some(w=>w.latencyExceeded || w.errorExceeded),
        expiresAt:request.expiresAt,independenceVerified:false,advisoryOnly:true,
        productionApproval:false,automaticSync:false,automaticExecution:false,infrastructureWrites:false};
    return {...result,checkDigest:digest(result)};
}

module.exports={exact,issue,inspect,check};
