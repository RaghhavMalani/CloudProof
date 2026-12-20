'use strict';

(function install({compare}) {
    const dialog = document.getElementById('render-dialog');
    const get = id => document.getElementById('rd-'+id);
    const fields = ['before','after','revision','environment','revert','reader'];
    const controls = ['check','example','drift'];
    const esc = v => String(v).replace(/[&<>"']/g,k=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[k]));
    const labels = {baseline:'Baseline drift', proposed:'Proposed drift', extra:'Unplanned edits'};
    const guide=get('guide').textContent, privacy=get('privacy').textContent;
    const outcomes={retained:'Still at current value',diverged:'Different from both versions',introduced:'New in rollback',restored:'Restored to baseline'};
    let bundle, report, epoch=0, rollback=false, timer;

    function invalidate() {
        epoch++;
        clearTimeout(timer);
        get('evidence').hidden=true;
        report=null;
        get('output').hidden=true;
        for(const id of ['status','result','edits','groups','evidence']) get(id).textContent='';
        for(const id of controls) get(id).disabled=false;
    }
    function clear() {
        invalidate();
        for(const id of fields) get(id).value='';
        dialog.scrollTop=0;
    }

    function showRollback(result) {
        const r=result.report, deps=r.dependencies, proof=r.evidence;
        const {restored,retained,diverged,introduced}=r.counts;
        get('result').className=r.remaining || r.forwardStatus==='Drift detected'?'rd-conflict':'rd-partial';
        get('result').innerHTML=`<div><strong>${r.status}</strong><span>Runtime safety · ${r.safety}</span></div>
            <p>Baseline and current vs. decision · ${r.forwardStatus}${r.resourceProjectionOnly?' · Only projected fields were evaluated.':''}</p>
            <div class="rd-counts">${[[restored,'Restored'],[retained,'Retained'],[diverged,'Third value'],[introduced,'New edits']].map(([n,label],i)=>
                `<span><b class="${i && n?'rd-bad':''}">${n}</b> ${label}</span>`).join('')}</div>`;
        const age=proof.ageMs===null?'':` · ${proof.ageMs.toLocaleString()} ms old at review · ${proof.maxAgeMs/1000} s limit`;
        const sorted=result.paths.slice().sort((a,b)=>Number(quiet(a))-Number(quiet(b)));
        function quiet(p) { return !p.mutable && ['restored','unchanged'].includes(p.state); }
        const collateral=result.unreviewed;
        const warning=collateral.length ? `<details open><summary class="rd-bad">Unreviewed changes undone · ${collateral.length}</summary>
            <p>Check for unrelated hotfixes before reverting these fields.</p>
            ${collateral.slice(0,40).map(path=>'<code>'+esc(path)+'</code>').join('')}</details>` : '';
        get('evidence').innerHTML=`${warning}<div><b>${proof.status}</b>${proof.mode?' · '+proof.mode:''}${age}
            <p>${proof.gaps.join(' · ') || (proof.expiresAt?'Read age exceeds limit at '+proof.expiresAt+' · Projection only.':
                'To check the current render, use Inspect and export inventory advisory in Fleet.')}</p></div>
            <details ${deps.changed || deps.unpinned?'open':''}><summary>Dependency references · ${deps.changed} differ from baseline · ${deps.unpinned} unpinned image${deps.unpinned===1?'':'s'}</summary>
            ${sorted.slice(0,40).map(p=>`<div class="rd-ref"><span class="${quiet(p)?'':'rd-bad'}">${p.type} · ${p.state}${p.mutable?' · unpinned':''}</span><code>${esc(p.path)}</code></div>`).join('')}
            ${sorted.length>40?'<p>First 40 references shown.</p>':''}</details>
            <p>Matching names cannot establish the contents of mounted data, secrets or image tags.</p>
            <details><summary>Follow-up checks · ${r.checks.length}</summary>
            <ul>${r.checks.map(check=>'<li>'+esc(check)+'</li>').join('')}</ul></details>`;
        get('evidence').hidden=false;
    }
    function expire() {
        if (!report?.evidence?.expiresAt) return false;
        const left=Date.parse(report.evidence.expiresAt)-Date.now();
        if (left>0 && Date.now()>=Date.parse(report.reviewedAt)) {
            clearTimeout(timer);
            timer=setTimeout(expire,left);
            return false;
        }
        invalidate();
        get('status').textContent='Observation time changed or expired. Compare again with current evidence.';
        return true;
    }
    function showForward(result) {
        const r=result.report;
        const matched=r.edits.filter(edit=>edit.matched).length;
        const partial=r.resourceProjectionOnly;
        get('result').className=r.status==='Drift detected'?'rd-conflict':partial?'rd-partial':'rd-match';
        get('result').innerHTML=`<div><strong>${esc(r.status)}</strong><span>${matched} of ${r.edits.length} reviewed edits reproduced</span></div>
            <p>${partial?'Inventory covered only projected fields. Unchanged application settings remain unverified.':'Compared the entire retained baseline and candidate.'}
            Target · ${esc(r.destination)} · Git revision ${r.declaredGitRevision?'declared only':'unspecified'}</p>`;
        get('edits').innerHTML=r.edits.map(edit=>{
            const change=bundle.exactChanges.find(c=>c.path===edit.path);
            const display = v => ['string','number'].includes(typeof v) ? esc(v) : '—';
            return `<div><code>${esc(edit.path)}</code><span>${display(change.before)} → ${display(change.after)}</span>
                <b class="${edit.matched?'rd-ok':'rd-bad'}">${edit.matched?'Matched':'Mismatch'}</b></div>`;
        }).join('');
    }
    function show(result) {
        if (rollback) showRollback(result);
        else showForward(result);
        get('groups').innerHTML=Object.entries(result.groups).map(([name,paths])=>
            `<details ${paths.length && name!=='restored'?'open':''}><summary>${(rollback?outcomes:labels)[name]} · ${paths.length}</summary>
             ${paths.length?paths.slice(0,40).map(p=>'<code>'+esc(p)+'</code>').join(''):'<p>No differences in scope.</p>'}
             ${paths.length>40?'<p>First 40 paths shown. The report counts all differences.</p>':''}</details>`).join('');
        get('output').hidden=false;
        report=result.report;
        if (!expire() && rollback && window.innerWidth<=620) get('status').scrollIntoView({block:'start'});
    }
    async function read(side) {
        const file=get(side).files[0];
        if (side==='reader') {
            if (!file) return null;
            if (!file.size || file.size>12582912) throw Error('Choose a nonempty inventory advisory up to 12 MiB.');
        } else if (!file || !file.size || file.size>2097152) throw Error(rollback?'Choose three Deployment files, up to 2 MiB each.':'Choose both JSON files, up to 2 MiB each.');
        try { return new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer()); }
        catch { throw Error('Cannot read one of the files as UTF-8.'); }
    }
    async function review(mode) {
        invalidate();
        const ticket=epoch, active=bundle;
        const example=mode!=='check';
        get('status').textContent=rollback?'Checking rollback locally…':'Checking the two renders locally…';
        for(const id of controls) get(id).disabled=true;
        try {
            let before, after, revert, observation;
            if (example) {
                if (active.decision.candidate.applicability.resourceProjectionOnly) return;
                before=JSON.stringify(active.decision.candidate.baselineManifest);
                const proposed=structuredClone(active.candidateManifest);
                if (rollback) {
                    const target=structuredClone(active.decision.candidate.baselineManifest);
                    if (mode==='drift') {
                        const pod=target.spec.template.spec;
                        pod.containers[0].image='example.invalid/changed:demo';
                        const config=pod.volumes?.find(v=>v.configMap)?.configMap;
                        if (config) config.name='example-changed-config';
                    }
                    revert=JSON.stringify(target);
                } else if (mode==='drift') proposed.spec.template.spec.containers[0].image='example.invalid/unreviewed:demo';
                after=JSON.stringify(proposed);
            } else {
                [before,after,revert,observation]=await Promise.all((rollback?['before','after','revert','reader']:['before','after']).map(read));
            }
            if (ticket!==epoch) return;
            const result=rollback ? await window.cloudProofRollback.review(active,before,after,revert,{example,observation}) : await compare(active,before,after,example?{example:true}:{
                revision:get('revision').value.trim(),environment:get('environment').value.trim()
            });
            if(ticket!==epoch) return;
            get('status').textContent=example && rollback ? 'Simulation using the recorded pair. All file inputs were ignored.' : example ? (mode==='drift'?'Simulated image change.':'Recorded example.')+' File inputs and target fields were ignored.' :
                'Local files compared. The original verdict is unchanged.';
            show(result);
        } catch(error) {
            if(ticket===epoch) {
                invalidate();
                get('status').textContent=error instanceof TypeError ? 'Unsupported manifest structure. Check the files.' : error.message;
            }
        } finally {
            if(ticket===epoch) for(const id of controls) get(id).disabled=false;
        }
    }
    for(const id of controls) get(id).addEventListener('click',()=>review(id));
    for(const id of fields) get(id).addEventListener(get(id).type==='file'?'change':'input',invalidate);
    get('clear').addEventListener('click',clear);
    get('close').addEventListener('click',()=>dialog.close());
    dialog.addEventListener('close',()=>{ clear(); get('bound').textContent=''; bundle=null; });
    get('export').addEventListener('click',()=>{
        if(!report || expire()) return;
        const url=URL.createObjectURL(new Blob([JSON.stringify(report,null,2)+'\n'],{type:'application/json'}));
        const link=document.createElement('a');
        link.href=url;
        link.download=rollback?'cloudproof-rollback-review.json':'cloudproof-render-review.json';
        link.click();
        setTimeout(()=>URL.revokeObjectURL(url),1000);
    });
    window.openRenderReview = (value,isRollback=false) => {
        clear();
        bundle=value;
        rollback=isRollback;
        get('title').textContent=rollback?'Rollback evidence review':'Rendered change review';
        get('close').setAttribute('aria-label','Close '+get('title').textContent.toLowerCase());
        get('guide').textContent=rollback?
            'Select three rendered Deployment JSON files (2 MiB each). Add a CloudProof inventory advisory (12 MiB) to check the current projection. Files stay in this browser. Exclude credentials.':
            guide;
        get('privacy').textContent=rollback?'Includes digests, counts and evidence status. Keep private.':privacy;
        get('after-label').textContent=rollback?'Current render':'Proposed render';
        get('example').textContent=rollback?'Try exact revert':'Try recorded pair';
        get('drift').textContent=rollback?'Simulate partial revert':'Simulate image drift';
        for(const id of ['revert','reader']) get(id).parentElement.hidden=!rollback;
        for(const id of ['revision','environment']) get(id).parentElement.hidden=rollback;
        const d=bundle.decision;
        const partial=d.candidate.applicability.resourceProjectionOnly;
        get('example').hidden=get('drift').hidden=partial;
        get('bound').innerHTML=`<strong>${esc(d.candidateId)}</strong> · ${esc(d.overall)} · ${esc(d.mode)} · ${partial?'Resource projection only':'Full retained manifest'}
            <code>${esc(d.environmentId)} / ${esc(bundle.destination.namespace)} / ${esc(bundle.destination.workload)}</code>`;
        dialog.showModal();
    };
})(window.cloudProofRenderReview);
