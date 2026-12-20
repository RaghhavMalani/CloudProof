'use strict';

(function install() {
    const get=id=>document.getElementById('eh-'+id);
    const dialog=get('dialog');
    const hash=obj=>window.cloudProofReconcile.hash(obj);
    const note=text=>{ get('status').textContent=text; };
    const assert=(ok,message)=>{ if (!ok) throw Error(message); };
    let session,request,checked,timer,epoch=0;
    function line(parent,text,tag='p') {
        const el=document.createElement(tag);
        el.textContent=text;
        get(parent).append(el);
    }
    function clearCheck() {
        checked=null;
        get('summary').replaceChildren();
        get('verified').hidden=get('accept').hidden=true;
    }
    function clearRequest() {
        clearTimeout(timer);
        clearCheck();
        request=null;
        for (const id of ['setup','request','response']) get(id).hidden=true;
        for (const id of ['terms','bound']) get(id).replaceChildren();
        get('file').value=get('resume').value='';
        note('');
    }
    function busy(active,saving=false) {
        for (const el of dialog.querySelectorAll('input,button')) el.disabled=active;
        get('close').disabled=saving;
        get('check').disabled=active || !get('file').files.length;
    }
    function expired() {
        if (!request || request.status!=='Ready') return false;
        const remaining=Date.parse(request.expiresAt)-Date.now();
        if (remaining>0 && Date.parse(request.issuedAt)<=Date.now()+30000) {
            clearTimeout(timer);
            timer=setTimeout(expired,remaining);
            return false;
        }
        if (get('close').disabled) return true; // The server rechecks admission during import.
        epoch++;
        clearRequest();
        busy(false);
        note('The request expired or the clock changed. Refresh evidence and evaluate again.');
        return true;
    }
    async function read(file) {
        assert(file && file.size>0 && file.size<=11*1024*1024,'Choose a JSON file up to 11 MiB.');
        const bytes=await file.arrayBuffer();
        try {
            return window.cloudProofRenderReview.parseJson(new TextDecoder('utf-8',{fatal:true}).decode(bytes),true);
        } catch {
            throw Error('Use one UTF-8 JSON object with unique, safe keys within review limits.');
        }
    }
    function download(value,key) {
        if (!value || expired()) return;
        const a=document.createElement('a');
        const url=URL.createObjectURL(new Blob([JSON.stringify(value,null,2)],{type:'application/json'}));
        a.href=url;
        a.download=value.kind+'-'+value[key].slice(0,12)+'.json';
        a.click();
        setTimeout(()=>URL.revokeObjectURL(url),1000);
    }
    async function verifyRequest(value,binding) {
        const {requestDigest,...r}=value || {};
        assert(r.kind==='cloudproof.evidence-request' && r.schemaVersion===1 &&
            ['decisionId','decisionDigest','manifestDigest','snapshotDigest'].every(k=>r[k]===binding[k]) &&
            r.advisoryOnly===true && r.automaticExecution===false && r.infrastructureWrites===false &&
            await hash(r)===requestDigest,'Request changed or belongs to another decision.');
    }
    function show(value) {
        request=value;
        if (expired()) return;
        const {previewOnly,status,contract:c}=value;
        line('bound',session.candidateId+' · Manifest '+value.manifestDigest.slice(0,12),'strong');
        line('bound',previewOnly?'Synthetic evidence · Preview only':
            session.persistent?'Import saves private measurements to the local workspace.':
                'In memory only · Reloading this page clears access to this request.');
        if (status==='Specify terms') {
            get('setup').hidden=false;
            note('Schedule 100 to 100,000 requests per window. Allow time for three windows before inventory expiry.');
            return;
        }
        get('request').hidden=false;
        get('new').hidden=!!session.sample || !c;
        get('download').textContent=status==='Blocked'?'Export redacted gaps':'Export redacted request';
        if (status==='Blocked') {
            line('terms','Blocked · Resolve these gaps first','h3');
            value.gaps.forEach(g=>line('terms',g));
            return;
        }
        line('terms',c.scheduledRequests+' requests per window · '+c.loadProfile.requestsPerSecond+' req/s for '+c.durationSeconds+' s','h3');
        line('terms','p99 ≤ '+c.slo.latencyTargetMs+' ms · Error fraction ≤ '+c.slo.maxErrorRatio+
            ' · Two windows, three if any p99 reaches '+(c.slo.latencyTargetMs*c.nearTargetFraction)+' ms.');
        line('terms','Start at or after '+value.issuedAt+' · Return before '+value.expiresAt,'code');
        line('terms','Redaction keeps thresholds and linkable digests. Share only with the authorized collector.');
        get('response').hidden=!!session.sample;
        note(session.sample?'To try the response check, choose “Use my inventory” and import the sample JSON.':
            'Keep this session open. Resume with the exported request on this decision before expiry.');
    }
    async function prepare(contract,file) {
        const ticket=++epoch;
        const {binding,api,sample}=session;
        const {decisionId}=binding;
        clearRequest();
        busy(true);
        note('Checking decision and measurement scope…');
        try {
            let value;
            if (file) {
                const saved=await read(file);
                await verifyRequest(saved,binding);
                if (ticket!==epoch) return;
                value=await api('handoff/resume',{decisionId,requestDigest:saved.requestDigest});
                assert(value.requestDigest===saved.requestDigest,'This session returned a different request.');
            } else value=sample || await api('handoff/request',{decisionId,contract});
            await verifyRequest(value,binding);
            if (ticket!==epoch) return;
            note('');
            show(value);
        } catch (error) {
            if (ticket!==epoch) return;
            get('setup').hidden=!(contract || file);
            note(error.message);
        } finally { if (ticket===epoch) busy(false); }
    }
    async function review(save) {
        if (!request || expired() || (save && (!checked || checked.previewOnly || checked.status!=='Matched'))) return;
        const ticket=++epoch;
        const {api,imported}=session;
        const {requestDigest,decisionId}=request;
        const preview=checked;
        clearCheck();
        busy(true,save);
        note(save?'Importing the checked file…':'Checking identity, timing and request accounting…');
        try {
            const data=await read(get('file').files[0]);
            const responseDigest=await hash(data);
            if (ticket!==epoch) return;
            const payload={decisionId,requestDigest,data};
            if (save) {
                assert(responseDigest===preview.responseDigest,'File changed. Check the response again.');
                const receipt=await api('handoff/accept',{...payload,checkDigest:preview.checkDigest});
                assert(receipt.imported && receipt.checkDigest===preview.checkDigest &&
                    receipt.responseDigest===responseDigest && receipt.requestDigest===requestDigest &&
                    receipt.decisionId===decisionId,'Import status uncertain. Reopen the workload and check its evidence.');
                dialog.close();
                await imported();
                return;
            }
            const {checkDigest,...r}=await api('handoff/check',payload);
            assert(r.kind==='cloudproof.handoff-check' && r.decisionId===decisionId &&
                r.requestDigest===requestDigest && r.responseDigest===responseDigest &&
                await hash(r)===checkDigest,'Response receipt mismatch. Check the file again.');
            if (ticket!==epoch || expired()) return;
            checked={checkDigest,...r};
            line('summary',r.status+' · '+r.windowCount+' of '+r.requiredWindows+' required windows','h3');
            r.windows.forEach((w,i)=>line('summary','Window '+(i+1)+' · p99 '+w.p99Ms+' ms · '+w.errors+'/'+w.requests+' errors'+
                (w.latencyExceeded || w.errorExceeded?' · SLO exceeded':'')));
            get('verified').hidden=false;
            get('accept').hidden=r.previewOnly || r.status!=='Matched';
            note((r.violationObserved?'SLO violation observed. Keep the failure witness. ':'')+
                (r.status==='Insufficient'?'Supply the missing windows in one complete file.':
                    'Scope matched. This does not establish safety.'+(r.previewOnly?' Synthetic receipts cannot be imported.':'')));
            get('summary').scrollIntoView({block:'nearest'});
        } catch (error) {
            if (ticket===epoch) note(save?'Import unconfirmed. Check the workspace before retrying. '+error.message:error.message);
        } finally { if (ticket===epoch) { busy(false); expired(); } }
    }
    window.openEvidenceHandoff=options=>{
        session=options;
        get('form').reset();
        dialog.showModal();
        dialog.scrollTop=0;
        prepare();
    };
    dialog.addEventListener('cancel',event=>{ if (get('close').disabled) event.preventDefault(); });
    dialog.addEventListener('close',()=>{
        if (dialog.open) return;
        epoch++;
        clearRequest();
        get('form').reset();
        session=null;
    });
    get('close').onclick=()=>dialog.close();
    get('new').onclick=()=>prepare();
    get('form').onsubmit=event=>{
        event.preventDefault();
        prepare({slo:{id:get('slo').value,latencyTargetMs:get('latency').valueAsNumber,maxErrorRatio:get('errors').valueAsNumber},
            loadProfile:{id:get('load').value,type:'fixed-rate-complete-window',requestsPerSecond:get('rate').valueAsNumber},
            durationSeconds:get('duration').valueAsNumber});
    };
    get('resume').onchange=event=>{ if (event.target.files.length) prepare(undefined,event.target.files[0]); };
    get('file').onchange=()=>{ clearCheck(); busy(false); note(''); };
    get('download').onclick=()=>download(request,'requestDigest');
    get('receipt').onclick=()=>download(checked,'checkDigest');
    get('check').onclick=()=>review(false);
    get('accept').onclick=()=>review(true);
})();
