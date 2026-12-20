'use strict';

(function install() {
    const get=id=>document.getElementById('sp-'+id);
    const dialog=get('dialog');
    const esc=value=>String(value).replace(/[&<>"']/g,k=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[k]));
    const titles={'placement-refresh':'Inventory refresh',readiness:'Cold start','rollout-replay':'Rollout replay','staging-latency':'Latency & errors'};
    const explain={
        'placement-refresh':'Collect scoped capacity, pod reservations and controller observations. Rebuild the plan on the new snapshot and evaluate each manifest independently.',
        readiness:'Observe startup for this image, resource allocation and generation in an authorized disposable environment.',
        'rollout-replay':'Replay this manifest against the updated placement and startup model. A replay cannot establish live health.',
        'staging-latency':'After hard gates pass, obtain repeated windows with the exact manifest, image and load. Never pool samples across candidates.'
    };
    let session,epoch=0,report,timer,local;
    function reset(note='') {
        epoch++;
        clearTimeout(timer);
        report=null;
        local=null;
        get('status').textContent=note;
        get('review').hidden=true;
        get('deadline').hidden=true;
        get('warning').textContent='';
        get('deltas').replaceChildren();
        get('brief').disabled=get('export').disabled=true;
        get('refresh').disabled=false;
        get('result').textContent='';
    }
    function review(title,guide,changes=[]) {
        get('review-title').textContent=title;
        get('guide').textContent=guide;
        get('deltas').replaceChildren(...changes.map(text=>{
            const item=document.createElement('li');
            item.textContent=text;
            return item;
        }));
        get('replace').hidden=!!session.rows[0].identity.archiveDigest;
        get('review').hidden=false;
    }
    function recover(note) {
        reset(note);
        if (!session.rows) return;
        session.suspend();
        session.paused=true;
        review('Sharing paused',
            'Recheck every candidate on the same snapshot. Your checkboxes still control the plan. '+
            (session.rows[0].identity.archiveDigest ? 'Historical evidence cannot establish current capacity.' :
                'A recheck cannot refresh observations. If CPU history has expired, import a new capture with a recent mapped range.'));
    }
    function summarize(previous,plan) {
        const changes=[];
        session.rows.forEach((d,i)=>{
            const prior=previous[i];
            const diff=[];
            for (const key of ['placement','rollout','latency','errors']) {
                const before=prior.verdicts[key].status,after=d.verdicts[key].status;
                if (before!==after) diff.push(key+' '+before+' → '+after);
            }
            if (prior.overall!==d.overall) diff.push('decision '+prior.overall+' → '+d.overall);
            if (diff.length) changes.push(d.candidateId+' · '+diff.join(', '));
        });
        const title=changes.length?'Verdicts changed for '+changes.length+' of '+previous.length+' candidates':'No verdict changes';
        const note=plan.placement.expired && !previous[0].identity.archiveDigest ?
            'Inventory expired. Collect new observations before relying on capacity.' :
            'The original observation times still apply.';
        get('status').textContent='Comparison rechecked · '+title;
        review('Same snapshot · '+previous.length+' compared · '+plan.candidates.length+' in this plan',note,changes);
    }
    function validWindow(plan) {
        const now=Date.now(),start=Date.parse(plan.plannedAt),end=Date.parse(plan.expiresAt);
        return Number.isFinite(start) && start<=now+30000 && start<end && now<end;
    }
    function expired() {
        if (!report) return true;
        if (!validWindow(report)) {
            recover('This plan expired or the clock changed. Check again before sharing.');
            return true;
        }
        clearTimeout(timer);
        const remaining=Date.parse(report.expiresAt)-Date.now();
        const warning=remaining<=60000?'Plan expires within a minute.':'';
        if (get('warning').textContent!==warning) get('warning').textContent=warning;
        // One reminder per plan. Do not poll, renew the session or tick a live region.
        timer=setTimeout(expired,remaining>60000?remaining-60000:remaining);
        return false;
    }
    function renderPlan(target,r) {
        const {requests,jobs,duplicates,sharedReads}=r.totals;
        const number=id=>'#'+String(id+1).padStart(2,'0');
        const name=i=>esc(target.candidateIds[i]);
        const jobRow=job=>`<details class="sp-job">
            <summary><span>${number(job.id)}</span><b>${titles[job.type]}</b><span>${job.forCandidates.map(name).join(' + ')}</span>
                <span>${job.blocked?'Blocked':job.requires.length?'After '+job.requires.map(number).join(', '):'First step'}</span></summary>
            <p>${job.blocked?'Resolve the model or baseline issue first. ':''}${explain[job.type]}</p></details>`;
        const candidate=(c,i)=>`<article><div><b>A${i+1} · ${name(i)}</b><span>${esc(c.verdict)}</span></div>
            <p>Per pod · ${c.cpuRequestM}m CPU request · ${c.cpuLimitM}m limit · ${c.replicas} replica${c.replicas===1?'':'s'}</p>
            ${c.steps.length ? '<div class="sp-path">'+c.steps.map(id=>`<span class="${r.jobs[id].forCandidates.length>1?'sp-common':''}">${number(id)} ${titles[r.jobs[id].type]}</span>`).join('<i aria-hidden="true">→</i>')+'</div>' :
                '<p>'+(c.state==='Rejected'?'Failed evidence retained. No further probes.':'No unresolved probe in this scope.')+'</p>'}
            ${c.blockers.map(b=>'<p class="sp-blocker">'+esc(b)+'</p>').join('')}
            <code>${target.containers[i]?'Target '+esc(target.containers[i])+' · ':''}Manifest ${c.manifestDigest.slice(0,12)}</code><button type="button" class="button small pl-open" data-placement="${i}">Explain placement · ${esc(c.placement)}</button>
            <button type="button" class="button small pl-open" data-handoff="${i}">${session.rows?'Evidence handoff':'Preview handoff'}</button></article>`;
        const inv=r.inventory;
        const headline=sharedReads ? 'Collect inventory once. Evaluate each candidate separately.' :
            jobs ? 'Each remaining check needs its own evidence.' : 'No further probes in this scope.';
        return `<div class="sp-context"><b>${esc(target.environment)} / ${esc(target.namespace)} / ${esc(target.workload)}</b>
            <span>${inv.nodes} observed node${inv.nodes===1?'':'s'} · ${inv.workloads} workload${inv.workloads===1?'':'s'} · ${esc(r.source)} · ${esc(r.mode)}</span></div>
            <div class="sp-totals">${[[requests,'Probe requests'],[jobs,'Planned tasks'],[sharedReads,'Shared reads'],[duplicates,'Duplicates removed']].map(([n,label])=>`<div><strong>${n}</strong>${label}</div>`).join('')}</div>
            <h3>${headline}</h3>
            <div class="sp-paths">${r.candidates.map(candidate).join('')}</div>
            ${r.gaps.length?'<ul class="sp-gaps">'+r.gaps.map(g=>'<li>'+esc(g)+'</li>').join('')+'</ul>':''}
            ${jobs?'<h3>Planned tasks</h3><div class="sp-jobs">'+r.jobs.map(jobRow).join('')+'</div>':''}
            <details class="sp-rules"><summary>Evidence rules and expiry</summary>
            <ul>${r.instructions.map(text=>'<li>'+esc(text)+'</li>').join('')}</ul>
            <p>Inventory observed ${esc(r.placement.observedAt)} · ${r.placement.expired?'expired':'within age limit'} · ${r.placement.maxAgeMs/1000}s limit</p>
            <code>Snapshot ${esc(r.snapshotDigest)}</code></details>
            <p class="sp-note">Recheck by ${esc(r.expiresAt)} · Counts describe planned tasks. Elapsed savings are unknown.</p>`;
    }
    function show({target,report:r,examples,sampleRequests},html) {
        local={target,examples,sampleRequests};
        get('result').innerHTML=html;
        get('brief').disabled=get('export').disabled=false;
        get('refresh').disabled=false;
        get('status').textContent='';
        report=r;
        get('time').dateTime=r.expiresAt;
        get('time').textContent=new Date(r.expiresAt).toLocaleTimeString(undefined,
            {hour:'2-digit',minute:'2-digit',second:'2-digit',timeZoneName:'short'});
        get('deadline').hidden=false;
        expired();
    }
    async function checkedPlan(api,chosen) {
        const input=chosen ? {decisionIds:chosen.map(d=>d.id)} : {coverage:get('coverage').value};
        const result=await api(chosen?'probes/shared':'probes/shared-example',input);
        const {reportDigest,...body}=result.report;
        const target=result.target;
        if (body.kind!=='cloudproof.shared-probe-plan' || body.schemaVersion!==1 ||
            body.automaticExecution!==false || body.productionApproval!==false || body.automaticSync!==false ||
            body.infrastructureWrites!==false || body.advisoryOnly!==true || await window.cloudProofReconcile.hash(body)!==reportDigest ||
            (chosen ? body.candidates.length!==chosen.length || target.candidateIds.length!==chosen.length ||
                target.containers.length!==chosen.length || chosen.some((d,i)=>{
                    const c=body.candidates[i],meta=d.candidate.manifest.metadata;
                    return d.contentDigest!==c.decisionDigest || d.id!==c.decisionId ||
                        d.manifestDigest!==c.manifestDigest || d.snapshotDigest!==body.snapshotDigest ||
                        d.mode!==body.mode || d.policy!==body.policy || d.checkpoint!==body.checkpoint ||
                        d.environmentId!==target.environment || d.candidateId!==target.candidateIds[i] ||
                        meta.namespace!==target.namespace || meta.name!==target.workload ||
                        (d.candidate.generation?.targetContainer || null)!==target.containers[i] ||
                        d.overall!==c.verdict || ['placement','rollout','latency','errors'].some(k=>d.verdicts[k].status!==c[k]);
                }) : body.source!=='fixture'))
            throw Error('Plan identity mismatch. Evaluate the candidates again.');
        return result;
    }
    async function load(recheck=false) {
        reset(recheck?'Rechecking the saved comparison…':'Checking candidate identities and evidence windows…');
        const ticket=epoch,{api,rows}=session;
        const active=()=>epoch===ticket && dialog.open;
        const checked=rows?.map((_,i)=>get('choice-'+i).checked);
        if (checked && !checked.includes(true)) {
            reset('Select at least one candidate.');
            get('refresh').disabled=true;
            return;
        }
        if (session.paused && !recheck) return recover('Recheck the comparison to plan this selection.');
        get('refresh').disabled=true;
        try {
            const update=recheck ? await session.recheckComparison(rows,active) : null;
            if (!active()) return;
            const chosen=(update?.rows || rows)?.filter((_,i)=>checked[i]);
            const result=await checkedPlan(api,chosen);
            if (!active()) return;
            // The current workspace decision might be unchecked. Revalidate the full
            // matrix together as well, without adding excluded rows to the export.
            const batch=update && chosen.length!==update.rows.length ? await checkedPlan(api,update.rows) : result;
            if (!active()) return;
            const html=renderPlan(result.target,result.report);
            if (!validWindow(result.report) || !validWindow(batch.report))
                return recover('The plan expired or the clock changed. Check the time and try again.');
            if (update) {
                update.apply();
                session.rows=update.rows;
                session.paused=false;
            }
            show(result,html);
            if (update && report) summarize(rows,report);
        } catch(error) {
            if (!active()) return;
            recover(error.message);
        }
        if (recheck && !document.querySelector('#ps-dialog[open]')) get('status').focus();
    }
    window.openSharedPlan=options=>{
        reset();
        session=options;
        const rows=session.rows;
        get('label').textContent=rows?'READ ONLY · CANDIDATE COMPARISON':'SYNTHETIC PAYMENTS DEMO · OFFLINE';
        get('options').innerHTML=rows ? rows.map((d,i)=>
            `<label><input type="checkbox" checked id="sp-choice-${i}"> ${esc(d.candidateId)}</label>`).join('') :
            '<label for="sp-coverage">Inventory scenario</label><select id="sp-coverage"><option value="limited">Partial · missing global reservations</option><option value="complete">Complete · synthetic inventory</option><option value="constrained">Capacity shortfall · cordoned node</option></select>';
        get('import').hidden=!!rows;
        get('refresh').textContent=rows?'Recheck comparison':'Rebuild plan';
        dialog.showModal();
        dialog.scrollTop=0;
        load();
    };
    get('result').addEventListener('click',event=>{
        const handoff=event.target.closest('[data-handoff]');
        if (handoff && !expired()) {
            const index=Number(handoff.dataset.handoff);
            const binding={...report.candidates[index],snapshotDigest:report.snapshotDigest};
            if (session.rows) return session.openHandoff(session.rows.find(d=>d.id===binding.decisionId));
            return window.openEvidenceHandoff({sample:local.sampleRequests[index],binding,candidateId:local.target.candidateIds[index]});
        }
        const button=event.target.closest('[data-placement]');
        if (!button || expired()) return;
        const index=Number(button.dataset.placement);
        const binding={...report.candidates[index],snapshotDigest:report.snapshotDigest};
        window.openPlacementReview({api:session.api,binding,candidateId:local.target.candidateIds[index],
            example:session.rows?null:local.examples?.[index]});
    });
    get('options').addEventListener('change',()=>load());
    get('refresh').addEventListener('click',()=>load(!!session.rows));
    document.addEventListener('visibilitychange',()=>{if (!document.hidden) expired();});
    window.addEventListener('focus',expired);
    get('close').addEventListener('click',()=>dialog.close());
    for (const id of ['import','replace']) get(id).addEventListener('click',()=>{
        const connect=session.connect;
        dialog.close();
        connect();
    });
    dialog.addEventListener('close',()=>{
        if (dialog.open) return;
        reset();
        get('options').textContent='';
        session=null;
    });
    get('brief').addEventListener('click',()=>{
        if (!expired()) window.openChangeBrief(report);
    });
    get('export').addEventListener('click',()=>{
        if (expired()) return;
        const link=document.createElement('a');
        const url=URL.createObjectURL(new Blob([JSON.stringify(report,null,2)+'\n'],{type:'application/json'}));
        link.href=url;
        link.download='cloudproof-shared-probe-plan.json';
        link.click();
        setTimeout(()=>URL.revokeObjectURL(url),1000);
    });
})();
