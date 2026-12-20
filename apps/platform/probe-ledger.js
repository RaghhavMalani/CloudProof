'use strict';

(function ledger() {
    const el = id => document.getElementById('cost-'+id);
    const dialog = el('dialog');
    const tabs = Array.from(dialog.querySelectorAll('[data-cost]'));
    const esc = v => String(v).replace(/[&<>"']/g,k=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[k]));
    const duration = s => !Number.isFinite(s) ? '—' : s===0 ? '0 ms' : s<.001 ?
        (s*1e6).toFixed(1)+' µs' : s<1 ? (s*1000).toFixed(2)+' ms' : s.toFixed(4)+' s';
    const metric = (label,v) => `<div><span>${label}</span><b>${esc(v)}</b></div>`;
    let current, report, source, epoch=0;
    for(let i=0;i<8;i++) {
        const id='heldout-'+Math.floor(i/2)+'-'+i%2;
        el('case').add(new Option(id,id));
    }

    function reset() {
        epoch++;
        report=null;
        el('body').hidden=true;
        el('reveal').disabled=false;
        for(const id of ['count','summary','note','rows','scope','filter']) el(id).textContent='';
    }

    function summary(r) {
        let metrics, note, extra='';
        if(r.scope==='product') {
            metrics=metric('Candidate',r.candidateId)+metric('Decision',r.decision)+metric('Plan',r.planState)+metric('Proposed',r.rows.length);
            note='No acquisitions executed by this plan. No applicable measured cost or contention record. Missing values are unknown.';
            extra=`<p>${esc(r.policy)} · ${esc(r.mode)} · ${esc(r.checkpoint)} · Decision ${esc(r.decisionId.slice(-12))}</p>`;
        } else if(r.scope==='stage-a') {
            metrics=metric('Session / budget',duration(r.elapsedSeconds)+' / '+r.budgetSeconds+' s')+
                metric('Recorded decision',r.abstained?'Abstained':r.recommendedCandidate)+
                metric('Acquisition time',duration(r.acquisitionSeconds))+metric('Training estimate',duration(r.estimateForReceiptsSeconds));
            const parts=Object.entries(r.components);
            extra=`<div class="cl-bar" aria-hidden="true">${parts.map(([,value])=>'<i style="width:'+100*value/r.elapsedSeconds+'%"></i>').join('')}</div>
                <div class="cl-key">${parts.map(([name,value])=>'<span>'+name+' · '+duration(value)+'</span>').join('')}</div>
                <p>${esc(r.family)} · ${r.counted} counted · ${r.censored} censored · ${r.unacquired} unacquired · Overrun ${duration(r.overrunSeconds)}</p>`;
            note='Host contention unknown. Totals cover the entire session. Estimates cover acquired probes only. Censored work is charged and its result withheld.';
        } else {
            metrics=metric('Reported wall time',duration(r.elapsedSeconds))+metric('Action total',duration(r.acquisitionSeconds))+
                metric('Runner status',r.runnerStatus)+metric('Formal decision',r.decision);
            note=r.contention.flags.length ? 'Contention and timing flags · '+r.contention.flags.join(' · ') :
                'No flags reported. Host monitoring was not independently verified.';
        }
        el('summary').innerHTML=`<div class="cl-metrics">${metrics}</div>${extra}<p class="cl-alert">${esc(note)}</p>`;
        el('scope').textContent=r.explanation+' No independent validation, efficiency claim or approval.';
    }

    function renderRows() {
        if(!report) return;
        const filter=el('filter').value;
        const rows=report.rows.filter(r=>filter==='all'||r.probe===filter);
        const costs=rows.filter(r=>Number.isFinite(r.acquisitionSeconds));
        el('count').textContent=rows.length+' of '+report.rows.length+' actions'+(costs.length?' · '+duration(costs.reduce((t,r)=>t+r.acquisitionSeconds,0))+' acquired':'');
        const head=['Order / probe','Candidate','Estimate','Acquired','State'];
        el('rows').innerHTML=rows.length ? '<div class="cl-row cl-header">'+head.map(t=>'<span>'+t+'</span>').join('')+'</div>'+
            rows.map(r=>{
                const state=r.selected?'Proposed first':r.state;
                const values=['#'+(r.index+1)+' · '+r.probe,r.candidateId,duration(r.estimateSeconds),duration(r.acquisitionSeconds),state];
                const details=report.scope==='stage-a' ?
                    [['Outcome',r.outcome ?? 'Withheld or absent'],['Nested runtime',duration(r.runtimeSeconds)],['Spent at receipt',duration(r.spentSeconds)],
                     ['Observations before',r.observedBefore],['Selected',r.selectedAt],['Received',r.receivedAt],['Selection SHA-256',r.selectionSha256],['Receipt SHA-256',r.receiptSha256]] :
                    report.scope==='product' ? [['Reason',r.reason],['Execution scope',r.executionScope],['Probe ID',r.probeId]] :
                    [['Family',r.family],['Rate',r.rateRps+' requests/s'],['Step',r.tag],['Sample p99',duration(r.observedP99Ms===null?null:r.observedP99Ms/1000)],['Max dispatch lag',duration(r.maxDispatchLagMs===null?null:r.maxDispatchLagMs/1000)],['Listed receipt SHA-256',r.receiptSha256]];
                return `<details><summary class="cl-row">${values.map((v,i)=>'<span data-label="'+head[i]+'">'+esc(v)+'</span>').join('')}</summary>
                    <dl>${details.map(([label,v])=>'<dt>'+label+'</dt><dd>'+esc(v??'—')+'</dd>').join('')}</dl></details>`;
            }).join('') : '<p>No probes proposed in this scope. See the plan explanation below.</p>';
    }
    async function load(task) {
        reset();
        const id=epoch;
        el('note').textContent='Checking ledger evidence…';
        el('reveal').disabled=true;
        try {
            const value=await task();
            if(id!==epoch) return;
            if(value.scope!==source || value.acquisitionExecuted!==false ||
                (source==='product' && (value.decisionId!==current.decision.id || value.decisionDigest!==current.decision.contentDigest)) ||
                (source==='stage-a' && (value.policy!==el('policy').value || value.caseId!==el('case').value || value.budgetSeconds!==Number(el('budget').value))))
                throw Error('Ledger scope changed. Reopen the source.');
            report=value;
            el('filter').add(new Option('All types','all'));
            for(const type of new Set(value.rows.map(r=>r.probe))) el('filter').add(new Option(type,type));
            summary(value);
            renderRows();
            el('body').hidden=false;
            el('note').textContent='';
        } catch(error) {
            if(id!==epoch) return;
            reset();
            el('note').textContent=source==='pilot-summary' ? 'Cannot verify this file set. Select the three original P06-B v1 summary files.' : error.message;
        } finally {
            if(id===epoch) el('reveal').disabled=false;
        }
    }
    function select(mode) {
        reset();
        source=mode;
        for(const tab of tabs) tab.setAttribute('aria-pressed',String(tab.dataset.cost===mode));
        el('archive').hidden=mode!=='stage-a';
        el('pilot').hidden=mode!=='pilot-summary';
        el('files').value='';
        if(mode==='product') {
            if(current.decision) load(()=>current.api('probes/ledger',{decisionId:current.decision.id}));
            else el('note').textContent='Evaluate a candidate for a bound plan or open a separate recorded session.';
        }
    }
    for(const tab of tabs) tab.addEventListener('click',()=>select(tab.dataset.cost));
    for(const id of ['case','budget','policy']) el(id).addEventListener('change',reset);
    el('filter').addEventListener('change',renderRows);
    el('files').addEventListener('change',()=>load(()=>window.cloudProofPilotCosts.parse(Array.from(el('files').files))));
    el('reveal').addEventListener('click',()=>load(()=>current.api('probes/ledger',{
        policy:el('policy').value,caseId:el('case').value,budgetSeconds:Number(el('budget').value),reveal:true
    })));
    el('export').addEventListener('click',()=>{
        if(!report) return;
        const url=URL.createObjectURL(new Blob([JSON.stringify(report,null,2)+'\n'],{type:'application/json'}));
        const link=document.createElement('a');
        link.href=url;
        link.download='cloudproof-probe-ledger-'+source+'.json';
        link.click();
        setTimeout(()=>URL.revokeObjectURL(url),1000);
    });
    el('close').addEventListener('click',()=>dialog.close());
    dialog.addEventListener('close',()=>{ reset(); current=null; el('files').value=''; });
    window.openProbeLedger = options => {
        current=options;
        el('policy').value='B5';
        el('case').value='heldout-2-1';
        el('budget').value='1.029';
        dialog.showModal();
        dialog.scrollTop=0;
        select('product');
    };
})();
