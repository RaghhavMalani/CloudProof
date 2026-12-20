'use strict';

(function install() {
    const limit=12*1024*1024;
    const sizeMessage='Choose one nonempty UTF-8 JSON file up to 12 MiB.';
    function parse(text) {
        if (!text.trim() || new Blob([text]).size>limit) throw Error(sizeMessage);
        let value;
        try { value=window.cloudProofRenderReview.parseJson(text,true); }
        catch { throw Error('Enter valid snapshot JSON with unique, safe keys and bounded nesting. Nothing was sent.'); }
        try { window.cloudProofInputGuard.assertNoSecrets(value); }
        catch { throw Error('Remove credentials, Secrets and kubeconfigs and check input limits. Nothing was sent.'); }
        const snapshot=value?.inventory ?? value;
        if (!snapshot?.objects || !Array.isArray(snapshot.objects.deployments?.items) ||
            !Array.isArray(snapshot.objects.allPods?.items))
            throw Error('Choose a CloudProof inventory with Deployment and Pod lists. For raw exports, see Preparing a company export.');
        if (!snapshot.objects.deployments.items.length)
            throw Error('The inventory has no Deployments. Choose a capture with a workload to review.');
        const input={snapshot};
        if (Object.hasOwn(value,'environmentId')) {
            if (typeof value.environmentId!=='string' || !value.environmentId.trim()) throw Error('Supply a nonempty environment ID.');
            input.environmentId=value.environmentId;
        }
        if (Object.hasOwn(value,'telemetry')) {
            if (!value.telemetry || typeof value.telemetry!=='object' || Array.isArray(value.telemetry))
                throw Error('Include a valid telemetry package or omit it for inventory alone.');
            input.telemetry=value.telemetry;
        }
        if (new Blob([JSON.stringify(input)]).size>limit) throw Error(sizeMessage);
        return input;
    }

    window.createImportReview=({api,pitch})=>{
        const get=id=>document.getElementById('ir-'+id);
        const editor=document.getElementById('snapshot-json');
        const picker=document.getElementById('fleet-file');
        const dialog=document.getElementById('connections-dialog');
        const error=document.getElementById('connection-error');
        let epoch=0,report=null,timer,loading=false,failedFile=false,checking=false,saving=false,rejected=false;
        const note=text=>{get('note').textContent=text;};
        get('policy').textContent='Checking sends the file contents to this service without saving or changing the workspace. '+
            (pitch?'Pitch imports stay in page-session memory.':'Importing can save private inputs on this computer.');
        function controls() {
            get('check').disabled=loading || failedFile || saving || checking;
            get('import').disabled=get('check').disabled || rejected;
            get('plan').disabled=get('import').disabled || report?.candidateCount===0;
            get('keep').hidden=!failedFile || !editor.value.trim();
            get('example').disabled=loading || saving;
            get('clear').disabled=editor.disabled=picker.disabled=saving;
        }
        function invalidate(message='') {
            epoch++;
            clearTimeout(timer);
            report=null;
            loading=checking=failedFile=rejected=false;
            get('result').textContent='';
            get('result').hidden=get('download').hidden=true;
            error.hidden=true;
            note(message);
            controls();
        }
        function reveal(open) {
            get('editor').hidden=!open;
            get('reveal').textContent=open?'Hide JSON':'Show JSON';
            get('reveal').setAttribute('aria-expanded',String(open));
            get('reveal').hidden=open && !editor.value;
        }
        function clear() {
            editor.value=picker.value='';
            invalidate();
            reveal(true);
        }
        function read() {
            if (rejected || failedFile || loading || checking || saving) throw Error('Finish reviewing the selected file first.');
            return parse(editor.value);
        }
        function expire() {
            if (!report) return true;
            const {history,placement,checkedAt}=report;
            const remaining=Math.min(
                history.expiresAt?Date.parse(history.expiresAt):Infinity,
                placement.current?Date.parse(placement.expiresAt):Infinity
            )-Date.now();
            if (remaining<=0 || Date.parse(checkedAt)>Date.now()+30000) {
                invalidate('The evidence window or clock changed. Check readiness again.');
                return true;
            }
            clearTimeout(timer);
            if (Number.isFinite(remaining)) timer=setTimeout(expire,remaining);
            return false;
        }
        function show(value) {
            report=value;
            if (expire()) return;
            const {status,candidateCount,source,history,counts,placement,gaps,checkedAt}=value;
            const result=get('result');
            function line(tag,text,parent=result) {
                const el=document.createElement(tag);
                el.textContent=text;
                parent.append(el);
                return el;
            }
            line('strong',status+' · '+(source==='fixture'?'Synthetic example':'Operator import'));
            const plural=(n,label)=>n+' '+label+(n===1?'':'s');
            line('p',[plural(counts.deployments,'Deployment'),plural(counts.pods,'Pod'),plural(counts.nodes,'Node')].join(' · '));
            const grid=line('div','');
            for (const [label,number] of [
                ['CPU candidates',String(candidateCount)],
                ['CPU history',history.usable?history.samples+' samples':'Unavailable'],
                ['Placement inputs',placement.eligible?'Reviewable':'Incomplete']
            ]) {
                const cell=line('div','',grid);
                line('span',label,cell);
                line('b',number,cell);
            }
            if (history.usable) line('p',plural(history.replicas,'mapped replica')+' · '+history.durationSeconds+' s of CPU history');
            if (gaps.length) {
                const list=line('ul','');
                gaps.forEach(gap=>line('li',gap,list));
            }
            line('p',candidateCount?'Import and plan to evaluate each candidate. Placement and SLO checks are still required.':
                'Import for inventory review, or correct the evidence before planning.');
            line('small','Checked '+checkedAt+' · Exports retain counts, times and linkable digests.');
            get('download').hidden=result.hidden=false;
            note(status+'. '+plural(candidateCount,'CPU candidate')+'.');
            result.scrollIntoView({block:'nearest'});
        }
        async function preview() {
            invalidate('Checking inventory and CPU coverage…');
            const ticket=epoch;
            const text=editor.value;
            try {
                const input=read();
                checking=true;
                controls();
                const {reportDigest,...body}=await api('inventory/preview',input);
                const hash=window.cloudProofReconcile.hash;
                if (body.kind!=='cloudproof.import-review' || body.schemaVersion!==1 || body.advisoryOnly!==true ||
                    body.automaticExecution!==false || body.productionApproval!==false || body.infrastructureWrites!==false ||
                    body.automaticSync!==false || body.inputDigest!==await hash(input) || reportDigest!==await hash(body))
                    throw Error('Readiness check did not match this input. Check the file again.');
                if (ticket===epoch && text===editor.value && dialog.open) show({...body,reportDigest});
            } catch (err) {
                if (ticket===epoch) {
                    rejected=true;
                    note(err.message+' Import paused. Correct the file or check again.');
                }
            } finally {
                if (ticket===epoch) {checking=false;controls();}
            }
        }
        picker.addEventListener('change',async()=>{
            const file=picker.files?.[0];
            if (!file || saving) return;
            picker.value='';
            invalidate('Reading the selected file locally…');
            const ticket=epoch;
            loading=true;
            controls();
            try {
                if (!file.size || file.size>limit) throw Error(sizeMessage);
                const bytes=await file.arrayBuffer();
                if (ticket!==epoch) return;
                const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);
                parse(text);
                editor.value=text;
                reveal(false);
                note('File loaded locally. Check readiness before importing. JSON is hidden for screen sharing.');
            } catch(err) {
                if (ticket!==epoch) return;
                failedFile=true;
                note((err instanceof TypeError || err instanceof DOMException?sizeMessage:err.message)+' Import paused. Choose another file or clear the editor.');
            } finally {
                if (ticket===epoch) {loading=false;controls();}
            }
        });
        editor.addEventListener('input',()=>{
            const reviewed=!!report || checking;
            invalidate(reviewed?'Input changed. Check readiness again.':'');
            reveal(true);
        });
        get('keep').onclick=()=>invalidate('Previous editor contents selected. Check readiness again.');
        get('check').onclick=preview;
        get('clear').onclick=()=>{ clear(); editor.focus(); };
        get('reveal').onclick=()=>reveal(get('editor').hidden);
        get('download').onclick=()=>{
            if (expire()) return;
            const a=document.createElement('a');
            const url=URL.createObjectURL(new Blob([JSON.stringify(report,null,2)],{type:'application/json'}));
            a.href=url;
            a.download='cloudproof-import-'+report.reportDigest.slice(0,12)+'.json';
            a.click();
            setTimeout(()=>URL.revokeObjectURL(url),1000);
        };
        dialog.addEventListener('close',()=>{
            if (dialog.open) return;
            if (pitch) clear();
            else {
                const interrupted=failedFile || loading;
                const paused=rejected;
                invalidate(interrupted?'Import paused. Select another file or use the previous editor contents.':
                    paused?'Import paused. Correct the file or check again.':'');
                failedFile=interrupted;
                rejected=paused;
                controls();
            }
        });
        return {read,clear,
            saving(active) { saving=active; controls(); },
            async example() {
                if (editor.value.trim()) return note('Clear the snapshot editor before loading an example. Your input is unchanged.');
                invalidate('Loading a synthetic example…');
                const ticket=epoch;
                try {
                    const value=await api('example');
                    if (ticket!==epoch || !dialog.open) return;
                    editor.value=JSON.stringify(value,null,2);
                    reveal(true);
                    note('Synthetic example loaded. Check readiness or import and plan probes.');
                } catch(err) { if (ticket===epoch) note(err.message); }
            }
        };
    };
})();
