'use strict';
// A small, explicit experiment policy. No latency estimator or learned model.
const { cpuM, podCpu, equal, requireFact: fact } = require('./cpu-rollout-replay');
const { digest } = require('../../tools/cloudproof-argocd-advice');
const ticks = stamp => { fact(stamp && /^\d+$/.test(stamp.monotonicNs), 'Missing receipt clock'); return BigInt(stamp.monotonicNs); };
const p99 = values => [...values].sort((a,b) => a-b)[Math.ceil(values.length * .99)-1];
function verifyMeasurement(record, protocol) {
    const m = record.measurement;
    fact(m?.kind === 'cloudproof.cpu-demo-measurement' && m.load.rateRps === protocol.rateRps
        && m.load.workCpuMs === protocol.workCpuMs, 'Measurement load differs from declared experiment');
    fact(m.requests.length === m.load.scheduledRequests && m.requests.length === m.load.rateRps * m.load.offeredSeconds, 'Offered requests omitted');
    const ok = m.requests.filter(r => r.ok);
    fact(m.errors === m.requests.length-ok.length && m.successes === ok.length, 'Error accounting mismatch');
    fact(m.p99Ms === (ok.length ? p99(ok.map(r => r.latencyMs)) : null), 'p99 must recompute from raw scheduled-arrival latencies');
    for (const service of ['frontend', 'api']) {
        const t = m.services[service];
        const elapsed = Number(BigInt(t.after.monotonicNs)-BigInt(t.before.monotonicNs))/1e9;
        fact(t.before.pod === t.after.pod && elapsed > 0, 'Counter interval crosses a pod restart');
        fact(Math.abs(t.elapsedSeconds-elapsed)<1e-9,'CPU window duration differs from raw counter timestamps');
        for (const key of ['usage_usec','nr_periods','nr_throttled','throttled_usec'])
            fact(t.delta[key] === t.after.cpuStat[key]-t.before.cpuStat[key] && t.delta[key] >= 0, 'Missing/reset CPU counters');
        fact(Math.abs(t.meanCpuM-t.delta.usage_usec/elapsed/1000) < 1e-6, 'CPU mean does not match cgroup usage');
    }
    return m;
}
function graph(history) {
    for (const record of history) {
        const m = record.measurement;
        for (const request of m.requests.filter(r => r.ok)) {
            const front = m.spans.frontend.find(s => s.traceId === request.traceId && s.spanKind === 'server' && s.parentSpanId === request.loadSpanId && s.operation === 'GET /checkout');
            const call = front && m.spans.frontend.find(s => s.traceId === request.traceId && s.parentSpanId === front.spanId && s.spanKind === 'client');
            const api = call && m.spans.api.find(s => s.traceId === request.traceId && s.parentSpanId === call.spanId && s.operation === 'GET /work');
            if (api) return { kind: 'cloudproof.small-change-graph', affectedPath: 'GET /checkout -> frontend -> api GET /work',
                nodes: [{id:'change:api.cpu-limit',type:'resource-edit'}, {id:'service:api',type:'service'}, {id:'service:frontend',type:'caller'}, {id:'route:checkout',type:'request-path'}],
                edges: [{from:'change:api.cpu-limit',to:'service:api',relation:'changes CPU quota'},
                    {from:'service:api',to:'service:frontend',relation:'caller waits for response'},
                    {from:'service:frontend',to:'route:checkout',relation:'serves end-to-end request'}],
                evidence: {measurement:record.path,traceId:request.traceId,loadSpanId:request.loadSpanId,
                    frontendSpanId:front.spanId,clientSpanId:call.spanId,apiSpanId:api.spanId,
                    apiWallMs:Number(api.durationNs)/1e6,apiThreadCpuMs:Number(api.threadCpuNs)/1e6},
                interpretation:'Observed call dependency identifies the affected path; it does not establish a latency guarantee under a new quota.'};
        }
    }
    fact(false, 'No joined caller/client/server trace supports the affected path', 'missing-evidence');
}
function propose(input) {
    const {history,protocol,evaluation} = input;
    fact(protocol.latencyTargetMs === 250 && protocol.rateRps === 10 && protocol.workCpuMs === 20, 'Unsupported demo protocol');
    fact(history.length >= 3 && history.every(r => ticks(r.received) <= ticks(evaluation)), 'Need three received baseline windows');
    const measurements = history.map(r => verifyMeasurement(r,protocol));
    fact(history.every(r=>r.experimentFingerprint===history[0].experimentFingerprint
        && r.resources.api.requests.cpu==='100m'&&cpuM(r.resources.api.limits.cpu)===1000),'Baseline code/resources differ across history windows');
    fact(measurements.every(m=>m.load.offeredSeconds===protocol.historySeconds),'Baseline observation window differs');
    fact(measurements.every(m => m.errors === 0 && m.p99Ms <= protocol.latencyTargetMs), 'Baseline must meet the declared SLO before deriving candidates');
    const cpu = measurements.reduce((s,m) => s+m.services.api.delta.usage_usec,0);
    const elapsed = measurements.reduce((s,m) => s+m.services.api.elapsedSeconds,0);
    const meanCpuM = cpu/elapsed/1000;
    const low = Math.max(100,Math.floor(meanCpuM*.5/100)*100);
    const high = Math.min(900,Math.max(400,Math.ceil(meanCpuM*2/100)*100));
    fact(low < high && high < 1000, 'History does not produce two distinct reductions');
    return {kind:'cloudproof.cpu-demo-proposal',schemaVersion:1,advisoryOnly:true,evaluation,
        protocol,experimentFingerprint:history[0].experimentFingerprint,baselineLimitCpuM:1000,requestCpuM:100,observedApiMeanCpuM:meanCpuM,changeGraph:graph(history),
        historyEvidence:history.map(r => ({path:r.path,sha256:r.sha256,received:r.received,
            p99Ms:r.measurement.p99Ms,apiMeanCpuM:r.measurement.services.api.meanCpuM,
            apiThrottledPeriodFraction:r.measurement.services.api.throttledPeriodFraction,
            resources:r.resources})),
        rules:{aggressive:'max(100, floor(0.5 * observed mean mCPU / 100) * 100)',
            headroom:'min(900, max(400, ceil(2 * observed mean mCPU / 100) * 100))',
            selection:'Lowest CPU limit with matching staging evidence meeting p99 <= 250ms and zero errors; otherwise collect evidence or reject.'},
        candidates:[{id:`limit-${low}m`,limitCpuM:low,reason:'Test an aggressive mean-based reduction; likely to expose quota/queueing risk.'},
            {id:`limit-${high}m`,limitCpuM:high,reason:'Test measured mean with twofold headroom, bounded below the original 1000m limit.'}],
        missingEvidence:['Candidate-specific staging p99 and error rate on the traced path under the declared load.',
            'Candidate-specific cgroup CPU/throttling and matching applied requests/limits.'],
        uncertainty:'A feasible request reservation and a Ready pod do not show whether CPU quota will cause queueing and breach the end-to-end SLO.'};
}
function memory(value='0') {
    const m=/^(\d+)(Ki|Mi|Gi|Ti)?$/.exec(String(value)); fact(m,'Unsupported memory quantity');
    return Number(m[1])*({Ki:1024,Mi:1024**2,Gi:1024**3,Ti:1024**4}[m[2]]||1);
}
function placement(snapshot,candidate,evaluation) {
    fact(ticks(snapshot.sealed) <= ticks(evaluation),'Future placement snapshot');
    for (const key of ['nodes','allPods','pods','deployments','replicasets','events']) {
        const r=snapshot.receipts[key];
        fact(Array.isArray(snapshot.objects[key]?.items) && ticks(r.requested)<=ticks(r.received)
            && ticks(r.received)<=ticks(r.persisted) && ticks(r.persisted)<=ticks(snapshot.sealed),'Missing/future placement evidence');
    }
    const spec=candidate.spec.template.spec;
    fact(candidate.spec.replicas === 1 && equal(candidate.spec.strategy.rollingUpdate,{maxSurge:1,maxUnavailable:0})
        && !spec.affinity && !spec.schedulingGates && !spec.nodeName,'Unsupported placement fixture');
    const need=podCpu(spec), mem=spec.containers.reduce((s,c)=>s+memory(c.resources?.requests?.memory),0);
    fact(need===100 && cpuM(spec.containers[0].resources.limits.cpu)>=need,'CPU request/limit unsupported');
    const nodes=snapshot.objects.nodes.items.map(n => {
        const excluded=[];
        if(Object.entries(spec.nodeSelector).some(([k,v])=>n.metadata.labels[k]!==v)) excluded.push('node selector');
        if(n.spec.unschedulable) excluded.push('cordoned');
        if(!n.status.conditions.some(c=>c.type==='Ready'&&c.status==='True')) excluded.push('not Ready');
        if(n.spec.taints?.some(t=>['NoSchedule','NoExecute'].includes(t.effect))) excluded.push('untolerated hard taint');
        if(excluded.length) return {node:n.metadata.name,excluded};
        const assigned=snapshot.objects.allPods.items.filter(p=>p.spec.nodeName===n.metadata.name&&!['Succeeded','Failed'].includes(p.status.phase));
        const freeCpuM=cpuM(n.status.allocatable.cpu)-assigned.reduce((s,p)=>s+podCpu(p.spec),0);
        const freeMemory=memory(n.status.allocatable.memory)-assigned.reduce((s,p)=>s+p.spec.containers.reduce((v,c)=>v+memory(c.resources?.requests?.memory),0),0);
        const freePodSlots=Number(n.status.allocatable.pods)-assigned.length;
        fact(freeCpuM>=0&&freeMemory>=0,'Inconsistent placement capacity');
        return {node:n.metadata.name,freeCpuM,freeMemory,freePodSlots,fits:freeCpuM>=need&&freeMemory>=mem&&freePodSlots>=1};
    });
    return {status:nodes.some(n=>n.fits)?'feasible':'blocked',requestCpuM:need,limitCpuM:cpuM(spec.containers[0].resources.limits.cpu),
        nodes,asOf:snapshot.sealed,statement:'CPU requests determine this reservation check. CPU limits are evaluated separately through measured application latency.'};
}
function revise(input) {
    const {proposal,results,protocol,evaluation,snapshot,candidate}=input;
    fact(equal(protocol,proposal.protocol),'Protocol drift');
    fact(proposal.experimentFingerprint===input.experimentFingerprint,'Proposal experiment identity differs');
    fact(ticks(proposal.evaluation)<=ticks(evaluation),'Future proposal');
    const fit=placement(snapshot,candidate,evaluation);
    const visible=results.filter(r=>ticks(r.received)<=ticks(evaluation));
    const candidates=proposal.candidates.map(c=>{
        const record=visible.find(r=>r.candidateId===c.id);
        if(!record) return {...c,status:'untested',action:'stage-test',missingEvidence:'Matching staged p99, errors and throttling under the declared load.'};
        const m=verifyMeasurement(record,protocol), t=m.services.api;
        fact(m.requests.length>=100 && m.load.offeredSeconds===protocol.testSeconds,'Staging window/sample count differs');
        fact(record.resources.api.requests.cpu==='100m'&&cpuM(record.resources.api.limits.cpu)===c.limitCpuM,'Tested resources differ from candidate');
        fact(record.experimentFingerprint===input.experimentFingerprint,'Code/image/load/caller experiment identity differs');
        const [quota,period]=t.before.cpuMax.split(' ').map(Number);
        fact(quota/period*1000===c.limitCpuM && t.before.cpuMax===t.after.cpuMax,'Effective CPU quota differs from candidate');
        const passed=m.errors===0&&m.p99Ms<=protocol.latencyTargetMs;
        return {...c,status:passed?'passed':'latency-breach',action:passed?'eligible-for-advisory-promotion':'reject-for-this-load',
            evidence:{path:record.path,sha256:record.sha256,received:record.received,p99Ms:m.p99Ms,errors:m.errors,
                meanCpuM:t.meanCpuM,throttledPeriodFraction:t.throttledPeriodFraction,candidateSpecDigest:record.candidateSpecDigest}};
    });
    const selected=candidates.filter(c=>c.status==='passed').sort((a,b)=>a.limitCpuM-b.limitCpuM)[0];
    return {kind:'cloudproof.cpu-demo-advice',schemaVersion:1,advisoryOnly:true,asOf:snapshot.sealed,evaluation,
        affectedPath:proposal.changeGraph.affectedPath,changeGraph:proposal.changeGraph,placement:fit,candidates,
        selectedCandidateId:selected?.id||null,
        recommendation:{status:fit.status==='blocked'?'blocked':'conditional',action:fit.status==='blocked'?'refresh-capacity':selected?'promote-selected-in-demo':'collect-staging-evidence',
            statement:fit.status==='blocked'?'The surge request cannot currently fit.':selected?
                `Select ${selected.id}: staging met the latency target; retain advisory uncertainty until the serving rollout and post-sync load are observed.`:
                'Placement fits, but candidate-specific latency evidence is missing. Lower quota can throttle the API and delay its caller; run the declared staging test before selecting a revision.',
            missingEvidence:candidates.filter(c=>c.status==='untested').map(c=>({candidate:c.id,fact:c.missingEvidence})),
            uncertainty:'Staging evidence is local to this code, load, limits and host conditions. Ready/placement, Argo application, and request latency remain separate observations.'}};
}
function bindDemo(input) {
    const {bindAdvisory}=require('../../tools/cloudproof-argocd-advice');
    const advice=revise(input.decisionInput);
    const selected=advice.candidates.find(c=>c.id===advice.selectedCandidateId);
    fact(selected&&advice.placement.status==='feasible','No measured feasible selection to bind');
    fact(cpuM(input.rendered.deployment.spec.template.spec.containers[0].resources.limits.cpu)===selected.limitCpuM,'Rendered limit differs from selected candidate','digest-mismatch');
    fact(digest(input.rendered.deployment.spec)===selected.evidence.candidateSpecDigest,'Rendered pod/rollout spec differs from the staged candidate','digest-mismatch');
    fact(equal(input.decisionInput.candidate,input.rendered.deployment),'Advice candidate differs from Argo render','digest-mismatch');
    return bindAdvisory({...input,advice});
}
module.exports={propose,graph,placement,revise,verifyMeasurement,bindDemo};
