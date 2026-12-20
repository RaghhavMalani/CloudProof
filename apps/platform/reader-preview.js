'use strict';

// Independent from the connection form and the saved decision. The only
// inputs are public question IDs, a count and simulated permission states.
(function readerPreview(reader) {
    const get = id => document.getElementById('reader-' + id);
    const dialog = get('dialog'), question = get('question'), count = get('count');
    const rows = get('rows'), broad = get('broad');
    const titles = {
        covered: 'Question covered', partial: 'Question unresolved',
        blocked: 'Collection blocked', 'outside-inventory': 'Inventory cannot answer this'
    };
    for (const q of reader.questions) question.add(new Option(q.label, q.id));
    for (let i = 1; i <= 10; i++) count.add(new Option(String(i), String(i)));

    function scenario() {
        return reader.preview({
            question: question.value, namespaceCount: Number(count.value),
            denied: Array.from(rows.querySelectorAll('input:checked'), el => el.value),
            allPodsAllowed: broad.checked
        });
    }

    function update() {
        const plan = scenario();
        const outside = !plan.mode;
        count.disabled = outside;
        get('scope').hidden = outside;
        const scope = plan.mode === 'namespace-only' ? 'Namespace only' : 'Namespace + Nodes';
        const minimum = plan.permissions.filter(row => row.required || row.neededForQuestion);
        const perNamespace = minimum.filter(row => row.scope === 'namespace').length;
        const direct = minimum.filter(row => row.neededForQuestion).length;
        const answer = get('answer');
        answer.dataset.status = plan.status;
        answer.innerHTML = `<div class="reader-line"><strong>${titles[plan.status]}</strong>
            ${outside ? '' : `<span>${scope} · ${plan.listAttempts} planned list attempts</span>`}</div>
            ${plan.reasons.map(text => `<p>${text}</p>`).join('')}
            ${outside ? '' : `<small>Minimum · ${perNamespace} list permissions per namespace${minimum.length > perNamespace ? ' + 1 cluster list' : ''} · ${direct} direct evidence source${direct === 1 ? '' : 's'}</small>`}`;
        const retained = get('retained');
        retained.innerHTML = plan.retained.length ?
            `<b>Still observable</b><ul>${plan.retained.map(text => `<li>${text}</li>`).join('')}</ul>` :
            '<b>No inventory returned</b>';
        get('assumptions').textContent = plan.assumptions;
    }

    function reset() {
        broad.checked = false;
        const plan = reader.preview({ question: question.value, namespaceCount: Number(count.value) });
        rows.innerHTML = plan.permissions.slice().sort((a,b) => Number(b.neededForQuestion) - Number(a.neededForQuestion))
            .map(row => `<label class="reader-row">
              <span><code>${row.verb} ${row.resource}</code> <small>${row.scope === 'cluster' ? 'Cluster' : 'Each namespace'}</small>
              <span>${row.fact}</span></span>
              <span class="reader-role">${row.neededForQuestion ? '<b>Direct evidence</b>' : ''}
              ${row.required ? 'Required' : 'Optional for inventory'}</span>
              <span><input type="checkbox" value="${row.resource}" aria-label="Deny list ${row.resource}"> Deny</span>
            </label>`).join('');
        update();
    }

    document.getElementById('open-reader').addEventListener('click', () => {
        question.selectedIndex = count.selectedIndex = 0;
        reset();
        dialog.showModal();
        dialog.scrollTop = 0;
    });
    get('close').addEventListener('click', () => dialog.close());
    question.addEventListener('change', reset);
    count.addEventListener('change', update);
    rows.addEventListener('change', update);
    broad.addEventListener('change', update);
    get('reset').addEventListener('click', reset);
    get('export').addEventListener('click', () => {
        const blob = new Blob([JSON.stringify(scenario(), null, 2) + '\n'], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = 'cloudproof-reader-preview.json';
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
})(window.cloudProofReader);
