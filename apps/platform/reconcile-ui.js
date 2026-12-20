'use strict';

(function setup({ reconcile, hash }) {
    const get = id => document.getElementById('rc-' + id);
    const dialog = document.getElementById('reconcile-dialog');
    const esc = v => String(v).replace(/[&<>"']/g, k => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[k]));
    const labels = { allPods:'Pods', deployments:'Deployments', nodes:'Nodes',
        replicaSets:'ReplicaSets', resourceQuotas:'ResourceQuotas', events:'Events' };
    const rank = { conflict:0, unresolved:1, consistent:2 };
    let generation = 0, result = null;

    async function example(second) {
        const from = '2026-01-01T09:00:0' + (second ? '2' : '0') + '.000Z';
        const observedAt = '2026-01-01T09:00:0' + (second ? '6' : '4') + '.000Z';
        const metadata = (name,resourceVersion) => ({ name, namespace:'example', uid:'sample-'+name, resourceVersion });
        const objects = {
            deployments:{ items:[{ metadata:metadata('checkout','v17'), spec:{replicas:3}, status:{readyReplicas:second ? 2 : 3} }] },
            allPods:{ items:['api','worker'].map((name,i)=>({
                metadata:metadata(name, i ? 'v3' : second ? 'v21' : 'v20'), status:{phase:'Running'}
            })) }
        };
        const source = await hash({objects, observedAt});
        const advisory = {
            kind:'cloudproof.infrastructure-advisory', schemaVersion:1, environmentId:'synthetic', observedAt,
            snapshotDigest:await hash({source}), productionApproval:false, automaticSync:false,
            source:{mode:'fixture',sourceRefs:[{kind:'inventory-import',digest:source}]},
            supportingObservations:{kind:'cloudproof.imported-observation-projection',schemaVersion:1,sourceMode:'fixture',
                inputDigest:source, observedAt, objects, scope:{namespaces:['example']},
                receipts:Object.fromEntries(Object.keys(objects).map(k=>[k,{requested:from,received:observedAt}]))}
        };
        return { ...advisory, readerDigest:await hash(advisory) };
    }

    function invalidate() {
        generation++;
        result = null;
        get('output').hidden = true;
        get('summary').textContent = get('objects').textContent = get('coverage').textContent = get('status').textContent = '';
        get('filter').value = 'all';
        get('times').open = false;
        get('run').disabled = get('example').disabled = false;
    }
    function clear() {
        invalidate();
        get('a').value = get('b').value = '';
        get('attest').checked = false;
        dialog.scrollTop = 0;
    }
    function renderRows() {
        if (!result) return;
        const filter = get('filter').value;
        const rows = result.rows.filter(row => filter === 'all' || row.state === filter)
            .sort((a,b) => rank[a.state]-rank[b.state]);
        get('objects').innerHTML = rows.slice(0,100).map(r => `<article class="rc-${r.state}">
            <div><b>${labels[r.type]}</b><code>${esc(r.uid)}</code></div>
            <div><strong>${r.reason}</strong>${r.fields.length ? '<code>'+r.fields.join(' · ')+'</code>' : ''}
              <details><summary>Read intervals · ${r.timing}</summary>
              ${[r.intervalA,r.intervalB].map((v,i)=>'<code>'+(i?'B':'A')+' · '+(v ? esc(v.from)+' → '+esc(v.to) : 'Unavailable')+'</code>').join('')}</details></div>
            <div><code>A · ${esc(r.versionA ?? '—')}</code><code>B · ${esc(r.versionB ?? '—')}</code></div>
        </article>`).join('') + (rows.length > 100 ? '<p>First 100 rows shown. The export includes every row.</p>' :
            rows.length ? '' : '<p>No objects in this selection.</p>');
    }
    function render() {
        const { status, counts, coverage, gaps, a, b, mode, statement, sharedNamespaces } = result.report;
        const advice = {
            Blocked:'Resolve same-version contradictions before relying on this evidence.',
            Unresolved:'Review missing coverage or repeat both observations within a shared interval.',
            Consistent:'The shared projected fields agree for the observed versions.'
        };
        get('summary').innerHTML = `<div class="rc-verdict rc-${status.toLowerCase()}">
            <strong>${status}</strong> · ${counts.conflict} conflict${counts.conflict === 1 ? "" : "s"} · ${counts.unresolved} unresolved · ${counts.consistent} consistent
            <p>${advice[status]} ${statement}</p></div>
            <div class="rc-meta"><span>A · ${esc(a.observedAt)}</span><span>B · ${esc(b.observedAt)}</span></div>
            <p>${mode === 'fixture' ? 'Synthetic fixture' : mode === 'connected' ? 'Collected observations' : 'Operator imports'} · Shared namespaces ${sharedNamespaces} · No qualification or approval</p>
            ${gaps.length ? '<ul>'+gaps.map(g => '<li>'+esc(g)+'</li>').join('')+'</ul>' : ''}`;
        const time = (v,visible) => v ? esc(v.from)+' → '+esc(v.to) : visible ? 'Missing receipt' : 'Not observed';
        get('coverage').innerHTML = coverage.map(c => `<p><b>${labels[c.type]} · ${c.relation}</b>
            <code>A · ${time(c.a,c.visibleA)}</code><code>B · ${time(c.b,c.visibleB)}</code></p>`).join('');
        renderRows();
        get('output').hidden = false;
    }
    async function file(id) {
        const input = get(id).files[0];
        if (!input || !input.size || input.size > 12 * 1024 * 1024) throw Error('Choose two advisory files up to 12 MiB each.');
        try { return JSON.parse(await input.text()); }
        catch { throw Error('Unable to read the file as JSON.'); }
    }
    async function compare(sample) {
        invalidate();
        const current = generation;
        get('run').disabled = get('example').disabled = true;
        get('status').textContent = 'Checking observations locally…';
        try {
            const [a,b] = await Promise.all(sample ? [example(false),example(true)] : [file('a'),file('b')]);
            if (current !== generation) return;
            const comparison = await reconcile(a,b,!sample && get('attest').checked);
            if (current !== generation) return;
            result = comparison;
            get('status').textContent = sample ? 'Synthetic example only. Your selected files were not read.' : '';
            render();
        } catch (error) {
            if (current === generation) get('status').textContent = error instanceof TypeError ?
                'Invalid evidence or unsupported browser. Use the local workspace and export fresh inventory advisories.' : error.message;
        } finally {
            if (current === generation) get('run').disabled = get('example').disabled = false;
        }
    }
    document.getElementById('open-reconcile').addEventListener('click', () => { clear(); dialog.showModal(); });
    get('close').addEventListener('click', () => dialog.close());
    dialog.addEventListener('close',clear);
    for (const id of ['a','b']) get(id).addEventListener('change', () => {
        get('attest').checked = false;
        invalidate();
    });
    get('attest').addEventListener('change', invalidate);
    get('clear').addEventListener('click',clear);
    get('filter').addEventListener('change',renderRows);
    get('run').addEventListener('click', () => compare(false));
    get('example').addEventListener('click', () => compare(true));
    get('export').addEventListener('click', () => {
        if (!result) return;
        const url = URL.createObjectURL(new Blob([JSON.stringify(result.report,null,2)+'\n'],{type:'application/json'}));
        const link = document.createElement('a');
        link.href = url;
        link.download = 'cloudproof-two-reader-reconciliation.json';
        link.click();
        setTimeout(() => URL.revokeObjectURL(url),1000);
    });
})(window.cloudProofReconcile);
