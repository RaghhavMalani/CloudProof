'use strict';

(function install(){
    const get=id=>document.getElementById('cb-'+id);
    const dialog=get('dialog'),content=get('content');
    const {prepare,format,fresh}=window.cloudProofChangeBrief;
    let current,timer,epoch=0,revision=0;
    function reset(message='') {
        ++epoch;
        ++revision;
        clearTimeout(timer);
        current=null;
        get('markdown').disabled=get('json').disabled=true;
        get('verify').open=false;
        get('files').value=get('check').textContent='';
        get('status').textContent=message;
        content.replaceChildren();
    }
    function expired() {
        if (!current) return true;
        const now=Date.now();
        try { fresh(current.doc,now); }
        catch {
            reset('Plan expired or the clock changed. Close this brief and rebuild the plan.');
            return true;
        }
        clearTimeout(timer);
        timer=setTimeout(expired,Date.parse(current.doc.expiresAt)-now);
        return false;
    }
    function add(parent,tag,text) {
        const element=document.createElement(tag);
        if (text!==undefined) element.textContent=text;
        parent.append(element);
        return element;
    }
    function table(parent,{name,columns,rows}) {
        const heading=add(parent,'h3',name);
        if (!rows.length) return add(parent,'p','No further probes in this scope.');
        // Compact rows retain labels and full values without lateral scrolling.
        const cards=add(parent,'div');
        cards.className='cb-compact';
        rows.forEach(([key,...values])=>{
            const card=add(cards,'section');
            const top=add(card,'div');
            add(top,'strong',key);
            const cpu=name==='CPU impact';
            if (cpu) {
                add(top,'strong',values[3]+(values[4]==='—'?' total':' total · '+values[4]));
                add(card,'span',values[0]+' × '+values[1]+' request · '+values[2]+' limit / pod');
            } else {
                add(top,'b',values[0]);
                const terms=add(card,'dl');
                values.slice(1).forEach((value,i)=>{
                    add(terms,'dt',columns[i+2]);
                    add(terms,'dd',value);
                });
            }
        });
        const wrap=add(parent,'div');
        wrap.className='cb-scroll';
        wrap.tabIndex=0;
        wrap.setAttribute('role','region');
        wrap.setAttribute('aria-label',name+' table');
        const grid=add(wrap,'table');
        grid.setAttribute('aria-label',heading.textContent);
        const head=add(add(grid,'thead'),'tr');
        columns.forEach(label=>{add(head,'th',label).scope='col';});
        const body=add(grid,'tbody');
        rows.forEach(values=>{
            const row=add(body,'tr');
            add(row,'th',values[0]).scope='row';
            values.slice(1).forEach(value=>{
                const cell=add(row,'td',value);
                if (['Fail','Rejected','Unsupported'].includes(value)) cell.className='cb-flag';
            });
        });
    }
    function show(doc) {
        const header=add(content,'section');
        header.className='cb-summary';
        add(header,'strong',doc.summary);
        add(header,'span',doc.context);
        add(header,'p',doc.scope[2]);
        table(content,doc.tables[0]);
        add(content,'p',doc.impact).className='cb-impact';
        const rules=add(content,'ul');
        doc.rules.forEach(rule=>add(rules,'li',rule));
        table(content,doc.tables[1]);
        add(content,'h3','Next steps');
        doc.actions.forEach(action=>add(content,'p',action));
        add(content,'p',doc.work).className='cb-counts';
        table(content,doc.tables[2]);
        const references=add(content,'details');
        add(references,'summary','Scope and evidence references');
        doc.scope.forEach(line=>add(references,'p',line));
        table(references,doc.tables[3]);
    }
    window.openChangeBrief=async report=>{
        reset('Checking decision identities and expiry…');
        const ticket=epoch;
        dialog.showModal();
        dialog.scrollTop=0;
        const plan=structuredClone(report);
        try {
            const doc=await prepare(plan);
            if (ticket!==epoch || !dialog.open) return;
            current={plan,doc};
            if (expired()) return;
            show(doc);
            get('status').textContent='';
            get('markdown').disabled=get('json').disabled=false;
        } catch {
            if (ticket===epoch) reset('Could not verify this plan. Close the brief and rebuild before sharing.');
        }
    };
    function download(markdown) {
        if (expired()) return;
        const {plan,doc}=current;
        const text=markdown?format(doc):JSON.stringify(plan,null,2)+'\n';
        const url=URL.createObjectURL(new Blob([text],{type:markdown?'text/markdown;charset=utf-8':'application/json'}));
        const a=document.createElement('a');
        a.href=url;
        a.download='cloudproof-review-'+doc.reportDigest.slice(0,12)+(markdown?'.md':'.json');
        a.click();
        setTimeout(()=>URL.revokeObjectURL(url),1000);
    }
    get('markdown').onclick=()=>download(true);
    get('json').onclick=()=>download(false);
    get('close').onclick=()=>dialog.close();
    dialog.addEventListener('close',()=>{ if (!dialog.open) reset(); });

    // A recipient can check an old pair without loading it into the workspace.
    // Only publish a match status, never render content from the user's files.
    get('files').onchange=async event=>{
        const files=Array.from(event.target.files);
        event.target.value='';
        const id=++revision;
        const note=text=>{ if (id===revision && dialog.open) get('check').textContent=text; };
        const json=files.find(file=>/\.json$/i.test(file.name));
        const md=files.find(file=>/\.md$/i.test(file.name));
        if (files.length!==2 || !json || !md || files.some(file=>!file.size || file.size>1024*1024))
            return note('Select one .md and one .json file together, up to 1 MiB each.');
        note('Comparing locally…');
        try {
            const input=new TextDecoder('utf-8',{fatal:true}).decode(await json.arrayBuffer());
            const saved=window.cloudProofRenderReview.parseJson(input,true);
            const doc=await prepare(saved,Date.parse(saved.plannedAt));
            const expected=new TextEncoder().encode(format(doc));
            const actual=new Uint8Array(await md.arrayBuffer());
            if (actual.length!==expected.length || !actual.every((b,i)=>b===expected[i]))
                return note('Brief mismatch. Use the unedited Markdown and plan from the same export.');
            const scope=current?.doc.reportDigest===doc.reportDigest?'Same plan as this view.':'Different plan from this view.';
            let age='Checked before the declared expiry of '+doc.expiresAt+'.';
            try { fresh(doc,Date.now()); } catch { age='Expired or clock mismatch. Rebuild before use.'; }
            note('Files match. '+scope+' '+age);
        } catch { note('Plan verification failed. Check the JSON format, version and digest.'); }
    };
})();
