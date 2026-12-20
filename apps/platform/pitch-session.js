'use strict';

// The pitch server is local. Its absolute deadline advances only on a real
// request. Merely watching, moving the mouse or hiding the page never renews it.
(function install() {
    const get=id=>document.getElementById('ps-'+id);
    const warning=2*60*1000;
    const readDeadline=response=>Number(response.headers.get('X-CloudProof-Expires-At'));

    // A fresh document prevents stale closures, timers or a late API response
    // from restoring the previous customer's workspace after ending the demo.
    window.pitchLanding=reason=>{
        const messages={
            ended:['Demo ended','This page has no active session. Start a new demo for the next review.'],
            expired:['Session expired','This session is no longer available. Start a new demo and select your files again.'],
            invalid:['Demo checks unavailable','The startup receipt could not be verified. Restart the local pitch server from one matching checkout before importing files.'],
            full:['All demo sessions are in use','End an unused demo or wait for an idle session to expire, then try again.']
        };
        if (!Object.hasOwn(messages,reason)) return false;
        const [title,description]=messages[reason];
        // A capacity error can occur at the demo URL itself. Give the retry
        // link a distinct destination so it always requests a new bootstrap.
        if (reason==='full' || reason==='invalid') window.history.replaceState(null,'',window.location.pathname+'?demo='+reason);
        document.body.classList.add('ps-finished');
        document.title='CloudProof · '+title;
        get('finish-title').textContent=title;
        get('reason').textContent=description;
        get('finish').hidden=false;
        get('finish-title').focus();
        return true;
    };

    window.verifyPitchReadiness=async data=>{
        const {pitchReadiness:r,implementation,archive,capabilities}=data;
        const sha=x=>typeof x==='string' && /^[a-f0-9]{64}$/.test(x);
        if (!r || r.kind!=='cloudproof.pitch-readiness' || r.schemaVersion!==1 || r.ok!==true ||
            !Number.isSafeInteger(r.assetCount) || r.assetCount<1 || !sha(r.assetDigest) ||
            !sha(r.sourceDigest) || !sha(r.archiveDigest) || !sha(r.reportDigest) ||
            !Number.isFinite(Date.parse(r.checkedAt)) || new Date(r.checkedAt).toISOString()!==r.checkedAt ||
            r.sourceDigest!==implementation?.sourceDigest || r.archiveDigest!==archive?.contentDigest ||
            capabilities?.connectedInventory!=='disabled' || capabilities?.providerWrites!=='absent' ||
            capabilities?.automaticArgoSync!=='absent' || capabilities?.archive!=='verified-retained-evidence') return false;
        // Only the public fields below may reach a downloadable receipt.
        const body={kind:r.kind,schemaVersion:1,ok:true,checkedAt:r.checkedAt,assetCount:r.assetCount,
            assetDigest:r.assetDigest,sourceDigest:r.sourceDigest,archiveDigest:r.archiveDigest,
            checks:{limited:true,complete:true,constrained:true},liveCollection:false,persistence:false,
            infrastructureWrites:false,automaticExecution:false,productionApproval:false};
        const {reportDigest,...input}=r;
        const hash=window.cloudProofReconcile.hash;
        if (await hash(body)!==reportDigest || await hash(input)!==reportDigest) return false;
        get('build').textContent=r.assetCount+' interface files · Source '+r.sourceDigest.slice(0,12)+' · Checked '+r.checkedAt;
        get('receipt').onclick=()=>{
            const text=JSON.stringify({...body,reportDigest},null,2)+'\n';
            const url=URL.createObjectURL(new Blob([text],{type:'application/json'}));
            const a=document.createElement('a');
            a.href=url;
            a.download='cloudproof-startup-'+reportDigest.slice(0,12)+'.json';
            a.click();
            setTimeout(()=>URL.revokeObjectURL(url),1000);
        };
        get('checks').hidden=false;
        return true;
    };

    window.startPitchSession=({session,response,stop})=>{
        const dialog=get('dialog');
        let deadline=readDeadline(response),timer,ending=false,disposed=false,pending=false,waiting=[];
        const headers={'X-CloudProof-Session':session};
        const status=message=>{get('status').textContent=message;};
        const release=()=>{ for (const done of waiting.splice(0)) done(); };
        const fields=()=>document.querySelectorAll('textarea, input[type="file"], input[type="text"], input:not([type])');
        const clear=()=>{
            stop();
            for (const field of fields()) field.value='';
            document.getElementById('application').hidden=true;
            document.body.classList.add('ps-covered');
        };
        function cover() {
            if (dialog.open || disposed) return;
            stop();
            dialog.showModal();
            document.body.classList.add('ps-covered');
            get('heading').focus();
        }
        function finish(reason) {
            if (disposed) return;
            disposed=true;
            clearTimeout(timer);
            clear();
            release();
            window.location.replace('./?demo='+reason);
        }
        async function command(action) {
            const controller=new AbortController();
            const timeout=setTimeout(()=>controller.abort(),8000);
            try {
                return await fetch('/api/v2/session/'+action,{
                    method:'POST',headers,signal:controller.signal,cache:'no-store',redirect:'error'
                });
            } finally { clearTimeout(timeout); }
        }
        async function end(expired=false) {
            if (disposed || pending && ending) return;
            clearTimeout(timer);
            ending=pending=true;
            cover();
            clear();
            release();
            get('resume').hidden=get('help').hidden=true;
            get('end').disabled=true;
            get('heading').textContent=expired?'Session timed out':'Ending demo';
            get('explain').textContent='The workspace is hidden. Confirming closure with the local service…';
            get('time').textContent='';
            status('');
            try {
                const reply=await command('end');
                if (reply.status===410 || reply.status===204) {
                    finish(expired || reply.status===410?'expired':'ended');
                    return;
                }
            } catch { /* A lost response does not establish whether the server released its session. */ }
            pending=false;
            get('heading').textContent='Closure unconfirmed';
            get('explain').textContent='The workspace will stay hidden. The service may retain this session until its idle timeout. Retry or close the tab.';
            get('end').textContent='Retry closing';
            get('end').disabled=false;
            get('end').focus();
            status('The local service did not confirm closure.');
        }
        function tick() {
            clearTimeout(timer);
            if (ending || disposed) return;
            const left=deadline-Date.now();
            if (!Number.isFinite(left) || left<=0 || left>30*60*1000+30000) {
                end(true);
                return;
            }
            if (left<=warning) cover();
            const urgent=left<=warning;
            get('heading').textContent=urgent?'Session ending soon':'Demo hidden';
            get('time').textContent=urgent?
                'Closes in '+Math.ceil(left/1000)+' s. Resume to extend the session.':
                'Session ends at '+new Date(deadline).toLocaleTimeString()+'. Resume to extend it for 30 minutes.';
            timer=setTimeout(tick,urgent?Math.min(left,1000):left-warning);
        }
        async function resume() {
            tick();
            if (pending || disposed || ending) return;
            pending=true;
            get('resume').disabled=true;
            status('Checking this session…');
            try {
                const reply=await command('renew');
                if (disposed || ending) return;
                if (reply.status===410) return finish('expired');
                const next=readDeadline(reply);
                if (reply.status!==204 || !Number.isFinite(next) || next-Date.now()<=warning)
                    throw Error('Renewal not confirmed');
                deadline=Math.max(deadline,next);
                tick();
                if (ending) return;
                status('');
                document.body.classList.remove('ps-covered');
                dialog.close();
                release();
            } catch {
                if (!ending && !disposed) status('Could not confirm the session. Check the local service and retry, or end the demo.');
            } finally {
                if (!ending) {
                    pending=false;
                    get('resume').disabled=false;
                }
            }
        }
        for (const field of fields()) {
            field.setAttribute('autocomplete','off');
            field.value='';
        }
        document.body.classList.add('ps-active');
        for (const button of document.querySelectorAll('.ps-hide')) {
            button.hidden=false;
            button.addEventListener('click',cover);
        }
        get('resume').onclick=resume;
        get('end').onclick=()=>end();
        dialog.addEventListener('cancel',event=>event.preventDefault());
        document.addEventListener('keydown',event=>{
            if (event.altKey && event.shiftKey && event.code==='KeyH') {
                event.preventDefault();
                cover();
            }
        },true);
        document.addEventListener('visibilitychange',tick);
        window.addEventListener('focus',tick);
        window.addEventListener('pagehide',()=>{
            clearTimeout(timer);
            clear();
            if (!disposed) {
                disposed=true;
                release();
                fetch('/api/v2/session/end',{method:'POST',headers,keepalive:true}).catch(()=>{});
            }
        },{once:true});
        window.addEventListener('pageshow',event=>{ if (event.persisted) window.location.reload(); });
        tick();
        return {
            observe(reply) {
                if (disposed || ending) throw Error('The demo has ended.');
                if (reply.status===410) {
                    finish('expired');
                    throw Error('Session expired.');
                }
                const next=readDeadline(reply);
                if (next>deadline) deadline=next;
                tick();
            },
            async visible() {
                tick();
                if (dialog.open && !ending && !disposed) await new Promise(resolve=>waiting.push(resolve));
                if (disposed || ending) throw Error('The demo has ended.');
            }
        };
    };
})();
