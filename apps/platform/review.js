'use strict';

// Local inspection only. The analyst's cursor and reference line never enter
// evaluator inputs, candidate selection rules or the saved decision.
window.createReview = function createReview({ state, data, $, esc, num, workload, hasArchiveWorkload, archived, save }) {
  const pair = data.replay;
  const enabled = () => hasArchiveWorkload() && state.checkpoint === 'final' && state.mode === 'historical' &&
    pair?.snapshotDigest === state.snapshot.digest && pair.workloadId === state.workloadId;
  const target = data.protocol.latencyTargetMs;
  const fmt = n => n >= 1000 ? num(n / 1000, 3) + ' s' : num(n, 3) + ' ms';
  const query = new URL(window.location.href).searchParams;
  const last = (pair?.windows[0]?.rows.length || 1) - 1;
  const validIndex = n => Number.isInteger(n) && n >= 0 && n <= last;
  let index = query.has('sample') && validIndex(Number(query.get('sample'))) ? Number(query.get('sample')) : pair?.windows[0]?.p99Index || 0;
  let reference = target;
  let linear = false;
  const hue = i => i ? 'mint' : 'coral';
  const button = (act, text, cls = '') => `<button type="button" class="button ${cls}" data-action="${act}">${text}</button>`;

  function plot(full) {
    const x = i => 100 * i / last;
    const ceil = Math.max(25000, ...pair.windows.flatMap(w => w.rows.map(r => r.latencyMs)));
    const y = n => 100 - 100 * (linear ? n / ceil : Math.log10(Math.max(n, 1)) / Math.log10(ceil));
    const ticks = linear ? [5000,10000,15000,20000] : [10,100,1000,10000];
    return `<div class="rp-chart">
      <div class="rp-grid" id="rp-grid" data-action="${full ? 'point' : 'open-point'}">
        ${ticks.map(t => `<span style="top:${y(t)}%"><i>${fmt(t)}</i></span>`).join('')}
        <svg viewBox="0 0 1000 200" preserveAspectRatio="none" role="img" aria-label="Scheduled request latency by arrival order, ${linear ? 'linear' : 'logarithmic'} scale">
        ${pair.windows.map((w,i) => {
          const path = w.rows.map(r => (10*x(r.index)).toFixed(2)+','+(2*y(r.latencyMs)).toFixed(2)).join(' ');
          return `
          <g class="${hue(i)}"><polygon points="0,200 ${path} 1000,200" fill="currentColor" opacity=".045"/><polyline points="${path}" fill="none" stroke="currentColor" vector-effect="non-scaling-stroke" stroke-width="2" stroke-linejoin="round"/></g>`;
        }).join('')}</svg>
        <span class="rp-rule" style="top:${y(reference)}%"><b>${reference === target ? 'SLO' : 'Guide'} ${fmt(reference)}</b></span>
        <div class="rp-cursor" style="left:${x(index)}%">${pair.windows.map((w,i) => `<em class="${hue(i)}" style="top:${y(w.rows[index].latencyMs)}%"></em>`).join('')}</div>
        <div class="rp-axis">${[0,1,2,3,4].map(v => Math.round(last*v/4)).map(i => `<small>${num(pair.windows[0].rows[i].offsetMs / 1000)}s</small>`).join('')}</div>
      </div>
    </div>`;
  }
  function readout() {
    return `<span>Request ${index+1} / ${last+1}</span>` + pair.windows.map((w,i) =>
      `<strong class="${hue(i)}">${w.cpuLimitM}m <b>${fmt(w.rows[index].latencyMs)}</b></strong>`).join('');
  }
  function traces() {
    return pair.windows.map((w,i) => {
      const r = w.rows[index];
      const bars = [['Start lag', r.startLagMs], ['HTTP duration', r.httpDurationMs],
        ...r.chain.map((s,j) => [['Frontend server','Frontend → API','API server'][j],s.durationMs])];
      return `<article class="rp-trace ${hue(i)}"><header><span>${w.cpuLimitM}m limit</span><strong>${fmt(r.latencyMs)}</strong></header>
        ${bars.map(([label,v]) => `<div><span>${label}</span><i><b style="width:${Math.min(100,v*100/r.latencyMs)}%"></b></i><code>${fmt(v)}</code></div>`).join('')}
        <details><summary>Trace and receipt</summary><p>Trace ID</p><code>${esc(r.traceId)}</code><p>Parent-linked spans</p><code>${r.chain.map(s => esc(s.spanId)).join(' → ')}</code><p>Raw SHA-256</p><code>${esc(w.sha256)}</code></details>
        ${button('evaluate-window-'+i,'Evaluate '+w.cpuLimitM+'m candidate →')}</article>`;
    }).join('');
  }
  function summary() {
    return pair.windows.map((w,i) => `<section class="rp-window ${hue(i)}">
      <div><span class="rp-key"></span>${w.cpuLimitM}m limit <small>${w.requestCpuM}m request</small></div>
      <strong>${fmt(w.p99Ms)} <small>p99</small></strong>
      <p>${w.rows.filter(r => r.latencyMs > reference).length} of ${w.rows.length} above ${fmt(reference)} · ${num(w.throttledFraction*100)}% throttled periods</p>
      ${state.view === 'replay' ? `<p>p50 ${fmt(w.p50Ms)} · p95 ${fmt(w.p95Ms)}</p>` : ''}
      ${button('witness-'+i,'Inspect p99 request ↗','small')}</section>`).join('');
  }
  function chart(full = false) {
    if (!enabled()) return '';
    return `<section class="panel rp-shell">
      <header class="panel-head"><div><h2>Checkout latency by CPU limit</h2><p>Two recorded windows · ${data.protocol.rateRps} requests/s · ${linear ? 'linear' : 'log'} scale</p></div>
      ${full ? button('scale',linear ? 'Log scale' : 'Linear scale') : '<button type="button" data-navigate="replay" class="button">Explore traces ↗</button>'}</header>
      <div class="rp-layout"><div class="rp-main">${plot(full)}
        <div id="rp-readout" class="rp-readout">${readout()}</div>
        ${full ? `<input id="rp-range" aria-label="Scheduled request number" type="range" min="1" max="${last+1}" value="${index+1}">` : ''}
      </div><div class="rp-summary">${summary()}</div></div>
      ${full ? `<div class="rp-controls"><label>Comparison guide (ms) <input id="rp-guide" type="number" min="1" max="25000" step="any" value="${reference}"></label>${button('guide','Apply')}${button('reset-guide','Reset to '+target+' ms')}<span>Exploration only. The decision SLO stays at ${target} ms.</span></div>` : ''}
      </section>`;
  }
  function replay() {
    if (!enabled()) return `<section class="panel rp-unavailable"><h2>Request replay unavailable in this scope</h2><p>Only the original checkout experiment has matched request traces. Historical observations stay separate from current checks.</p>${button('open-archive','Open historical checkout replay')}</section>` + coverage();
    return chart(true) + `<section class="panel rp-details"><header class="panel-head"><div><h2>Request breakdown</h2><p>Aligned by scheduled offset in separate windows. Bars show each duration relative to its own request. Nested spans overlap.</p></div>${button('receipt','Export trace pair')}</header>
      <div class="rp-traces" id="rp-traces">${traces()}</div></section>
      <details class="rp-notes"><summary>How to read these observations</summary>
      <p>Elapsed latency starts at scheduled arrival and includes start lag. Each p99 is the 159th fastest of 160 successful requests. Both windows recorded zero errors. Throttling is measured across each window, so an individual slow request cannot be attributed to throttling alone.</p>
      <p>CPU limits constrain execution. Both configurations reserve 100m per pod. These observations establish neither cost savings nor future SLO safety.</p></details>`;
  }
  function move(n) {
    if (!enabled() || !validIndex(n)) return;
    index = n;
    const cursor = $('rp-grid')?.querySelector?.('.rp-cursor');
    if (!cursor) return;
    cursor.style.left = (index * 100 / last) + '%';
    const ceil = Math.max(25000, ...pair.windows.flatMap(w => w.rows.map(r => r.latencyMs)));
    pair.windows.forEach((w,i) => {
      const v = w.rows[index].latencyMs;
      cursor.children[i].style.top = (100 - 100*(linear ? v/ceil : Math.log10(Math.max(1,v))/Math.log10(ceil))) + '%';
    });
    $('rp-readout').innerHTML = readout();
    if ($('rp-range')) {
      $('rp-range').value = String(index+1);
      $('rp-traces').innerHTML = traces();
    }
  }
  function atPoint(e) {
    const box = $('rp-grid').getBoundingClientRect();
    return Math.max(0, Math.min(last, Math.round(last * (e.clientX-box.left) / box.width)));
  }
  document.addEventListener('pointermove', e => {
    if (state.view === 'fleet' && e.pointerType === 'mouse' && e.target.closest('#rp-grid')) move(atPoint(e));
  });
  document.addEventListener('input', e => {
    if (e.target.id === 'rp-range') { move(Number(e.target.value)-1); save(); }
  });
  function coverage() {
    const w = workload();
    if (!w) return '';
    const workspace = state.workspace;
    const mapped = workspace?.generation?.historySummary?.usable === true;
    const fixture = workspace?.telemetry?.sourceMode === 'fixture';
    const latency = state.decision?.verdicts?.latency;
    const rows = [
      ['Controller', w.uid ? 'UID recorded' : 'UID missing', w.namespace + ' / ' + w.name, 'dependencies'],
      ['CPU history', hasArchiveWorkload() ? '3 baseline windows' : mapped ? fixture ? 'Illustrative only' : 'Mapped' : 'Missing or stale',
        hasArchiveWorkload() ? '24 seconds of baseline data' : workspace?.generation?.missingEvidence?.[0] || (mapped ? 'Inspect coverage and source' : 'Attach mapped CPU history'), 'optimization'],
      ['Placement', state.decision?.verdicts?.placement?.status || 'Unchecked',
        archived() ? 'Current capacity unknown' : state.snapshot.scope?.nodeAccess || 'Check node visibility and reservations', 'verification'],
      ['Latency', latency?.status || 'Unchecked', latency?.reason || (enabled() ? 'Two staged windows' : 'Requires matched staging evidence'), enabled() ? 'replay' : 'verification']
    ];
    return `<section class="panel rp-coverage"><header class="panel-head"><div><h2>Evidence coverage</h2><p>Inspect what supports the next decision.</p></div>${!archived() ? button('connections','Add evidence') : ''}</header>
      <div>${rows.map(([label,status,note,page]) => `<button data-navigate="${page}" type="button"><span>${label} ↗</span><strong>${esc(status)}</strong><small>${esc(note)}</small></button>`).join('')}</div></section>`;
  }
  function fleet() {
    const rows = state.snapshot.workloads;
    return `<section class="panel rp-fleet"><header class="panel-head"><div><h2>Workloads</h2><p>Observed replicas and per-pod CPU configuration</p></div>${button('search','Find workload')}</header>
      <div class="table-scroll"><table class="data-table"><thead><tr><th>Controller</th><th>Namespace</th><th>Ready / desired</th><th>Request</th><th>Limit</th></tr></thead>
      <tbody>${rows.slice(0,20).map(w => `<tr class="${w.id === state.workloadId ? 'selected':''}"><td><button type="button" class="candidate-pick" data-workload="${esc(w.id)}">${esc(w.displayName || w.name)}</button></td><td>${esc(w.namespace)}</td><td>${num(w.readyReplicas)} / ${num(w.replicas)}</td><td>${cpu(w.resources?.requestCpuM)}</td><td>${cpu(w.resources?.limitCpuM)}</td></tr>`).join('')}</tbody></table></div>
      ${rows.length>20 ? '<p>Showing the first 20. Search all workloads with Find.</p>':''}</section>`;
  }
  function cpu(v) { return Number.isFinite(v) ? num(v)+'m' : 'Unknown'; }
  function handle(name, e, render, showArtifact, choose, openArchive) {
    if (name === 'open-archive') { openArchive(); state.view='replay'; render(); return true; }
    if (!enabled()) return false;
    if (name === 'point' || name === 'open-point') {
      move(atPoint(e)); state.view='replay';
    } else if (name === 'scale') linear = !linear;
    else if (name === 'reset-guide') reference = target;
    else if (name === 'guide') {
      const input = $('rp-guide');
      if (!input.value || !input.reportValidity()) { input.focus(); return true; }
      reference = input.valueAsNumber;
    } else if (/^witness-[01]$/.test(name)) {
      index = pair.windows[Number(name.at(-1))].p99Index; state.view='replay';
    } else if (/^evaluate-window-[01]$/.test(name)) {
      choose(pair.windows[Number(name.at(-1))].candidateId); return true;
    } else if (name === 'receipt') {
      showArtifact({ kind:'cloudproof.trace-pair', schemaVersion:1, snapshotDigest:pair.snapshotDigest, workloadId:pair.workloadId,
        historicalOnly:true, automaticSync:false, productionApproval:false, latencyTargetMs:target,
        note:'Separate windows aligned by scheduled offset. Span durations overlap. No individual or future causal inference.',
        spansInOrder:['frontend server','frontend client','api server'],
        windows:pair.windows.map(({rows,...w}) => ({ ...w, request:rows[index], source:data.measurements.find(m=>m.candidateId===w.candidateId).path })) });
      return true;
    } else return false;
    render(); return true;
  }
  function report(value) {
    if (value.kind !== 'cloudproof.snapshot-comparison') return '';
    const print = v => esc(JSON.stringify(v));
    const fields = value.changes.filter(c => c.field && c.field !== 'resourceVersion');
    const versions = value.changes.filter(c => c.field === 'resourceVersion');
    const presence = value.changes.filter(c => c.change);
    const list = (items, label, open) => !items.length ? '' : `<details ${open?'open':''}><summary>${label} · ${items.length}</summary>
      ${items.slice(0,80).map(c=>`<article><strong>${esc(c.namespace ? c.namespace+' / ' : '')}${esc(c.name || c.uid)}</strong>
      <small>${esc(c.type)} · ${esc(c.uid)}</small>
      <p>${esc(c.change || c.field)}</p>
      ${c.field ? `<div class="diff-row"><code class="diff-before">Baseline ${print(c.before)}</code><code class="diff-after">Selected ${print(c.after)}</code></div>` : ''}</article>`).join('')}
      ${items.length>80?'<p>First 80 shown. All rows are included in the JSON.</p>':''}</details>`;
    return `<h3>${esc(value.environmentId)} · ${esc(value.chronology)}</h3>
      <p>${esc(value.before.observedAt)} → ${esc(value.after.observedAt)}</p>
      ${value.gaps.map(g=>`<p class="rp-gap">${esc(g.type)} · ${esc(g.reason)}</p>`).join('')}
      ${value.changes.length ? list(fields,'Field changes',true)+list(presence,'Visibility changes',true)+list(versions,'Resource versions',false) : '<p>No differences among the compared fields.</p>'}`;
  }
  function inventory() {
    if (archived()) return '';
    const s = state.snapshot, w = workload();
    const owned = (s.pods || []).filter(p => p.workloadUid === w?.uid && w?.uid);
    const events = (s.schedulerEvents || []).filter(ev => owned.some(p=>p.uid && ev.involvedUid===p.uid));
    const blockers = [
      !s.capabilities?.completeGlobalReservations && 'Cluster-wide reservations are unknown. Free CPU cannot be inferred.',
      !s.capabilities?.nodeAllocatable && 'Node capacity was unavailable. Keep placement inconclusive.',
      s.collection?.completeRequiredReceipts !== true && 'Required collection timestamps are incomplete.',
      s.consistency?.stableBetweenReads === false && 'Inventory changed during collection. Refresh before evaluating.',
      s.collection?.unboundActivePodIds?.length > 0 && 'Active unbound pods affect capacity accounting.',
      w?.unsupportedPlacement?.length > 0 && 'Unmodeled scheduling rules require independent review.',
      w?.missingResourceDeclarations && 'Review missing resource declarations before changing CPU requests.'
    ].filter(Boolean);
    return `<section class="panel rp-details"><header class="panel-head"><div><h2>Placement evidence</h2><p>${owned.length} pods linked by owner UID · ${events.length} matched scheduler events</p></div>
      ${button('inventory-report','Inspect source')}</header><div class="panel-body">
      ${blockers.map(b=>`<p class="rp-gap">${b}</p>`).join('')}
      ${owned.length ? `<div class="table-scroll"><table class="data-table"><thead><tr><th>Pod</th><th>Phase</th><th>Scheduling</th><th>Node</th><th>CPU request</th><th>Restarts</th></tr></thead>
        <tbody>${owned.slice(0,60).map(p=>`<tr><td>${esc(p.name)}</td><td>${esc(p.phase)}</td><td>${esc(p.schedulingState)}</td><td>${esc(p.nodeName || 'Unassigned')}</td><td>${cpu(p.requestCpuM)}</td><td>${num(p.restartCount)}</td></tr>`).join('')}</tbody></table></div>` : '<p>No pods linked by controller UID. Inspect ownership receipts.</p>'}
      ${owned.length>60 ? '<p>First 60 pods shown. See the source for all records.</p>' : ''}
      ${events.slice(0,10).map(ev=>`<p>${esc(ev.reason)} · ${esc(ev.observedAt)} · ${esc(ev.involvedUid)}</p>`).join('')}
      </div></section>`;
  }
  return { chart, replay, coverage, fleet, inventory, report, handle, sample:() => enabled() && state.view==='replay' ? index : null };
};
// Review results live only in this page. They never overwrite the decision,
// candidate, measurements, checkpoint, or export approval state.
window.createDecisionReview = function createDecisionReview({ state, $, esc, badge, api, run, render, message, showArtifact }) {
  const keys = ['placement','rollout','latency','errors'];
  const title = k => k[0].toUpperCase() + k.slice(1);
  const duration = ms => {
    const seconds = Math.floor(ms / 1000);
    return [Math.floor(seconds/3600), Math.floor(seconds/60)%60, seconds%60].map(n=>String(n).padStart(2,'0')).join(':') +
      '.' + String(ms%1000).padStart(3,'0');
  };
  const btn = (action, label, selected = false) => `<button type="button" data-action="review-${action}"
    class="button small ${selected?'amber':''}" ${state.busy?'disabled':''}>${esc(label)}</button>`;
  const valid = () => state.decision && state.reviewReport?.decisionDigest === state.decision.contentDigest;
  function consequences(row, baseline) {
    return row.changed.length ? row.changed.map(k => `<p class="dr-reason"><b>${title(k)}</b> ${badge(baseline.statuses[k])} → ${badge(row.statuses[k])}<span>${esc(row.reasons[k])}</span></p>`).join('') :
      '<p>All four objective statuses stayed the same.</p>';
  }
  function fragility({ fragility: f, baseline }) {
    const count = f.removals.filter(r=>r.overallChanged).length;
    const receipts = new Map(f.removals.map(r=>[r.receipt.key, r.receipt.label]));
    return `<div class="dr-intro"><div><strong>${count} of ${f.removals.length}</strong> single removals change the verdict</div>
      <span>Original ${badge(baseline.overall)}</span></div>
      <p class="dr-note">Expand a receipt for the reason behind each change. A withheld failure still counts in the real decision.</p>
      <div class="dr-rows">${f.removals.map(r=>`<details><summary><span>${esc(r.receipt.label)}</span>
        <span>${r.changed.length ? r.changed.map(title).join(' · ') : 'No status change'}</span>${badge(r.overall)}</summary>
        <div>${consequences(r, baseline)}<code>${esc(r.receipt.observedAt)} · SHA-256 ${esc(r.receipt.digest)}</code></div></details>`).join('')}</div>
      <h3>Minimum receipts per objective</h3>
      <div class="dr-min">${keys.map(k => `<div><b>${title(k)}</b> ${badge(baseline.statuses[k])}
        <p>${f.minimum[k] ? f.minimum[k].map(id=>esc(receipts.get(id))).join(' + ') : 'No Pass or Fail to reproduce'}</p></div>`).join('')}</div>
      <p class="dr-note">Each set reproduces that objective’s Pass or Fail independently. Other minimum sets may exist. The snapshot counts as one receipt for both placement and rollout. Candidate generation and policy stay fixed.</p>`;
  }
  function expiry({ expiry:x, baseline }) {
    const next = x.rules.find(r=>r.id===x.nextRule);
    const limit = Math.max(1000,...x.rules.map(r=>r.remainingMs),x.advanceMs);
    const at = v => Math.max(0,Math.min(100,100*v/limit));
    return `<div class="dr-intro"><div>${next ? 'First expiry · '+esc(next.label)+' <strong>+'+duration(next.remainingMs)+'</strong>' : 'No pending freshness boundary'}</div>
      <span>${badge(baseline.overall)} → ${badge(x.projected.overall)}</span></div>
      <p class="dr-note">${esc(x.placementScope)} ${esc(x.stagingScope)}</p>
      <div class="dr-clock"><div>Evaluation <time>${esc(x.origin)}</time></div><div>Virtual review <time>${esc(x.reviewAt)}</time></div></div>
      <div class="dr-rules">${x.rules.map(r=>`<section>
        <div><b>${esc(r.label)}</b> · ${r.limitMs/60000} min
        ${badge(r.expiredAtReview?'Fail':'neutral',r.expiredAtStart?'Already stale':r.expiredAtReview?'Expired':'Within age limit')}</div>
        <div class="dr-track" aria-hidden="true"><i style="width:${at(r.remainingMs)}%"></i><b style="left:${at(x.advanceMs)}%"></b></div>
        <small>First stale millisecond · ${esc(r.firstStaleAt)} · ${esc(r.affects.join(' + '))}</small>
        ${r.id==='history'?'<p>Limits regeneration only. The candidate under review stays fixed.</p>':''}
        ${r.expiredAtStart ? '' : `<div class="dr-jump">${btn('at-'+(r.remainingMs-1),'Last valid ms')}${btn('at-'+r.remainingMs,'First stale ms')}</div>`}
      </section>`).join('')}</div>
      <div class="dr-controls">
        <label>Seconds after evaluation <input id="dr-time" type="number" min="0" max="86400" step="0.001" required value="${x.advanceMs/1000}"></label>
        ${btn('apply','Rehearse',true)}${btn('at-0','Reset')}${btn('at-300000','+5 min')}${btn('at-900000','+15 min')}
      </div>
      <div class="dr-min">${keys.map(k=>`<div><b>${title(k)}</b><p>${badge(baseline.statuses[k])} → ${badge(x.projected.statuses[k])}</p></div>`).join('')}</div>
      <div class="dr-note">${consequences(x.projected, baseline)}</div>`;
  }
  function panel() {
    if (!state.decision) return '';
    const report = valid() && state.reviewReport;
    const clock = state.reviewTab === 'expiry';
    return `<section class="panel dr-panel" aria-label="Decision sensitivity" id="decision-review">
      <header class="panel-head"><div><h2>Decision sensitivity</h2><p>${esc(state.decision.candidateId)} · ${esc(state.decision.checkpoint)} · read-only scenarios</p></div>
      <div class="dr-tabs">${btn('fragility','Decision fragility',report && !clock)}${btn('expiry','Evidence expiry',report && clock)}</div></header>
      ${report ? `<div class="dr-body">${clock ? expiry(report) : fragility(report)}</div>
        <footer><span>Original decision unchanged · ${esc(report.decisionId.slice(-12))}</span>${btn('export','Export review JSON')}</footer>` :
        '<p class="dr-note dr-empty">Remove one receipt at a time or advance a virtual clock to see which conclusions depend on fresh evidence.</p>'}
      </section>`;
  }
  function action(name) {
    if (!state.decision || state.busy) return;
    if (name === 'export' && valid()) return showArtifact(state.reviewReport);
    if (name === 'fragility' || name === 'expiry') {
      state.reviewTab = name;
      if (valid()) { render(); return; }
    }
    let advanceMs = 0;
    if (name === 'apply') {
      const input = $('dr-time');
      if (!input.reportValidity()) return;
      advanceMs = Math.round(input.valueAsNumber * 1000);
    } else if (/^at-\d+$/.test(name)) advanceMs = Number(name.slice(3));
    const { id:decisionId, contentDigest } = state.decision;
    return run('Rechecking decision evidence', () => api('decision/review', {decisionId, advanceMs}), result => {
      if (result.decisionId !== decisionId || result.decisionDigest !== contentDigest ||
          result.snapshotDigest !== state.snapshot.digest || result.expiry.advanceMs !== advanceMs)
        throw Error('Review identity mismatch. Evaluate the candidate again.');
      state.reviewReport = result;
      message('Review ready. The saved decision and original evidence are unchanged.');
    });
  }
  return { panel, action };
};
