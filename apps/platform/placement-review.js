'use strict';

(function install() {
    const get=id=>document.getElementById('pl-'+id);
    const dialog=get('dialog');
    const esc=value=>String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
    const labels={cpu:'CPU capacity',memory:'Memory capacity','pod-slots':'Pod count limit',
        selector:'Node selector',taints:'Taints',ready:'Readiness',schedulable:'Cordon'};
    const reasons={selector:'Selector mismatch',taints:'Untolerated taint',ready:'Not ready',schedulable:'Cordoned'};
    const bytes=n=>n%1048576===0?n/1048576+' MiB':n.toLocaleString()+' B';
    const pageSize=6;
    let current,epoch=0,page=0,timer;

    function reset(note='') {
        epoch++;
        clearTimeout(timer);
        current=null;
        page=0;
        get('export').disabled=true;
        get('results').hidden=true;
        get('filter').value='all';
        for (const id of ['main','nodes','trials','range']) get(id).textContent='';
        get('status').textContent=note;
    }
    function expired() {
        if (!current) return true;
        const r=current.report;
        if (!r.expiresAt) return false;
        const left=Date.parse(r.expiresAt)-Date.now();
        if (left>0 && Date.parse(r.reviewedAt)<=Date.now()+30000) {
            clearTimeout(timer);
            timer=setTimeout(expired,left);
            return false;
        }
        reset('Placement evidence expired or the clock changed. Refresh inventory and evaluate again.');
        return true;
    }
    function breakdown() {
        if (expired()) return;
        const {report:r,nodeNames}=current;
        const filter=get('filter').value;
        const rows=r.nodes.filter(n=>filter==='all' || (filter==='eligible' && !n.excludedBy.length) ||
            (filter==='excluded' && n.excludedBy.length) || (filter==='allocated' && n.allocated>0));
        const start=page*pageSize;
        get('pages').hidden=rows.length<=pageSize;
        get('prev').disabled=page===0;
        get('next').disabled=start+pageSize>=rows.length;
        get('range').textContent=(start+1)+'–'+Math.min(start+pageSize,rows.length)+' of '+rows.length;
        get('nodes').innerHTML=rows.length ? rows.slice(start,start+pageSize).map(n=>{
            const d=n.deficits, free=n.remaining;
            const short=d?[d.cpuM && d.cpuM+'m CPU',d.memoryBytes && bytes(d.memoryBytes)+' memory',
                d.podSlots && '1 pod slot'].filter(Boolean).join(' · '):'';
            const line=free ? `Remaining · ${free.cpuM}m CPU · ${bytes(free.memoryBytes)} · ${free.podSlots} pod slots` :
                'Excluded · '+n.excludedBy.map(k=>reasons[k]).join(' · ');
            return `<div class="pl-node"><div><b>${esc(nodeNames[n.index])}</b><p>${esc(line)}</p>
                ${n.released?'<small>Includes one modeled release before replacement.</small>':''}</div>
                <div>${short?'<strong>Short by '+esc(short)+'</strong>':''}
                <span>${free?n.allocated+' assigned':'Outside eligible capacity'}</span></div></div>`;
        }).join(''):'<p>No nodes in this group.</p>';
    }
    function show(value,candidateId) {
        current=value;
        const r=value.report, failed=r.status==='Fail',closed=r.requiredPods===null;
        const title=closed?'Placement unresolved':failed?'Pod '+r.firstUnplaced+' of '+r.requiredPods+' cannot fit':'The first wave fits';
        const stamp=r.historical?'Historical replay':r.source==='fixture'?'Synthetic fixture':'Last observed inventory';
        get('label').textContent=stamp.toUpperCase()+' · '+candidateId;
        get('status').textContent='';
        const fit=r.trials.filter(t=>t.status==='Pass');
        const valid=r.trials.every(t=>t.status!=='Inconclusive');
        const summary=fit.length?'The wave fits when the model ignores '+fit.map(t=>labels[t.constraint].toLowerCase()).join(' or ')+'.':
            valid?'No single relaxation lets the wave fit. Check combined limits and per-node capacity.':
                'No individual test established a fit. Some alternatives lack capacity evidence.';
        get('main').innerHTML=`<div class="pl-summary"><div><strong>${esc(title)}</strong>
            <span>Placement · ${esc(r.status)} &nbsp; / &nbsp; Overall · ${esc(r.overall)}</span></div>
            ${closed?'<ul>'+r.gaps.map(g=>'<li>'+esc(g)+'</li>').join('')+'</ul>':
            `<p>${r.allocatedPods} of ${r.requiredPods} assigned · Per pod request of ${r.requestCpuM}m CPU and ${bytes(r.requestMemoryBytes)} memory</p>
            <p>${r.nodes.filter(n=>!n.excludedBy.length).length} of ${r.nodes.length} nodes eligible. ${failed?'Each shortage is for the next pod on that node.':'Placement checks requests, independent of CPU limits.'}</p>`}
            <small>Observed ${esc(r.observedAt)}${r.expiresAt?' · Recheck by '+esc(r.expiresAt):''}</small></div>`;
        if (!closed) {
            get('results').hidden=false;
            if (failed) get('trials').innerHTML=`<h3>Ignore one constraint at a time</h3><p>${esc(summary)}</p>
                <div class="pl-grid">${r.trials.map(t=>`<div class="${t.status==='Pass'?'pl-fit':''}">
                    <b>${esc(labels[t.constraint])}</b><span>${t.status==='Inconclusive'?'Unresolved':
                        (t.status==='Pass'?'Fits':'Still short')+' · '+t.allocatedPods+'/'+r.requiredPods}</span></div>`).join('')}</div>
                <p>Each test starts from the same snapshot. These are diagnostic comparisons. Keep scheduling and safety controls in place.</p>`;
            breakdown();
        }
        get('export').disabled=expired();
    }
    window.openPlacementReview=async ({api,binding,candidateId,example})=>{
        reset('Rechecking the saved placement verdict…');
        const ticket=epoch;
        get('label').textContent='FIRST WAVE · READ ONLY';
        dialog.showModal();
        dialog.scrollTop=0;
        try {
            const result=example || await api('decision/placement',{decisionId:binding.decisionId});
            const {reportDigest,...r}=result.report;
            if (r.kind!=='cloudproof.placement-review' || r.schemaVersion!==1 ||
                r.automaticExecution!==false || r.productionApproval!==false || r.automaticSync!==false ||
                r.infrastructureWrites!==false || await window.cloudProofReconcile.hash(r)!==reportDigest ||
                ['decisionId','decisionDigest','snapshotDigest','manifestDigest'].some(k=>r[k]!==binding[k]) ||
                result.nodeNames.length!==r.nodes.length || (example && r.source!=='fixture'))
                throw Error('Placement review identity mismatch. Evaluate again.');
            if (ticket===epoch && dialog.open) show(result,candidateId);
        } catch(error) {
            if (ticket===epoch) reset(error.message);
        }
    };
    get('filter').addEventListener('change',()=>{ page=0; breakdown(); });
    get('prev').addEventListener('click',()=>{ page--; breakdown(); });
    get('next').addEventListener('click',()=>{ page++; breakdown(); });
    get('close').addEventListener('click',()=>dialog.close());
    dialog.addEventListener('close',()=>{ if (!dialog.open) reset(); });
    get('export').addEventListener('click',()=>{
        if (expired()) return;
        const link=document.createElement('a');
        const url=URL.createObjectURL(new Blob([JSON.stringify(current.report,null,2)+'\n'],{type:'application/json'}));
        link.href=url;
        link.download='cloudproof-placement-review.json';
        link.click();
        setTimeout(()=>URL.revokeObjectURL(url),1000);
    });
})();
