'use strict';

// Project a verified shared plan onto a closed set of fields for engineering
// review. Never interpolate candidate names, API messages or operator text.
(function expose(){
    const node=typeof module!=='undefined' && module.exports;
    const {hash}=node?require('./reconcile'):window.cloudProofReconcile;
    const steps={
        'placement-refresh':'Refresh inventory and rerun placement for each manifest',
        readiness:'Measure cold start for this configuration',
        'rollout-replay':'Replay this rollout with matched readiness evidence',
        'staging-latency':'Collect repeated latency and error windows in authorized staging'
    };
    const objectives=['placement','rollout','latency','errors'];
    const count=x=>Number.isSafeInteger(x) && x>=0;
    const sha=x=>typeof x==='string' && /^[0-9a-f]{64}$/.test(x);
    const iso=x=>typeof x==='string' && Number.isFinite(Date.parse(x)) && new Date(x).toISOString()===x;
    const alias=i=>'A'+(i+1);
    const task=i=>'T'+(i+1);
    const cpu=n=>(n>0?'+':'')+n+'m';
    const qty=(n,label)=>n+' '+label+(n===1?'':'s');
    function check(ok) {
        if (!ok) throw Error('The plan or decision scope is inconsistent. Rebuild the plan.');
    }
    function fresh(r,now) {
        if (!Number.isFinite(now) || !iso(r.plannedAt) || !iso(r.expiresAt) ||
            Date.parse(r.plannedAt)>now+30000 || now>=Date.parse(r.expiresAt))
            throw Error('This plan expired or the clock changed. Rebuild before sharing.');
    }
    function resources(c) {
        const total=c.cpuRequestM*c.replicas;
        check([c.cpuRequestM,c.cpuLimitM,c.replicas,total].every(count));
        return total;
    }
    function followUp(c,r) {
        if (c.verdict==='Rejected') {
            const failed=objectives.filter(k=>c[k]==='Fail');
            check(failed.length>0);
            return 'Stop. Keep the failure evidence for '+failed.join(' and ')+'.';
        }
        if (r.source==='archive') return 'Treat as recorded evidence only. Reassess current conditions before reuse.';
        if (c.blockers.length || c.placement==='Unsupported' || c.rollout==='Unsupported')
            return 'Resolve model or baseline gaps before staging. Review placement and rollout separately.';
        if (r.placement.expired || c.placement!=='Pass') return 'Refresh scoped inventory and verify placement again.';
        if (c.rollout!=='Pass') return 'Resolve readiness and rollout evidence before staging.';
        if (c.verdict==='Conditional') return 'Repeat matched windows near the SLO threshold.';
        if (c.latency!=='Pass' || c.errors!=='Pass') return 'Request matched latency and error evidence for this manifest.';
        if (c.verdict==='Supported') return 'Review scope and evidence freshness before any separate change process.';
        return 'Verify source provenance and unresolved evidence before using this result.';
    }
    async function prepare(report,now=Date.now()) {
        const {reportDigest,...r}=structuredClone(report);
        check(sha(reportDigest) && await hash(r)===reportDigest && r.kind==='cloudproof.shared-probe-plan' &&
            r.schemaVersion===1 && r.advisoryOnly===true && r.automaticExecution===false && r.automaticSync===false &&
            r.productionApproval===false && r.infrastructureWrites===false);
        fresh(r,now);
        check(['import','fixture','connected','archive'].includes(r.source) &&
            ['import','fixture','archive','unknown'].includes(r.historySource) &&
            ['historical','current'].includes(r.mode) && ['before-staging','final'].includes(r.checkpoint) &&
            ['cheapest-first','history-seeded-bisection','GP','original-guided'].includes(r.policy) &&
            iso(r.placement.observedAt) && sha(r.snapshotDigest) && r.candidates.length>=1 && r.candidates.length<=12);
        const planned=Date.parse(r.plannedAt),expiry=Date.parse(r.expiresAt);
        const horizon=(node?require('../../packages/cloudproof-decision/freshness'):window.cloudProofFreshness).placement+1;
        check(Date.parse(r.placement.observedAt)<=planned && expiry-planned<=horizon &&
            r.candidates.every(c=>iso(c.expiresAt) && Date.parse(c.expiresAt)>=expiry && Date.parse(c.expiresAt)<=planned+horizon) &&
            r.candidates.some(c=>c.expiresAt===r.expiresAt));
        const synthetic=r.source==='fixture' || r.historySource==='fixture' ||
            r.candidates.some(c=>c.stagingSource==='fixture');
        const context=synthetic?'Synthetic evidence · Demonstration only':r.source==='archive'?
            'Historical archive · No current capacity claim':'Operator review · Verify source and scope';
        const base=resources(r.baseline);
        const footprint=[['Baseline',r.baseline.replicas,r.baseline.cpuRequestM+'m',r.baseline.cpuLimitM+'m',base+'m','—']];
        const evidence=[],actions=[],references=[];
        let requests=0;
        const seen=new Set();
        r.candidates.forEach((c,i)=>{
            check(sha(c.manifestDigest) && !seen.has(c.manifestDigest) && sha(c.decisionDigest) && count(c.windows) &&
                ['none','fixture','archive','import'].includes(c.stagingSource) &&
                ['Rejected','Inconclusive','Conditional','Supported'].includes(c.verdict) &&
                objectives.every(k=>['Pass','Fail','Inconclusive','Unsupported'].includes(c[k])) &&
                (c.verdict==='Rejected')===objectives.some(k=>c[k]==='Fail') &&
                (!['Supported','Conditional'].includes(c.verdict) || objectives.every(k=>c[k]==='Pass')) &&
                (c.verdict!=='Rejected' || !c.steps.length));
            seen.add(c.manifestDigest);
            const id=alias(i),total=resources(c);
            footprint.push([id,c.replicas,c.cpuRequestM+'m',c.cpuLimitM+'m',total+'m',cpu(total-base)]);
            evidence.push([id,c.verdict,c.placement,c.rollout,c.latency,c.errors,c.windows+' · '+c.stagingSource]);
            actions.push(id+' · '+followUp(c,r));
            references.push([id,c.manifestDigest,c.decisionDigest]);
            check(new Set(c.steps).size===c.steps.length && c.steps.every((n,j)=>count(n) && r.jobs[n]?.forCandidates.includes(i) &&
                (j===0 || r.jobs[n].requires.includes(c.steps[j-1]))));
            requests+=c.steps.length;
        });
        const jobs=r.jobs.map((job,i)=>{
            const group=job.forCandidates;
            check(job.id===i && Object.hasOwn(steps,job.type) && group.length>0 && new Set(group).size===group.length &&
                group.every(index=>count(index) && r.candidates[index]?.steps.includes(i)) &&
                (group.length===1 || job.type==='placement-refresh') &&
                job.requires.every(n=>count(n) && n<i));
            const after=job.requires.length?'After '+job.requires.map(task).join(', '):'First step';
            return [task(i),group.map(alias).join(', '),steps[job.type],job.blocked?'Blocked · resolve prerequisites':after];
        });
        const repeated=requests-jobs.length;
        check(r.totals.requests===requests && r.totals.jobs===jobs.length && r.totals.duplicates===repeated && repeated>=0);
        const summary=['Supported','Conditional','Inconclusive','Rejected'].map(verdict=>
            [verdict,r.candidates.filter(c=>c.verdict===verdict).length]).filter(row=>row[1])
            .map(([v,n])=>n+' '+v).join(' · ');
        const unchanged=r.candidates.filter(c=>resources(c)===base).length;
        const impact=unchanged===r.candidates.length?'Total requested CPU stays at '+base+'m for every option.':
            unchanged+' of '+r.candidates.length+' options leave the total CPU request unchanged.';
        const rules=[
            'These alternatives are mutually exclusive. Compare each with the same baseline. Never add their deltas.',
            'CPU is in millicores for regular containers at the stated replica count. A lower limit alone leaves requested CPU unchanged. Surge and init containers need separate checks.',
            'Time and financial savings remain unmeasured. No deployment, automatic execution or production approval is granted.'
        ];
        if (!r.inventory.globalReservations) rules.unshift('Global pod reservations are missing. Free cluster capacity is unknown.');
        if (r.placement.expired) rules.unshift('Inventory has expired. Current placement needs a new observation.');
        const tables=[
            {name:'CPU impact',columns:['Option','Replicas','Request / pod','Limit / pod','Total request','Change'],rows:footprint},
            {name:'Evidence by option',columns:['Option','Verdict','Placement','Rollout','Latency','Errors','Windows · source'],rows:evidence},
            {name:'Collection order',columns:['Task','Option','Evidence','Dependency'],rows:jobs},
            {name:'Evidence references',columns:['Option','Manifest digest','Decision digest'],rows:references}
        ];
        const scope=[
            'Inventory '+r.source+' · CPU history '+r.historySource+' · '+r.mode+' · '+r.checkpoint+' · '+r.policy,
            'Observed '+r.placement.observedAt+' · Planned '+r.plannedAt,
            'Recheck before '+r.expiresAt+'. Discard this plan after any input change.',
            'Snapshot SHA-256 '+r.snapshotDigest,
            'Shared plan SHA-256 '+reportDigest
        ];
        const work=qty(requests,'probe request')+' · '+qty(jobs.length,'planned task')+' · '+qty(repeated,'duplicate request')+' removed';
        return {context,summary,impact,work,actions,rules,tables,scope,reportDigest,expiresAt:r.expiresAt,plannedAt:r.plannedAt};
    }
    function format(doc) {
        const table=({name,columns,rows})=>{
            const row=values=>'| '+values.join(' | ')+' |';
            return '## '+name+'\n\n'+(rows.length?[row(columns),row(columns.map(()=>'---')),...rows.map(row)].join('\n'):
                'No further probes in this scope.');
        };
        const list=items=>items.map(t=>'- '+t).join('\n');
        return ['# CloudProof change brief','**'+doc.context+'**',doc.summary,doc.scope[2],
            table(doc.tables[0]),doc.impact,list(doc.rules),table(doc.tables[1]),'## Next steps',list(doc.actions),
            doc.work,table(doc.tables[2]),table(doc.tables[3]),list(doc.scope)].join('\n\n')+'\n';
    }
    async function markdown(report,now) { return format(await prepare(report,now)); }
    const api=Object.freeze({prepare,format,markdown,fresh});
    if (node) module.exports=api;
    else window.cloudProofChangeBrief=api;
})();
