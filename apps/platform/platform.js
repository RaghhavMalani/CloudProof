/* CloudProof operator workspace. Views derive from one selection; verdicts come from the API. */
function legacyPlatform() {
  'use strict';
  const $ = id => document.getElementById(id);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const number = (value, digits = 1) => Number.isFinite(value) ? value.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: digits }) : '—';
  const short = (value, length = 12) => value ? String(value).slice(0, length) : 'Unavailable';
  const percent = value => Number.isFinite(value) ? `${number(value * 100, 1)}%` : '—';
  const date = value => {
    if (!value || !Number.isFinite(Date.parse(value))) return 'Time unavailable';
    return new Date(value).toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'UTC', hour12: false }) + ' UTC';
  };
  const state = { data: null, fleet: null, view: 'fleet', clusterId: null, namespace: 'cpu-stage', workloadId: 'checkout', profileId: 'F03W28', candidates: null, verification: null, candidateId: null, eventId: null, busy: null, epoch: 0, decision: null, artifact: null, artifactName: null, playTimer: null };
  const pages = {
    fleet: ['FLEET INTELLIGENCE', 'Your infrastructure, in context.', 'Inspect the fleet. Follow the evidence. Verify the next change.', 'Fleet Console'],
    optimization: ['MEASURED OPTIMIZATION', 'Less guesswork. More evidence.', 'CPU candidates grounded in observed workload history.', 'Optimization'],
    dependencies: ['DEPENDENCY INTELLIGENCE', 'Understand the reach of a change.', 'Trace the request path and the SLO that depends on it.', 'Dependencies'],
    verification: ['VERIFICATION STATUS', 'A pass is only the beginning.', 'Separate a single observation from repeated supporting evidence.', 'Verification'],
    theatre: ['RELIABILITY THEATRE', 'See the evidence unfold.', 'One workload, one candidate, one measured event. Every view stays in sync.', 'Reliability Theatre'],
  };
  function profile() { return state.data?.study.profiles.find(row => row.id === state.profileId); }
  function workload() { return state.fleet?.workloads.find(row => row.id === state.workloadId); }
  function hasStudy() {
    const original = state.data?.fleet.workloads.find(row => row.id === 'checkout');
    return state.fleet?.digest === state.data?.fleet.digest && state.workloadId === 'checkout' && workload()?.uid === original?.uid;
  }
  function candidates() { return state.verification?.candidates || state.candidates?.candidates || []; }
  function candidate() { return candidates().find(row => row.id === state.candidateId); }
  function measurements() {
    if (!hasStudy()) return [];
    const rows = state.candidateId ? profile().measurements.filter(row => row.candidateId === state.candidateId) : profile().history.historyEvidence;
    return [...rows].sort((a, b) => (a.received?.utc || '').localeCompare(b.received?.utc || '') || a.id.localeCompare(b.id));
  }
  function event() { return measurements().find(row => row.id === state.eventId) || measurements()[0] || null; }
  function isPass(row) { return Number.isFinite(row?.p99Ms) && row.p99Ms <= (profile()?.latencyTargetMs || 250) && row.errors === 0; }
  function payload(extra = {}) { return { snapshotDigest: state.fleet.digest, workloadId: state.workloadId, profileId: state.profileId, ...extra }; }
  function badge(status, label) {
    const labels = { supported: 'Repeated support', uncertain: 'Mixed / uncertain', rejected: 'Observed violations', 'observed-pass': 'Observed pass', 'needs-measurement': 'Needs measurement', ready: 'Ready', unverified: 'Not yet verified' };
    return `<span class="badge ${esc(status || 'neutral')}">${esc(label || labels[status] || status)}</span>`;
  }
  function notify(message, error = false) {
    $('message').textContent = message;
    $('message').classList.toggle('error', error);
    $('message').hidden = !message;
  }
  function stopPlayback() {
    if (state.playTimer) clearInterval(state.playTimer);
    state.playTimer = null;
  }
  function resetEvidence() {
    state.epoch += 1;
    state.candidates = null; state.verification = null; state.candidateId = null; state.eventId = null; state.artifact = null; state.decision = null;
    stopPlayback();
  }
  async function api(path, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    try {
      const response = await fetch(`/api/${path}`, { method: body === undefined ? 'GET' : 'POST', headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: controller.signal });
      let result;
      try { result = await response.json(); } catch { throw Error('The API returned an unreadable response. Start the CloudProof application server and retry.'); }
      if (!response.ok) throw Error(result?.error?.message || `Request failed (${response.status})`);
      return result;
    } catch (error) { throw error.name === 'AbortError' ? Error('The evidence request timed out. Retry when the local server is available.') : error; }
    finally { clearTimeout(timer); }
  }
  async function runAction(name, task) {
    if (state.busy) return;
    state.busy = name; const epoch = state.epoch;
    notify(`${name}…`); render();
    try { const result = await task(); if (epoch !== state.epoch) return; return result; }
    catch (error) { if (epoch === state.epoch) notify(error.message, true); }
    finally { state.busy = null; render(); }
  }
  function options(rows, selected, label = row => row.displayName || row.name || row.id) {
    return rows.map(row => `<option value="${esc(row.id)}" ${row.id === selected ? 'selected' : ''}>${esc(label(row))}</option>`).join('');
  }
  function renderContext() {
    $('cluster-select').innerHTML = options(state.fleet.clusters, state.clusterId);
    const namespaces = state.fleet.namespaces.filter(row => row.clusterId === state.clusterId);
    $('namespace-select').innerHTML = namespaces.map(row => `<option value="${esc(row.name)}" ${row.name === state.namespace ? 'selected' : ''}>${esc(row.name)}</option>`).join('');
    const visible = state.fleet.workloads.filter(row => row.clusterId === state.clusterId && row.namespace === state.namespace);
    $('workload-select').innerHTML = visible.length ? options(visible, state.workloadId) : '<option value="">No workloads</option>';
    $('profile-select').innerHTML = hasStudy() ? options(state.data.study.profiles, state.profileId, row => `${row.id} · ${row.rateRps} rps / ${row.workCpuMs} ms CPU`) : '<option value="">No matching telemetry</option>';
    $('profile-select').disabled = !hasStudy() || Boolean(state.busy);
    $('context-source').textContent = state.fleet.source.kind === 'historical-study' ? 'Retained staging evidence' : state.fleet.source.label;
    const historical = state.fleet.source.kind === 'historical-study';
    $('top-source').textContent = historical ? 'Retained study · read only' : state.fleet.source.kind === 'live-kubernetes' ? 'Kubernetes · read only' : 'Imported fixture';
    $('source-banner').innerHTML = `${badge(state.fleet.stale ? 'stale' : 'neutral', historical ? 'HISTORICAL SNAPSHOT' : state.fleet.stale ? 'STALE SNAPSHOT' : state.fleet.source.kind === 'live-kubernetes' ? 'LIVE INVENTORY' : 'IMPORTED FIXTURE')}<span>${historical ? 'Real staging measurements, collected ' : 'Inventory collected '}${esc(date(state.fleet.observedAt))}. ${historical ? 'The study cluster was cleaned up. ' : ''}${state.fleet.stale ? '<strong>Refresh before any current capacity decision.</strong>' : 'Read-only inventory; workload telemetry is separate.'}</span>`;
    $('revision-footer').textContent = state.data.repositoryState?.dirty
      ? `base ${short(state.data.repositoryRevision)} · working tree ${short(state.data.repositoryState.sourceDigest)} · advisory only`
      : `revision ${short(state.data.repositoryRevision)} · advisory only`;
    $('generate-top').disabled = !hasStudy() || Boolean(state.busy);
    $('generate-top').textContent = state.busy === 'Generating candidates' ? 'Generating…' : state.candidates ? 'Regenerate candidates ↗' : 'Generate candidates ↗';
    $('export-top').disabled = candidate()?.status !== 'supported' || Boolean(state.busy);
    $('verification-count').textContent = state.verification ? String(state.verification.candidates.length) : '—';
  }
  function render() {
    if (!state.data) return;
    const page = pages[state.view];
    $('page-eyebrow').textContent = page[0]; $('page-title').textContent = page[1]; $('page-subtitle').textContent = page[2]; $('breadcrumb-current').textContent = page[3];
    document.title = `CloudProof · ${page[3]}`;
    document.querySelectorAll('[data-view]').forEach(button => button.setAttribute('aria-current', button.dataset.view === state.view ? 'page' : 'false'));
    renderContext();
    $('view-content').innerHTML = state.view === 'fleet' ? fleetView() : state.view === 'optimization' ? optimizationView() : state.view === 'dependencies' ? dependencyView() : state.view === 'verification' ? verificationView() : theatreView();
    document.querySelectorAll('[data-action]').forEach(button => { if (['generate', 'verify', 'export', 'argocd'].includes(button.dataset.action)) button.disabled = Boolean(state.busy) || (['generate', 'verify'].includes(button.dataset.action) && !hasStudy()) || (button.dataset.action === 'verify' && !state.candidates) || (['export', 'argocd'].includes(button.dataset.action) && candidate()?.status !== 'supported'); });
    document.querySelectorAll('[data-workload-row]').forEach(row => row.setAttribute('aria-selected', String(row.dataset.workloadRow === state.workloadId)));
  }
  function metric(label, value, unit, note) { return `<article class="metric"><div class="metric-label">${esc(label)}<span aria-hidden="true">↗</span></div><div class="metric-number">${esc(value)}${unit ? `<small>${esc(unit)}</small>` : ''}</div><div class="metric-note">${note}</div></article>`; }
  function metricGrid() {
    const w = workload(), p = profile(), e = event();
    if (state.view === 'fleet') return `<section class="metric-grid" aria-label="Selected fleet metrics">${metric('Workloads in scope', state.fleet.workloads.filter(row => row.clusterId === state.clusterId).length, '', `${state.fleet.nodes.length} retained nodes · deployment inventory`)}${metric('Selected CPU limit', w ? number(w.resources.limitCpuM, 0) : '—', 'mCPU', 'Configured quota · snapshot value')}${metric('Measured mean CPU', hasStudy() ? number(p.history.baselineMeanCpuM) : '—', 'mCPU', hasStudy() ? '2 baseline windows · 1000m limit' : 'No matching CPU history connected')}${metric('Observed baseline p99', hasStudy() ? number(Math.max(...p.history.historyEvidence.map(row => row.p99Ms))) : '—', 'ms', hasStudy() ? `Highest of 2 windows · SLO ≤ ${p.latencyTargetMs} ms` : 'No matching latency telemetry')}</section>`;
    return `<section class="metric-grid" aria-label="Selected evidence metrics">${metric('Selected CPU limit', candidate() ? candidate().cpuLimitM : w?.resources.limitCpuM ?? '—', 'mCPU', candidate() ? 'Candidate limit · not a request reduction' : 'Current snapshot configuration')}${metric('Selected window p99', e ? number(e.p99Ms) : '—', 'ms', e ? `${isPass(e) ? 'Observed pass' : 'Observed violation'} · SLO ≤ ${p.latencyTargetMs} ms` : 'No matching telemetry')}${metric('Independent windows', measurements().length || '—', '', state.candidateId ? 'Candidate reference windows' : 'Shared baseline CPU windows')}${metric('CPU request change', hasStudy() ? '0' : '—', 'mCPU', hasStudy() ? 'Requests remain 100m · billing unproven' : 'Measured candidates unavailable')}</section>`;
  }
  function panel(title, subtitle, body, right = '', className = '') { return `<section class="panel ${className}"><header class="panel-head"><div><h2>${title}</h2>${subtitle ? `<p>${subtitle}</p>` : ''}</div>${right}</header>${body}</section>`; }
  function empty(title, copy, action = '') { return `<div class="empty-state"><span class="empty-symbol" aria-hidden="true">◇</span><h3>${esc(title)}</h3><p>${esc(copy)}</p>${action}</div>`; }
  function noTelemetry() { return empty('No matching telemetry', 'This workload has inventory, but no measured CPU history linked to its exact identity. Connect matching history before generating an optimization recommendation.', `<button class="button" data-action="restore-study" type="button">Open retained Checkout study</button>`); }
  function topology(large = false) {
    const e = event(), c = candidate();
    const historical = state.fleet.source.kind === 'historical-study';
    if (!historical) return panel('Dependency topology', 'Workload-specific traces are not connected', noTelemetry(), badge('needs-measurement'));
    const apiClass = state.workloadId === 'checkout' ? `active ${e && state.candidateId ? isPass(e) ? 'pass' : 'fail' : ''}` : '';
    const apiMetric = hasStudy() && e ? `${number(e.p99Ms)} ms p99${state.candidateId ? ` · ${c?.cpuLimitM || e.cpuLimitM}m` : ' · baseline'}` : 'CPU history not selected';
    const svg = `<div class="topology-frame"><svg class="topology-svg" viewBox="0 0 640 215" role="img" aria-label="Observed request dependency from GET checkout through frontend to Checkout API"><defs><marker id="edge-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M0 0 10 5 0 10" fill="#9a835b"/></marker></defs><text x="22" y="23" class="graph-kicker">OBSERVED REQUEST PATH</text><path class="graph-edge" d="M174 103H242" marker-end="url(#edge-arrow)"/><path class="graph-edge" d="M397 103H463" marker-end="url(#edge-arrow)"/><text x="203" y="87" text-anchor="middle" class="graph-edge-label">HTTP</text><text x="431" y="87" text-anchor="middle" class="graph-edge-label">/work</text><g class="graph-button" role="button" tabindex="0" data-select-workload="frontend" aria-label="Select checkout frontend"><rect class="graph-node" x="22" y="69" width="152" height="70" rx="6"/><text x="39" y="90" class="graph-meta">ENTRYPOINT</text><text x="39" y="111" class="graph-label">GET /checkout</text><circle class="flow-point" cx="156" cy="85" r="2"/></g><g class="graph-button" role="button" tabindex="0" data-select-workload="frontend" aria-label="Select Frontend workload"><rect class="graph-node ${state.workloadId === 'frontend' ? 'active' : ''}" x="243" y="69" width="154" height="70" rx="6"/><text x="260" y="90" class="graph-meta">SERVICE · CPU-STAGE</text><text x="260" y="111" class="graph-label">frontend</text><circle fill="#8ead96" cx="379" cy="85" r="2"/></g><g class="graph-button" role="button" tabindex="0" data-select-workload="checkout" aria-label="Select Checkout API workload"><rect class="graph-node ${apiClass}" x="465" y="61" width="153" height="87" rx="6"/><text x="482" y="82" class="graph-meta">SELECTED WORKLOAD</text><text x="482" y="103" class="graph-label">Checkout API</text><text x="482" y="126" class="graph-meta">${esc(apiMetric)}</text><circle fill="${e && state.candidateId ? isPass(e) ? '#9ac4aa' : '#df9b91' : '#d8b377'}" cx="599" cy="78" r="2"/></g><path d="M98 144v23h443v-14" fill="none" stroke="#65573c" stroke-dasharray="3 3" stroke-width=".7"/><text x="320" y="187" text-anchor="middle" class="graph-meta">CHECKOUT SLO · scheduled-arrival p99 ≤ ${profile()?.latencyTargetMs || 250} ms · zero errors</text></svg><div class="legend"><span><i></i>Traced request dependency</span><span><i class="dashed"></i>Affected SLO scope</span></div></div>`;
    return panel('Dependency topology', 'Trace-backed relationships · select a service to inspect', svg + `<div class="panel-footer"><span>frontend /checkout <strong>→</strong> api /work</span><button class="button text small" type="button" data-navigate="dependencies">Inspect impact ↗</button></div>`, badge('neutral', '2 SERVICES'), large ? 'large-topology' : '');
  }
  function cube(cx, cy, width, depth, height, label, selected, status, workloadId) {
    const x = cx, y = cy, w = width, d = depth, h = height;
    return `<g class="graph-button ${selected ? 'iso-selected' : ''} ${status || ''}" role="button" tabindex="0" data-select-workload="${esc(workloadId)}" aria-label="Select ${esc(label)} in infrastructure miniature"><path class="iso-front" d="M${x - w},${y} ${x},${y + d} ${x},${y + d - h} ${x - w},${y - h}Z"/><path class="iso-side" d="M${x},${y + d} ${x + w},${y} ${x + w},${y - h} ${x},${y + d - h}Z"/><path class="iso-top" d="M${x - w},${y - h} ${x},${y - d - h} ${x + w},${y - h} ${x},${y + d - h}Z"/><path d="M${x - w + 7},${y - h + 12} l${w - 14},${d - 7}" fill="none" stroke="#dedac5" stroke-width="1" opacity=".45"/><text x="${x}" y="${y + d + 22}" text-anchor="middle">${esc(label)}</text></g>`;
  }
  function miniature() {
    const historical = state.fleet.source.kind === 'historical-study';
    if (!historical) return panel('Infrastructure miniature', 'Logical layout requires linked workload relationships', noTelemetry());
    const e = event(), status = e && state.candidateId ? isPass(e) ? 'iso-passed' : 'iso-failed' : '';
    const svg = `<div class="miniature-wrap"><span class="viewport-note">ISOMETRIC VIEW · LOGICAL SCHEMATIC</span><svg class="miniature-svg" viewBox="0 0 430 245" role="img" aria-label="Synchronized logical miniature of the frontend and Checkout API"><path class="iso-base-side" d="M45 137 214 222 385 137v12l-171 85-169-85Z"/><path class="iso-base-top" d="M45 137 215 52 385 137 215 222Z"/><g class="iso-platform-line"><path d="m79 120 170 85m-136-102 170 85m-136-102 170 85m-136-102 170 85m-136-102 170 85M79 154 249 69M113 171 283 86M147 188 317 103M181 205 351 120"/></g><path class="iso-connection" d="M140 137 196 166 284 122"/>${cube(142, 130, 37, 19, 43, 'frontend', state.workloadId === 'frontend', '', 'frontend')}${cube(281, 120, 42, 21, 60, 'Checkout API', state.workloadId === 'checkout', state.workloadId === 'checkout' ? status : '', 'checkout')}<path d="M40 194h28m-14-14v28" stroke="#68736d" stroke-width=".7"/><text x="40" y="224" font-size="7">${state.fleet.nodes.length} NODES · ${state.fleet.workloads.length} WORKLOADS</text></svg></div>`;
    return panel('Infrastructure miniature', 'Shared selection with topology and measured events', svg + `<div class="panel-footer"><span>Logical layout. Physical placement is not inferred.</span><span class="mono">${esc(state.candidateId || 'BASELINE')}</span></div>`, `<span class="mono muted" style="font-size:8px">3D</span>`);
  }
  function fleetTable() {
    const rows = state.fleet.workloads.filter(row => row.clusterId === state.clusterId && row.namespace === state.namespace);
    const body = rows.length ? `<div class="table-scroll"><table class="data-table"><thead><tr><th>WORKLOAD</th><th>STATUS</th><th>REPLICAS</th><th>CPU REQUEST</th><th>CPU LIMIT</th><th>HISTORY</th></tr></thead><tbody>${rows.map(row => `<tr class="selectable ${row.id === state.workloadId ? 'selected' : ''}" data-workload-row="${esc(row.id)}" tabindex="0" role="row"><td class="name-cell"><button class="button text small" type="button" data-select-workload="${esc(row.id)}"><span class="row-radio"></span>${esc(row.displayName)}</button><small>${esc(row.namespace)} / ${esc(row.name)}</small></td><td>${badge(row.status === 'ready' ? 'ready' : 'neutral', row.status)}</td><td class="mono">${row.readyReplicas} / ${row.replicas}</td><td class="mono">${number(row.resources.requestCpuM, 0)}m</td><td class="mono">${number(row.resources.limitCpuM, 0)}m</td><td>${row.id === 'checkout' && state.fleet.digest === state.data.fleet.digest ? '<span class="amber-text">Linked study</span>' : '<span class="muted">Not connected</span>'}</td></tr>`).join('')}</tbody></table></div>` : empty('No workloads in this namespace', 'Choose another namespace or connect a snapshot containing Deployment inventory.');
    return panel('Workload inventory', 'Resources and readiness at the recorded snapshot', body, `<span class="mono muted" style="font-size:8px">${rows.length} DEPLOYMENTS</span>`);
  }
  function capacityPanel() {
    const body = `<div class="capacity-list">${state.fleet.nodes.filter(node => node.clusterId === state.clusterId).map(node => `<div class="capacity-row"><div class="capacity-name"><span>${esc(node.name.split('-').slice(-2).join('-'))}</span><small>${node.ready ? 'READY' : 'NOT READY'}</small></div><div class="capacity-bar"><span style="width:${Math.min(100, Math.max(0, node.allocatedCpuM / node.allocatableCpuM * 100))}%"></span></div><div class="capacity-detail"><span>${number(node.allocatedCpuM / 1000, 2)} / ${number(node.allocatableCpuM / 1000, 0)} vCPU reserved</span><span>${number(node.availableCpuM / 1000, 2)} unreserved</span></div></div>`).join('')}</div><div class="annotation-row">Request accounting only. Node eligibility, taints and placement constraints still apply. Provider billing is not connected.</div>`;
    return panel('Cluster capacity', 'Recorded Kubernetes request reservations', body, badge(state.fleet.stale ? 'stale' : 'neutral', state.fleet.stale ? 'STALE' : 'READ ONLY'));
  }
  function decisionPanel() {
    if (!hasStudy()) return panel('Optimization readiness', 'Matching telemetry required', noTelemetry());
    const c = candidate();
    const title = !state.candidates ? 'Start with measured history' : !state.verification ? 'Candidates need verification' : c?.status === 'supported' ? `${c.cpuLimitM}m has repeated support` : c?.status === 'uncertain' ? `${c.cpuLimitM}m has conflicting windows` : c?.status === 'rejected' ? `${c.cpuLimitM}m violates the observed target` : 'Another measurement is required';
    const description = c?.reason || (state.candidates ? 'The candidate grid is grounded in measured CPU usage. Re-evaluate the independent reference windows before preparing a decision.' : `${number(profile().history.baselineMeanCpuM)}m mean CPU was observed across two baseline windows. Generate candidates from the frozen study grid, then inspect their independent staging evidence.`);
    const body = `<div class="decision-body"><div class="decision-title"><span class="decision-symbol" aria-hidden="true">${c?.status === 'supported' ? '✓' : c?.status === 'uncertain' ? '≈' : '↗'}</span><div><h3>${esc(title)}</h3><p>${esc(profile().id)} · ${profile().rateRps} rps · ${profile().workCpuMs} ms CPU/request</p></div></div><p class="decision-description">${esc(description)}</p><div class="decision-stat-grid"><div><small>CPU request change</small><strong>0m</strong></div><div><small>Cloud billing evidence</small><strong style="font-size:11px;color:#929ca6">Not connected</strong></div></div><div class="decision-actions">${!state.candidates ? '<button type="button" class="button amber" data-action="generate">Generate candidates ↗</button>' : !state.verification ? '<button type="button" class="button amber" data-action="verify">Run verification ↗</button>' : c?.status === 'supported' ? '<button type="button" class="button amber" data-action="export">Export decision ↓</button><button type="button" class="button" data-action="argocd">Prepare Argo review</button>' : `<button type="button" class="button amber" data-select-candidate="${esc(state.verification.selectedCandidateId || '')}" ${!state.verification.selectedCandidateId ? 'disabled' : ''}>Inspect supported alternative ↗</button><button type="button" class="button" data-navigate="theatre">Inspect evidence</button>`}</div><p class="disclaimer">Historical staging support. Current placement, candidate commit and Argo render require separate operator verification.</p></div>`;
    return panel('Decision workspace', 'Evidence-guided · advisory only', body, c?.status ? badge(c.status) : badge('neutral', 'NOT VERIFIED'));
  }
  function identityPanel() {
    const c = candidate(), e = event(), w = workload();
    const list = [['Repository base revision', state.data.repositoryRevision], ['Working tree', state.data.repositoryState?.dirty ? `Uncommitted · ${state.data.repositoryState.sourceDigest}` : state.data.repositoryState ? `Clean · ${state.data.repositoryState.sourceDigest}` : 'Source digest not supplied'], ['Candidate Git/render proof', state.data.candidateCommitVerified ? 'Verified by server' : 'Not verified · operator review required'], ['Workload UID', w?.uid], ['Resource version', w?.resourceVersion], ['Snapshot SHA-256', state.fleet.digest], ['Study run', hasStudy() ? state.data.study.runId : 'No matching study'], ['Candidate manifest', c?.manifestSha256 || 'Generate and select a candidate'], ['Window SHA-256', e?.sha256 || 'No measured window selected']];
    return `<details class="identity-details"><summary>Inspect exact revision, manifest and evidence identity</summary><dl class="identity-list">${list.map(([key, value]) => `<dt>${esc(key)}</dt><dd>${esc(value)}</dd>`).join('')}</dl></details>`;
  }
  function fleetView() {
    return metricGrid() + `<div class="grid-two">${topology()}${miniature()}</div><div class="grid-two">${fleetTable()}${capacityPanel()}</div><div class="grid-two">${panel('Next change', 'One workflow from observed workload to advisory review', `<div class="pipeline"><div class="pipeline-step complete"><i>01</i>Inspect fleet</div><div class="pipeline-step ${state.candidates ? 'complete' : ''}"><i>02</i>Generate</div><div class="pipeline-step ${state.verification ? 'complete' : ''}"><i>03</i>Verify</div><div class="pipeline-step ${candidate()?.status === 'supported' ? 'complete' : ''}"><i>04</i>Review</div></div>${identityPanel()}`)}${decisionPanel()}</div>`;
  }
  function candidateTable() {
    if (!hasStudy()) return panel('CPU candidate limits', 'Matching history and identity required', noTelemetry());
    if (!state.candidates) return panel('CPU candidate limits', 'Start from measured workload history', empty('Generate a measured candidate set', 'The frozen study evaluated 100, 150, 200, 250 and 300m limits. CPU requests remain fixed at 100m.', '<button class="button amber" data-action="generate" type="button">Generate candidates ↗</button>'));
    return panel('CPU candidate limits', 'Measured protocol grid · lower quota is not a billing saving', `<div class="table-scroll"><table class="data-table" aria-label="CPU optimization candidates"><thead><tr><th>CPU LIMIT</th><th>LIMIT CHANGE</th><th>REQUEST CHANGE</th><th>REFERENCE P99</th><th>VERIFICATION</th></tr></thead><tbody>${candidates().map(row => {
      const windows = profile().measurements.filter(window => window.candidateId === row.id);
      return `<tr data-candidate-row="${esc(row.id)}" class="selectable ${row.id === state.candidateId ? 'selected' : ''}" tabindex="0" aria-selected="${row.id === state.candidateId}"><td class="name-cell"><button class="button text small" data-select-candidate="${esc(row.id)}" type="button"><span class="row-radio"></span><span class="mono">${row.cpuLimitM}m</span></button></td><td class="mono">${row.limitDeltaCpuM}m</td><td class="mono">0m</td><td class="mono">${number(Math.min(...windows.map(w => w.p99Ms)))}–${number(Math.max(...windows.map(w => w.p99Ms)))} ms</td><td>${badge(row.status || 'neutral', row.status ? null : 'Not yet verified')}</td></tr>`;
    }).join('')}</tbody></table></div><div class="panel-footer"><span>Baseline limit ${profile().history.baselineLimitCpuM}m · request ${profile().history.requestCpuM}m</span><button class="button text small" type="button" data-action="verify">Run verification ↗</button></div>`, `<span class="mono muted" style="font-size:8px">${candidates().length} CANDIDATES</span>`);
  }
  function latencyPlot() {
    if (!hasStudy()) return panel('Independent reference latency', 'No matching measurements', noTelemetry());
    const p = profile(), maximum = Math.max(p.latencyTargetMs * 1.4, ...p.measurements.map(row => row.p99Ms)) * 1.05;
    const y = value => 170 - value / maximum * 137;
    const ticks = [0, maximum / 2, maximum];
    const columns = p.candidates.map((row, index) => {
      const x = 83 + index * 95;
      const windows = p.measurements.filter(window => window.candidateId === row.id);
      return `<g class="graph-button" data-select-candidate="${esc(row.id)}" tabindex="0" role="button" aria-label="Inspect ${row.cpuLimitM}m reference windows"><rect class="${state.candidateId === row.id ? 'selected-column' : 'chart-column'}" x="${x - 27}" y="25" width="54" height="150" rx="4"/>${windows.map((window, i) => `<circle class="${isPass(window) ? 'pass-dot' : 'fail-dot'}" cx="${x + (i - (windows.length - 1) / 2) * 6}" cy="${y(window.p99Ms)}" r="4"><title>${esc(window.id)}: ${number(window.p99Ms)} ms</title></circle>`).join('')}<text x="${x}" y="194" text-anchor="middle">${row.cpuLimitM}m</text></g>`;
    }).join('');
    return panel('Independent reference latency', 'Each point is a real staging window · scheduled-arrival p99', `<svg viewBox="0 0 560 212" class="latency-chart" role="img" aria-label="Measured candidate latency compared to the 250 millisecond SLO">${ticks.map(tick => `<path class="gridline" d="M46 ${y(tick)}H545"/><text x="37" y="${y(tick) + 3}" text-anchor="end">${number(tick, 0)}</text>`).join('')}${columns}<path class="slo-line" d="M46 ${y(p.latencyTargetMs)}H545"/><text x="542" y="${y(p.latencyTargetMs) - 6}" text-anchor="end" style="fill:#c3a573">SLO ${p.latencyTargetMs} ms</text></svg><div class="chart-note">Green: observed pass · red: observed violation. Small finite windows do not estimate a production tail distribution.</div>`);
  }
  function baselinePanel() {
    if (!hasStudy()) return '';
    return panel('Published policy baselines', 'Original guided and cheapest-first results · unchanged', `<p class="baseline-note">These are policy-session observations. A local certificate or a single passing test is separate from repeated reference support.</p><div class="table-scroll"><table class="data-table"><thead><tr><th>POLICY</th><th>BUDGET</th><th>TESTS</th><th>OBSERVED CHOICE</th><th>ACTUAL STAGING</th></tr></thead><tbody>${profile().baselines.map(row => `<tr><td class="name-cell">${row.policy === 'fixed-order' ? 'Cheapest-first' : 'Decision-guided'}</td><td class="mono">${row.budget}</td><td class="mono">${row.testsRun}</td><td class="mono">${row.decision.cpuLimitM ? `${row.decision.cpuLimitM}m` : esc(row.decision.status)}</td><td class="mono">${number(row.actualStagingElapsedSeconds)} s</td></tr>`).join('')}</tbody></table></div>`);
  }
  function optimizationView() { return metricGrid() + `<div class="grid-two">${candidateTable()}${decisionPanel()}</div><div class="grid-two">${latencyPlot()}${panel('Measurement foundation', 'Actual retained workload history', hasStudy() ? `<div class="panel-body"><p class="explanation">${number(profile().history.baselineMeanCpuM)}m baseline mean CPU. Two shared history windows at a 1000m limit. The guided starting threshold is 1.25 × observed mean CPU; all lower candidates remain explicit tests.</p><dl class="identity-list"><dt>Profile</dt><dd>${esc(profile().id)}</dd><dt>Offered load</dt><dd>${profile().rateRps} requests/s</dd><dt>CPU work</dt><dd>${profile().workCpuMs} ms / request</dd><dt>SLO</dt><dd>p99 ≤ ${profile().latencyTargetMs} ms; zero errors</dd><dt>Candidate scope</dt><dd>CPU limits only; requests remain 100m</dd></dl></div>${identityPanel()}` : noTelemetry())}</div><div class="section-gap">${baselinePanel()}</div>`; }
  function dependencyView() {
    const observed = state.fleet.source.kind === 'historical-study';
    return metricGrid() + `<div class="grid-two">${topology(true)}${miniature()}</div><div class="grid-two">${panel('Affected request path', 'A caller inherits its callee’s latency exposure', observed ? `<div class="panel-body"><div class="impact-path"><span>GET /checkout</span><b>→</b><span>frontend</span><b>→</b><span>api /work</span></div><p class="explanation">The retained trace joins caller and server spans along this path. Changing API quota can affect frontend checkout response time and its scheduled-arrival p99 target. The relationship identifies change impact; it does not predict a latency value.</p><div class="tiny-cards"><div class="tiny-card"><p>Observed services</p><strong>2</strong><small>frontend and api</small></div><div class="tiny-card"><p>Affected target</p><strong>${profile()?.latencyTargetMs || 250} ms</strong><small>checkout p99</small></div><div class="tiny-card"><p>Error target</p><strong>0</strong><small>errors per window</small></div></div></div>` : noTelemetry())}${panel('Resource contention', 'Keep measured calls separate from placement hypotheses', `<div class="panel-body"><p class="explanation">CPU reservations and quota are different constraints. A candidate can fit the scheduler while throttling increases checkout latency. Shared-node placement could introduce contention, but this trace does not measure causal interference between workloads.</p><p class="explanation">${state.data.dependencies?.edges.some(row => row.kind === 'contention') && observed ? 'The dependency evidence includes explicitly modeled co-location edges. They are not measured contention events.' : 'No contention edge is asserted for this selected snapshot. Collect pod placement and contention measurements to extend the graph.'}</p><button class="button" type="button" data-navigate="theatre">Open synchronized evidence ↗</button></div>`, badge('neutral', 'CONTENTION UNMEASURED'))}</div>`;
  }
  function verificationView() {
    const c = candidate();
    const workflow = panel('Conservative staging verification', 'Re-evaluate retained measurements; no new live test is executed', `<div class="pipeline"><div class="pipeline-step complete"><i>✓</i>Source identity</div><div class="pipeline-step ${state.candidates ? 'complete' : ''}"><i>02</i>Candidate grid</div><div class="pipeline-step ${state.verification ? 'complete' : ''}"><i>03</i>Window checks</div><div class="pipeline-step ${c?.status === 'supported' ? 'complete' : ''}"><i>04</i>Advisory review</div></div><div class="panel-body"><div class="decision-actions"><button class="button amber" type="button" data-action="${state.candidates ? 'verify' : 'generate'}">${state.busy ? esc(state.busy) + '…' : state.candidates ? 'Run verification ↗' : 'Generate candidates first ↗'}</button><span class="disclaimer">Source hashes, exact candidate resources, latency and errors remain bound.</span></div></div>`, badge('neutral', 'HISTORICAL RE-EVALUATION'));
    const next = c?.nextTests || ['Generate candidates and run conservative reference verification.', 'Inspect independent windows, including every observed violation.'];
    return metricGrid() + `<div class="section-gap">${workflow}</div><div class="grid-two">${candidateTable()}${decisionPanel()}</div><div class="grid-two">${panel('What this verdict means', 'Single observations remain distinct from repeated support', `<div class="panel-body"><ul class="next-tests"><li><strong>Observed pass:</strong> a window met the target; more matching evidence is needed.</li><li><strong>Repeated support:</strong> all required independent reference windows passed for the recorded conditions.</li><li><strong>Mixed / uncertain:</strong> pass and fail windows disagree, or near-SLO replication is incomplete.</li><li><strong>Observed violations:</strong> a candidate failed its measured target.</li><li><strong>Needs measurement:</strong> missing, stale or mismatched evidence cannot approve a change.</li></ul><p class="disclaimer">The frozen near-boundary rule requires at least five matching windows. Production approval is always false in this workspace.</p></div>`)}${panel('Next recommended tests', c ? `${c.cpuLimitM}m candidate · ${c.status || 'unverified'}` : 'Complete the measured workflow', `<div class="panel-body"><ul class="next-tests">${next.map(text => `<li>${esc(text)}</li>`).join('')}</ul><button class="button" type="button" data-navigate="theatre">Inspect the measured windows ↗</button></div>${identityPanel()}`)}</div>`;
  }
  function timeline() {
    const rows = measurements(), selected = event();
    return panel('Measured event timeline', state.candidateId ? `${state.candidateId} · independent reference receipts` : 'Shared history windows · recorded measurement receipts', rows.length ? `<div class="timeline">${rows.map((row, index) => `<button class="timeline-event ${isPass(row) ? '' : 'violation'} ${selected?.id === row.id ? 'active' : ''}" type="button" data-select-event="${esc(row.id)}" aria-pressed="${selected?.id === row.id}"><span class="timeline-main"><strong>${esc(row.id)}</strong><small>${esc(date(row.received?.utc))} · ${esc(row.role || 'baseline history')}</small></span><span class="timeline-latency ${isPass(row) ? '' : 'amber-text'}">${number(row.p99Ms)} ms<small>${isPass(row) ? 'OBSERVED PASS' : 'SLO VIOLATION'}</small></span></button>`).join('')}</div><div class="panel-footer"><span>Playback changes selection only.</span><button class="button text small" type="button" data-action="play">${state.playTimer ? 'Pause playback Ⅱ' : 'Play receipts ▷'}</button></div>` : noTelemetry(), `<span class="mono muted" style="font-size:8px">${rows.length} WINDOWS</span>`);
  }
  function windowPanel() {
    const e = event();
    if (!e) return panel('Measured window', 'No selected measurement', noTelemetry());
    return panel('Selected measurement', 'The same event drives topology, miniature and metrics', `<div class="window-detail-title"><code>${esc(e.id)}</code>${badge(isPass(e) ? 'observed-pass' : 'observed-violation', isPass(e) ? 'Observed pass' : 'Observed violation')}</div><div class="window-detail"><div><span>Scheduled-arrival p99</span><strong>${number(e.p99Ms)} <small>ms</small></strong></div><div><span>Mean CPU usage</span><strong>${number(e.meanCpuM)} <small>m</small></strong></div><div><span>Throttled periods</span><strong>${percent(e.throttledPeriodFraction)}</strong></div><div><span>Observed errors</span><strong>${number(e.errors, 0)}</strong></div></div><div class="panel-body"><dl class="identity-list"><dt>Raw measurement</dt><dd>${esc(e.path)}</dd><dt>SHA-256</dt><dd>${esc(e.sha256)}</dd><dt>Receipt time</dt><dd>${esc(e.received?.utc)}</dd><dt>Staging manifest</dt><dd>${esc(e.stagedManifestSha256)}</dd></dl><p class="disclaimer">A finite staging observation for this code, load and host. It is not a new test or an estimate of production safety.</p></div>`);
  }
  function theatreView() {
    const selector = state.candidates ? `<label class="field-label" for="theatre-candidate" style="margin:0">Candidate <select id="theatre-candidate" aria-label="Reliability Theatre candidate">${options(candidates(), state.candidateId, row => `${row.cpuLimitM}m${row.status ? ' · ' + row.status : ''}`)}</select></label>` : '<button class="button small" data-action="generate" type="button">Generate candidates ↗</button>';
    return metricGrid() + `<div class="section-gap">${panel('Reliability Theatre', 'Retained evidence playback · synchronized selection', `<div class="panel-body"><p class="explanation" style="margin-bottom:0">Select a candidate or a receipt to inspect exactly what was measured. Graph colors show the selected observation; they do not simulate unobserved outcomes.</p></div>`, selector)}</div><div class="theatre-grid"><div class="theatre-left"><div class="grid-two grid-equal" style="margin-bottom:0">${topology()}${miniature()}</div>${windowPanel()}${decisionPanel()}</div>${timeline()}</div>`;
  }
  function selectWorkload(id) {
    const row = state.fleet.workloads.find(item => item.id === id);
    if (!row || row.id === state.workloadId) return;
    resetEvidence(); state.workloadId = row.id; state.namespace = row.namespace; state.clusterId = row.clusterId;
    notify(hasStudy() ? 'Checkout study selected. Generate candidates to begin.' : 'Inventory selected. Matching CPU history is not connected.'); render();
  }
  function selectCandidate(id) {
    if (!id || !candidates().some(row => row.id === id)) return;
    state.epoch += 1;
    stopPlayback(); state.candidateId = id; state.eventId = null; state.artifact = null; state.decision = null;
    const row = candidate();
    notify(row.status ? `${row.cpuLimitM}m: ${row.reason}` : `${row.cpuLimitM}m selected. Run verification to evaluate its repeated reference windows.`);
    render();
  }
  function selectEvent(id) {
    if (!measurements().some(row => row.id === id)) return;
    state.eventId = id; render();
  }
  function useFleet(fleet) {
    resetEvidence(); state.fleet = fleet; state.clusterId = fleet.clusters[0]?.id || ''; state.workloadId = fleet.workloads.find(row => row.id === 'checkout')?.id || fleet.workloads[0]?.id || '';
    state.namespace = fleet.workloads.find(row => row.id === state.workloadId)?.namespace || fleet.namespaces[0]?.name || '';
    state.view = 'fleet'; notify('Fleet inventory selected. Source and collection time are shown above.'); render();
  }
  function showArtifact(artifact, name, title, note) {
    state.artifact = artifact; state.artifactName = name;
    $('artifact-title').textContent = title; $('artifact-note').textContent = note;
    $('artifact-preview').textContent = JSON.stringify(artifact, null, 2);
    if (!$('artifact-dialog').open) $('artifact-dialog').showModal();
  }
  function download() {
    if (!state.artifact) return;
    const blob = new Blob([JSON.stringify(state.artifact, null, 2) + '\n'], { type: 'application/json' });
    const url = URL.createObjectURL(blob), anchor = document.createElement('a');
    anchor.href = url; anchor.download = state.artifactName || 'cloudproof-decision.json'; document.body.append(anchor); anchor.click(); anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  async function action(name) {
    if (name === 'connections') { $('connection-error').hidden = true; $('connections-dialog').showModal(); return; }
    if (name === 'close-connections') { $('connections-dialog').close(); return; }
    if (name === 'close-artifact') { $('artifact-dialog').close(); return; }
    if (name === 'download-artifact') { download(); return; }
    if (name === 'restore-study') { useFleet(state.data.fleet); if ($('connections-dialog').open) $('connections-dialog').close(); return; }
    if (name === 'generate') {
      if (!hasStudy()) return notify('No matching measured CPU history is connected to this workload.', true);
      const context = payload();
      const result = await runAction('Generating candidates', () => api('candidates', context));
      if (result) { stopPlayback(); state.candidates = result; state.verification = null; state.decision = null; state.candidateId = result.candidates[0]?.id || null; state.eventId = null; state.view = 'optimization'; notify(`${result.candidates.length} candidate CPU limits generated from measured history. CPU requests remain unchanged.`); render(); }
      return;
    }
    if (name === 'verify') {
      if (!state.candidates || !hasStudy()) return notify('Generate candidates from matching measured history first.', true);
      const result = await runAction('Verifying retained evidence', () => api('verify', payload()));
      if (result) { state.verification = result; state.decision = null; state.view = 'verification'; notify(result.selectedCandidateId ? `Verification complete. ${result.selectedCandidateId} is the lowest historically supported alternative; inspect every uncertain or rejected candidate.` : 'Verification complete. No supported candidate is available under these measurements.'); render(); }
      return;
    }
    if (name === 'export' || name === 'argocd') {
      if (candidate()?.status !== 'supported') return notify('Select a candidate with repeated supporting evidence before preparing an advisory artifact.', true);
      const context = payload({ candidateId: state.candidateId, ...(name === 'argocd' && state.decision ? { bundle: state.decision } : {}) });
      const result = await runAction(name === 'export' ? 'Building exact-identity decision' : 'Preparing advisory Argo review', () => api(name === 'export' ? 'decision' : 'argocd', context));
      if (result) {
        if (name === 'export') state.decision = result;
        const filename = `cloudproof-${name === 'export' ? 'decision' : 'argocd-advice'}-${context.profileId}-${context.candidateId}.json`;
        showArtifact(result, filename, name === 'export' ? 'Decision evidence' : 'Argo CD advisory review', name === 'export' ? 'This export binds the exact revision, manifest, workload, snapshot and measured-window identities. Download the JSON to retain the decision.' : 'Advisory preparation only. The artifact lists the full candidate-commit, render and fresh-evidence checks that remain. No Argo sync was requested.');
        notify(name === 'export' ? 'Exact-identity decision prepared. Review and download the artifact.' : 'Advisory Argo review prepared. Production promotion remains an operator action.');
      }
      return;
    }
    if (name === 'import-fleet' || name === 'connect-live') {
      const output = $('connection-error'); output.hidden = true;
      const epoch = state.epoch;
      try {
        if (state.busy) return;
        state.busy = 'Collecting fleet';
        const fleet = name === 'import-fleet' ? await api('fleet/import', { snapshot: JSON.parse($('snapshot-json').value) }) : await api(`fleet/live?context=${encodeURIComponent($('kube-context').value.trim())}`);
        if (epoch !== state.epoch) return;
        useFleet(fleet); $('connections-dialog').close();
      } catch (error) { output.textContent = error instanceof SyntaxError ? 'Enter a valid Kubernetes snapshot JSON object.' : error.message; output.hidden = false; }
      finally { state.busy = null; render(); }
      return;
    }
    if (name === 'play') {
      if (state.playTimer) { stopPlayback(); render(); return; }
      const rows = measurements(); if (!rows.length) return;
      state.playTimer = setInterval(() => { const current = rows.findIndex(row => row.id === event()?.id); if (current >= rows.length - 1) { stopPlayback(); render(); } else selectEvent(rows[current + 1].id); }, 1500);
      render();
    }
  }
  document.addEventListener('click', event => {
    const target = event.target.closest('[data-action], [data-view], [data-navigate], [data-select-workload], [data-select-candidate], [data-select-event], [data-workload-row], [data-candidate-row]');
    if (!target || target.disabled) return;
    if (target.dataset.action) { action(target.dataset.action); return; }
    if (target.dataset.view || target.dataset.navigate) { state.view = target.dataset.view || target.dataset.navigate; render(); return; }
    if (target.dataset.selectWorkload || target.dataset.workloadRow) { selectWorkload(target.dataset.selectWorkload || target.dataset.workloadRow); return; }
    if (target.dataset.selectCandidate || target.dataset.candidateRow) { selectCandidate(target.dataset.selectCandidate || target.dataset.candidateRow); return; }
    if (target.dataset.selectEvent) selectEvent(target.dataset.selectEvent);
  });
  document.addEventListener('keydown', event => {
    const target = event.target.closest('g[data-select-workload], g[data-select-candidate], tr[data-workload-row], tr[data-candidate-row]');
    if (target && ['Enter', ' '].includes(event.key)) { event.preventDefault(); target.dispatchEvent(new MouseEvent('click', { bubbles: true })); }
  });
  $('cluster-select').addEventListener('change', e => {
    resetEvidence(); state.clusterId = e.target.value;
    const first = state.fleet.workloads.find(row => row.clusterId === state.clusterId); state.workloadId = first?.id || ''; state.namespace = first?.namespace || state.fleet.namespaces.find(row => row.clusterId === state.clusterId)?.name || ''; notify('Cluster selection updated. Candidate evidence was cleared.'); render();
  });
  $('namespace-select').addEventListener('change', e => { resetEvidence(); state.namespace = e.target.value; state.workloadId = state.fleet.workloads.find(row => row.namespace === state.namespace && row.clusterId === state.clusterId)?.id || ''; notify('Namespace selection updated. Candidate evidence was cleared.'); render(); });
  $('workload-select').addEventListener('change', e => selectWorkload(e.target.value));
  $('profile-select').addEventListener('change', e => { const id = e.target.value; resetEvidence(); state.profileId = id; notify('Measured profile changed. Generate a fresh candidate set for these exact conditions.'); render(); });
  document.addEventListener('change', e => { if (e.target.id === 'theatre-candidate') selectCandidate(e.target.value); });
  $('open-connections').addEventListener('click', () => action('connections'));
  $('fleet-file').addEventListener('change', async e => {
    const file = e.target.files[0]; if (!file) return;
    if (file.size > 12 * 1024 * 1024) { $('connection-error').textContent = 'Snapshot exceeds the 12 MiB import limit.'; $('connection-error').hidden = false; return; }
    $('snapshot-json').value = await file.text();
  });
  window.addEventListener('pagehide', stopPlayback);
  window.cloudProofPlatform = { getState: () => ({ view: state.view, workloadId: state.workloadId, profileId: state.profileId, candidateId: state.candidateId, eventId: event()?.id || null, generated: Boolean(state.candidates), verified: Boolean(state.verification), status: candidate()?.status || null, snapshotDigest: state.fleet?.digest || null, ready: Boolean(state.data), busy: state.busy }) };
  async function boot() {
    try {
      const data = await api('bootstrap');
      if (data.schemaVersion !== 'cloudproof.platform.v1' || !data.fleet || !data.study?.profiles?.length) throw Error('The server returned an incompatible workspace contract.');
      state.data = data; state.fleet = data.fleet; state.clusterId = data.fleet.clusters[0]?.id || ''; state.namespace = data.fleet.workloads.find(row => row.id === 'checkout')?.namespace || data.fleet.namespaces[0]?.name || ''; state.workloadId = data.fleet.workloads.find(row => row.id === 'checkout')?.id || data.fleet.workloads[0]?.id || '';
      $('boot-state').hidden = true; $('application').hidden = false; render();
    } catch (error) {
      $('boot-state').innerHTML = `<span class="empty-symbol" aria-hidden="true">◇</span><h1>The evidence source is unavailable.</h1><p>${esc(error.message)}</p><button class="button amber" type="button" id="retry-workspace">Retry connection</button><p><a class="link-inline" href="/?mode=verify&scenario=checkout">Open the public checkout demo ↗</a></p>`;
      $('retry-workspace').addEventListener('click', () => { $('boot-state').innerHTML = '<span class="loading-line"></span><h1>Checking the evidence source…</h1>'; boot(); });
    }
  }
  boot();
}

/* The decision workspace shares Phase V's shell, graph and isometric inspection language.
 * The older study stays available explicitly; every new verdict comes from the v2 API. */
function decisionPlatform(data, pitchSession, bootstrap) {
  'use strict';
  const $ = id => document.getElementById(id);
  if (pitchSession) {
    // Session identity lives only in this page. Imported form values must not
    // follow a reload or a restoration from the browser's back/forward cache.
    const fragment = window.location.hash === '#shared-plan' ? '#shared-plan' : '';
    window.history.replaceState(null, '', window.location.pathname + fragment);
    $('kube-context').closest('.connection-option').hidden = true;
  }
  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const num = (value, digits = 1) => Number.isFinite(value) ? value.toLocaleString('en-US', { maximumFractionDigits: digits }) : 'Unavailable';
  const short = (value, length = 14) => value ? String(value).slice(0, length) : 'Unavailable';
  const date = value => value && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString().replace('T', ' ').replace('Z', ' UTC') : 'Time unavailable';
  const state = { data, snapshot: data.snapshot, workloadId: data.archive.workloadId, candidates: [], candidateId: null,
    decision: null, outcome: null, view: 'fleet', graphNodeId: 'service:api', eventId: null, mode: 'historical',
    checkpoint: 'final', policy: 'cheapest-first', busy: null, epoch: 0, artifact: null, playTimer: null, restored: false,
    probePlan: null, policyHistory: null, comparisonBaseline: null, workspace: null, environments: data.environments || [] };
  const views = {
    fleet: ['Fleet intelligence', 'Fleet overview', 'Review workload configuration, measured demand and evidence gaps.', 'Fleet Console'],
    replay: ['Recorded requests', 'Request replay', 'Inspect individual requests and follow their spans across the frontend and API.', 'Request replay'],
    optimization: ['Optimization workbench', 'Candidate comparison', 'Resource reservations, quota, placement and application performance remain separate objectives.', 'Optimization'],
    dependencies: ['Dependency intelligence', 'Dependency map', 'Observed request dependencies and inferred capacity relationships have different sources and consequences.', 'Dependencies'],
    verification: ['Verification', 'Verification results', 'A scheduling pass cannot certify latency. Missing or stale evidence remains visible.', 'Verification'],
    theatre: ['Reliability Theatre', 'Reliability Theatre', 'The selected candidate, graph node and receipt drive one synchronized inspection.', 'Reliability Theatre'],
    observe: ['Deployment record', 'Observed outcome', 'The original operator-controlled Argo promotion and post-sync observation stay linked to their exact revision.', 'Observed outcome'],
  };
  const policyOptions = [['cheapest-first', 'Cheapest-first · conservative default'], ['history-seeded-bisection', 'History-seeded bisection'], ['GP', 'GP / Bayesian optimization'], ['original-guided', 'Original guided'], ['B5', 'B5 · experimental, calibration unestablished']];
  const archived = () => state.snapshot.digest === data.snapshot.digest;
  const hasArchiveWorkload = () => archived() && state.workloadId === data.archive.workloadId;
  const workload = () => state.snapshot.workloads.find(row => row.id === state.workloadId);
  const candidate = () => state.candidates.find(row => row.id === state.candidateId);
  const measurement = id => hasArchiveWorkload() && state.checkpoint === 'final' ? data.measurements.find(row => row.candidateId === id) : null;
  const graph = () => state.decision?.graph || (archived() ? data.graph : state.workspace?.graph || { nodes: [], edges: [], unknowns: ['No verified trace mapping is attached to this snapshot.'] });
  const context = extra => ({ snapshotDigest: state.snapshot.digest, environmentId: state.snapshot.environmentId, workloadId: state.workloadId,
    candidateId: state.candidateId, mode: hasArchiveWorkload() ? state.mode : 'current', checkpoint: hasArchiveWorkload() ? state.checkpoint : 'final', policy: state.policy, ...extra });
  function badge(status, label = status) { return `<span class="badge ${esc(String(status || '').toLowerCase())}">${esc(label || 'Unknown')}</span>`; }
  function panel(title, subtitle, body, right = '', cls = '') { return `<section class="panel ${cls}"><header class="panel-head"><div><h2>${esc(title)}</h2>${subtitle ? `<p>${esc(subtitle)}</p>` : ''}</div>${right}</header>${body}</section>`; }
  function empty(title, text) { return `<div class="empty-state"><h3>${esc(title)}</h3><p>${esc(text)}</p></div>`; }
  function options(rows, selected, label = row => row.displayName || row.name || row.id) { return rows.map(row => `<option value="${esc(row.id)}" ${row.id === selected ? 'selected' : ''}>${esc(label(row))}</option>`).join(''); }
  function message(text, error = false) { $('message').textContent = text; $('message').classList.toggle('error', error); $('message').hidden = !text; }
  function stopPlayback() { if (state.playTimer) clearInterval(state.playTimer); state.playTimer = null; }
  function invalidate() { state.epoch++; state.reviewReport = null; state.reviewTab = null; state.matrix = null; state.restored = false; stopPlayback(); state.busy = null; state.decision = null; state.outcome = null; state.artifact = null; state.probePlan = null; state.policyHistory = null; }
  function save() {
    if (pitchSession) return;
    const selection = { view: state.view, sample: review.sample(), candidateId: state.candidateId, eventId: state.eventId, graphNodeId: state.graphNodeId,
      mode: state.mode, checkpoint: state.checkpoint, policy: state.policy, decisionId: state.decision?.id || null,
      snapshotDigest: state.snapshot.digest, workloadId: state.workloadId, generated: state.candidates.length > 0 };
    try { window.localStorage?.setItem('cloudproof.decision-workspace.v1', JSON.stringify(selection)); } catch { /* Private browsing still supports the workflow. */ }
    try {
      const url = new URL(window.location.href);
      for (const [key, value] of Object.entries(selection)) {
        if (value !== null && value !== false) url.searchParams.set(key, String(value)); else url.searchParams.delete(key);
      }
      window.history?.replaceState(null, '', url.pathname + url.search);
    } catch { /* Selection persistence is optional; evidence identity is server-owned. */ }
  }
  const pitchGuard=pitchSession && window.startPitchSession({session:pitchSession,response:bootstrap,stop:stopPlayback});
  async function api(route, input) {
    if (pitchGuard) await pitchGuard.visible();
    const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), 45000);
    try {
      const response = await fetch(`/api/v2/${route}`, { method: input === undefined ? 'GET' : 'POST',
        headers: { ...(input === undefined ? {} : { 'Content-Type': 'application/json' }),
          ...(pitchSession ? {'X-CloudProof-Session':pitchSession} : {}) },
        body: input === undefined ? undefined : JSON.stringify(input), signal: controller.signal });
      if (pitchGuard) pitchGuard.observe(response);
      let value; try { value = await response.json(); } catch { throw Error('The decision API returned an unreadable response.'); }
      if (pitchGuard) await pitchGuard.visible();
      if (!response.ok) throw Error(value?.error?.message || `Decision request failed (${response.status}).`);
      return value;
    } catch (error) { throw error.name === 'AbortError' ? Error('The decision request timed out. No probe execution is implied.') : error; }
    finally { clearTimeout(timer); }
  }
  async function run(label, task, apply) {
    if (state.busy) return;
    const epoch = state.epoch; state.busy = label; message(`${label}…`); render();
    try { const value = await task(); if (epoch === state.epoch) { if (apply) apply(value); return value; } }
    catch (error) { if (epoch === state.epoch) message(error.message, true); }
    finally { if (epoch === state.epoch) { state.busy = null; render(); } }
  }
  const review = window.createReview({ state, data, $, esc, num, workload, hasArchiveWorkload, archived, save });
  function go(page) {
    if (!Object.hasOwn(views, page)) return;
    if (page !== 'theatre') stopPlayback();
    state.view = page;
    render();
    $('workspace').focus?.({ preventScroll: true });
    window.scrollTo?.(0, 0);
  }
  function finder(filter = '') {
    const term = filter.trim().toLowerCase();
    const pages = Object.entries(views).filter(([,v]) => v[3].toLowerCase().includes(term));
    const hits = state.snapshot.workloads.filter(w =>
      [w.namespace,w.name,w.displayName,w.uid].join(' ').toLowerCase().includes(term));
    $('finder-results').innerHTML = pages.map(([id,v]) =>
      `<button data-navigate="${id}"><span>${esc(v[3])}</span><small>Page ↗</small></button>`).join('') +
      hits.slice(0,60).map(w => `<button data-workload="${esc(w.id)}"><span>${esc(w.displayName || w.name)}</span><small>${esc(w.namespace)} / ${esc(w.name)}</small></button>`).join('') +
      (hits.length > 60 ? '<p>Showing 60 results. Refine your search.</p>' : '') ||
      '<p>No matching workload or page. Try a namespace or UID.</p>';
  }
  $('finder-input').addEventListener('input', e => finder(e.target.value));
  $('finder-input').addEventListener('keydown', e => {
    const first = $('finder-results').querySelector('button');
    if (e.key === 'Enter') first?.click();
    if (e.key === 'ArrowDown') { e.preventDefault(); first?.focus(); }
  });
  function switchWorkload(id) {
    if (!state.snapshot.workloads.some(w => w.id === id)) return;
    invalidate();
    state.workspace = null;
    state.workloadId = id;
    state.candidates = []; state.candidateId = null; state.eventId = null;
    state.graphNodeId = archived() ? 'service:' + workload().name : 'workload:' + id;
    state.mode = hasArchiveWorkload() ? 'historical' : 'current';
    state.checkpoint = 'final';
    message('Workload changed. Previous candidate and evidence selections cleared.');
    render();
    if (!archived()) {
      const epoch = state.epoch;
      loadWorkspace().then(value => { if (value && epoch === state.epoch) render(); })
        .catch(error => { if (epoch === state.epoch) message(error.message, true); });
    }
  }
  function matrix() {
    if (!state.candidates.length) return '';
    const rows = state.matrix || [];
    const objectives = ['placement','rollout','latency','errors'];
    const header = '<button type="button" class="button" data-action="evaluate-all" '+(state.busy ? 'disabled' : '')+'>Evaluate side by side</button><button type="button" class="button amber" data-action="shared-plan" '+(state.busy ? 'disabled' : '')+'>Plan shared probes</button>';
    return panel('Compare verdicts', 'Same snapshot, policy and checkpoint. Select a candidate to inspect its evidence.',
      rows.length ? `<div class="table-scroll"><table class="data-table"><thead><tr><th>Candidate</th>${objectives.map(k => '<th>'+k+'</th>').join('')}<th>Decision</th></tr></thead>
        <tbody>${rows.map(d => `<tr><td><button class="candidate-pick" data-select-candidate="${esc(d.candidateId)}">${esc(d.candidateId)}</button></td>
          ${objectives.map(k => `<td><details><summary>${badge(d.verdicts[k].status)}</summary>${esc(d.verdicts[k].reason)}</details></td>`).join('')}
          <td>${badge(d.overall)}</td></tr>`).join('')}</tbody></table></div>` : '', header, 'rp-matrix');
  }
  function chooseWindow(id) {
    if (state.busy || !hasArchiveWorkload()) return;
    state.candidates = data.candidates;
    go('verification');
    selectCandidate(id);
  }
  const sensitivity = window.createDecisionReview({ state, $, esc, badge, api, run, render, message, showArtifact });
  function receipts() {
    if (!archived()) return (state.workspace?.measurements || [])
      .filter(w => candidate() && w.candidateId === candidate().id && w.manifestSpecDigest === candidate().candidateSpecDigest)
      .map(w => ({ ...w, kind: 'imported-staging' }));
    if (state.workloadId !== data.archive.workloadId) return [];
    const history = (data.history.historyEvidence || []).map((row, i) => ({ ...row, id: `history-${i + 1}`, title: `Baseline history ${i + 1}`, receivedAt: row.receivedAt || row.received?.utc, kind: 'history', meanCpuM: row.meanCpuM ?? row.apiMeanCpuM, throttledPeriodFraction: row.throttledPeriodFraction ?? row.apiThrottledPeriodFraction }));
    if (state.checkpoint === 'before-staging') return history;
    const measurements = data.measurements.map(row => ({ ...row, title: `${row.cpuLimitM}m staged measurement`, kind: 'staging' }));
    const post = data.recordedOutcome?.postSync;
    return [...history, ...measurements, ...(post ? [{ ...post, title: 'Selected candidate · post-sync', kind: 'post-sync' }] : [])]
      .sort((a, b) => Date.parse(a.receivedAt) - Date.parse(b.receivedAt));
  }
  function selectedEvent() { const rows = receipts(); return rows.find(row => row.id === state.eventId) || rows.find(row => row.candidateId === state.candidateId && row.kind === 'staging') || rows[0] || null; }
  function sourceDetails(refs = []) { return refs.map(ref => `<div class="source-ref"><code>${esc(ref.path || ref.kind || 'Source reference')}</code>${ref.observedAt ? `<time>${esc(date(ref.observedAt))}</time>` : ''}${ref.sha256 ? `<span class="mono">SHA-256 ${esc(ref.sha256)}</span>` : ''}</div>`).join(''); }
  function workflow() {
    const steps = [['fleet', 'Inspect'], ['optimization', 'Optimize'], ['dependencies', 'Scope'], ['verification', 'Verify'], ['observe', 'Observe']];
    return `<nav class="decision-workflow" aria-label="Operator workflow">${steps.map(([id, text], i) => `<button type="button" data-navigate="${id}" aria-current="${state.view === id ? 'step' : 'false'}"><span>${String(i + 1).padStart(2, '0')}</span>${text}</button>`).join('')}</nav>`;
  }
  function resourceSummary() {
    const current = workload()?.current || {}, resources = workload()?.resources || {}, observed = measurement(state.candidateId);
    const request = current.cpuRequestM ?? resources.requestCpuM; const limit = current.cpuLimitM ?? resources.limitCpuM;
    const delta = candidate()?.resourceEffects?.requestedCpuDeltaM;
    const reduction = Number.isFinite(delta) ? Math.max(0, -delta) : null;
    return `<dl class="resource-strip"><div><dt>Observed CPU request</dt><dd>${num(request)}<small>m / pod</small></dd></div><div><dt>Observed CPU limit</dt><dd>${num(limit)}<small>m / pod</small></dd></div><div><dt>${observed ? 'Selected staged p99' : 'Baseline measured mean CPU'}</dt><dd>${num(observed?.p99Ms ?? (hasArchiveWorkload() ? data.history.baselineMeanCpuM : state.workspace?.telemetry?.historySummary?.meanCpuM))}<small>${observed ? 'ms' : 'm'}</small></dd></div><div><dt>CPU-request reduction</dt><dd>${candidate() ? num(reduction)+'<small>m</small>' : '—'}</dd></div></dl>`;
  }
  function candidateTable() {
    if (!state.candidates.length) return panel('Candidate alternatives', 'Transparent rules grounded in the selected workload', empty('Generate candidates to compare exact changes', hasArchiveWorkload() ? 'The original three history windows produced two CPU-limit alternatives. Both keep the CPU request at 100m.' : 'Missing history remains explicit. Imported candidate proposals do not inherit archived SLO evidence.'), '<button class="button amber" type="button" data-action="generate">Generate candidates</button>');
    return panel('Candidate comparison', 'Observed measurements are separate from a recomputed decision', `<div class="table-scroll"><table class="data-table"><thead><tr><th scope="col">Candidate</th><th scope="col">Request / limit</th><th scope="col">Recorded p99</th><th scope="col">Throttled periods</th><th scope="col">Decision</th></tr></thead><tbody>${state.candidates.map(c => {
      const m = measurement(c.id), active = c.id === state.candidateId;
      return `<tr class="${active ? 'selected' : ''}"><td><button type="button" class="candidate-pick" data-select-candidate="${esc(c.id)}" aria-pressed="${active}"><span class="row-radio"></span>${esc(c.id)}</button></td><td>${num(c.resources.cpuRequestM)}m / ${num(c.resources.cpuLimitM)}m</td><td>${m ? `${num(m.p99Ms, 3)} ms` : 'Missing evidence'}</td><td>${m ? `${num(m.throttledPeriodFraction * 100, 2)}%` : 'Unavailable'}</td><td>${active && state.decision ? badge(state.decision.overall) : badge('neutral', m ? 'Recorded observation' : 'Not evaluated')}</td></tr>`;
    }).join('')}</tbody></table></div><div class="panel-footer"><span>Limits change quota. Requests change scheduler reservations.</span><span>No billing saving is inferred.</span></div>`);
  }
  function exactDiff() {
    const c = candidate();
    if (!c) return panel('Exact manifest changes', 'The allowed edit set stays visible', empty('Select a generated candidate', 'Every proposed path and before/after value appears here.'));
    return panel('Exact manifest changes', c.id, `<div class="diff-list">${c.changes.map(change => `<div class="diff-row"><code>${esc(change.path)}</code><span class="diff-before">− ${esc(JSON.stringify(change.before))}</span><span class="diff-after">+ ${esc(JSON.stringify(change.after))}</span></div>`).join('')}</div><div class="panel-body"><p class="explanation">${archived() ? 'The revision label old → new is part of the exact original staged manifest and is explicitly reproduced alongside the quota edit.' : 'These changes are proposals. Reconcile projected resources with the operator-reviewed full manifest before applying anything.'}</p><dl class="identity-list"><dt>Manifest digest</dt><dd>${esc(c.manifestDigest)}</dd><dt>Generation</dt><dd>${esc(c.generation?.method || 'Transparent resource proposal')}</dd></dl></div>`);
  }
  function decisionPanel() {
    const d = state.decision;
    if (!d) return panel('Verification decision', 'No recommendation before evaluation', `<div class="panel-body"><p class="explanation">Generate and select a candidate. The evaluator checks placement, executes applicable bounded rollout replay, and reads matching measured application evidence.</p><button class="button amber" type="button" data-action="verify" ${!candidate() ? 'disabled' : ''}>Evaluate selected candidate</button></div>`);
    return panel('Scoped recommendation', d.candidateId, `<div class="decision-body"><div class="decision-title"><span class="decision-symbol" aria-hidden="true">${d.overall === 'Supported' ? '✓' : d.overall === 'Rejected' ? '×' : '≈'}</span><div><h3>${esc(d.overall)}</h3><p>${esc(d.mode === 'historical' ? 'Retrospective · original tested conditions' : 'Current-time evidence check')}</p></div></div><p class="decision-description">${esc(d.statement)}</p><div class="decision-actions"><button class="button amber" type="button" data-action="export">Export advisory decision ↓</button><button class="button" type="button" data-action="placement-review">Explain placement</button><button class="button" type="button" data-action="handoff">Evidence handoff</button><button class="button" type="button" data-action="render-review">Review rendered change</button><button class="button" type="button" data-action="rollback-review">Review rollback</button>${state.view === 'verification' ? '' : '<button class="button" type="button" data-action="review-open">Review evidence sensitivity</button>'}<button class="button" type="button" data-navigate="observe">Inspect observed outcome</button></div><p class="disclaimer">Production approval is false. No capacity is reserved and no Argo synchronization is requested.</p></div>${identityPanel()}`);
  }
  function identityPanel() {
    const d = state.decision;
    return `<details class="identity-details"><summary>Exact evidence and decision identity</summary><dl class="identity-list"><dt>Decision</dt><dd>${esc(d?.id || 'Not evaluated')}</dd><dt>Snapshot</dt><dd>${esc(state.snapshot.digest)}</dd><dt>Source revision</dt><dd>${esc(d?.identity?.sourceRevision || data.implementation.revision || 'Uncommitted export')}</dd><dt>Implementation</dt><dd>${esc(d?.identity?.sourceDigest || data.implementation.sourceDigest)}</dd><dt>Decision time</dt><dd>${esc(d?.decisionAt || 'Not evaluated')}</dd><dt>Archived evaluation</dt><dd>${esc(d?.evaluatedAt || 'Not evaluated')}</dd></dl></details>`;
  }
  function topology() {
    const g = graph(), ids = ['route:checkout', 'service:frontend', 'service:api'];
    const nodes = ids.map(id => g.nodes.find(n => n.id === id)).filter(Boolean);
    if (!archived()) return panel('Infrastructure and dependency scope', 'Observed ownership and placement; inferred shared capacity', `<div class="decision-path">${g.nodes.filter(n => ['workload','node'].includes(n.type)).slice(0,12).map(n => `<button type="button" class="path-node" data-select-node="${esc(n.id)}"><small>${esc(n.type)}</small><strong>${esc(n.label)}</strong></button>`).join('')}</div><div class="panel-body"><p>${g.edges.length} typed edges. ${esc((g.unknowns || []).join(' '))}</p><p>Request paths and SLO dependencies need mapped traces. Shared capacity is not proof of causal contention.</p></div>`);
    if (!nodes.length) return panel('Dependency graph', 'No invented call relationships', empty('No mapped request path', 'Import traces with explicit service-to-workload mappings to extend the graph.'));
    const selected = selectedEvent(), breach = selected && selected.p99Ms > data.protocol.latencyTargetMs;
    return panel('Observed checkout request path', 'Trace-joined service calls · not incident-propagation probabilities', `<div class="decision-path">${nodes.map((node, i) => `${i ? '<span class="path-arrow" aria-hidden="true">→</span>' : ''}<button type="button" class="path-node ${state.graphNodeId === node.id ? 'selected' : ''} ${breach && node.id === 'service:api' ? 'path-breach' : ''}" data-select-node="${esc(node.id)}" aria-pressed="${state.graphNodeId === node.id}"><small>${esc(node.type)}</small><strong>${esc(node.label)}</strong><span>${node.id === 'service:api' && selected ? `${num(selected.p99Ms)}ms selected window` : 'Observed relationship'}</span></button>`).join('')}</div><div class="panel-footer"><span>Span correlation identifies a hypothesis, not a root cause.</span><button class="button text small" type="button" data-navigate="dependencies">Inspect graph sources ↗</button></div>`);
  }
  function cube(cx, cy, w, depth, height, label, id, selected, breach) {
    return `<g class="graph-button ${selected ? 'iso-selected' : ''} ${breach ? 'iso-violation' : ''}" role="button" tabindex="0" data-select-node="${esc(id)}" aria-label="Inspect ${esc(label)} in infrastructure miniature" aria-pressed="${selected}"><path class="iso-front" d="M${cx - w},${cy} ${cx},${cy + depth} ${cx},${cy + depth - height} ${cx - w},${cy - height}Z"/><path class="iso-side" d="M${cx},${cy + depth} ${cx + w},${cy} ${cx + w},${cy - height} ${cx},${cy + depth - height}Z"/><path class="iso-top" d="M${cx - w},${cy - height} ${cx},${cy - depth - height} ${cx + w},${cy - height} ${cx},${cy + depth - height}Z"/><text x="${cx}" y="${cy + depth + 22}" text-anchor="middle">${esc(label)}</text></g>`;
  }
  function miniature() {
    if (!archived()) return panel('Infrastructure miniature', 'Observed workload ownership · logical schematic', `<div class="miniature-wrap"><span class="viewport-note">LAST-OBSERVED INVENTORY · NO CAPACITY RESERVATION</span><svg class="miniature-svg" viewBox="0 0 430 245" role="group" aria-label="Imported workload infrastructure miniature">${state.snapshot.workloads.slice(0,3).map((w,i) => cube(85+i*130, 150, 35, 18, 50, w.name, 'workload:'+w.id, state.graphNodeId === 'workload:'+w.id, false)).join('')}</svg></div><div class="panel-body">${state.snapshot.pods.filter(p => p.workloadId === state.workloadId).map(p => `<p>${esc(p.name)} → ${esc(p.nodeName || 'unbound')} · ${esc(p.phase)}</p>`).join('')}</div>`);
    const e = selectedEvent(), breach = e?.p99Ms > data.protocol.latencyTargetMs;
    return panel('Infrastructure miniature', 'Preserved isometric inspection · shared graph/event selection', `<div class="miniature-wrap"><span class="viewport-note">LOGICAL SCHEMATIC · ARCHIVED ENVIRONMENT</span><svg class="miniature-svg" viewBox="0 0 430 245" role="group" aria-label="Synchronized frontend and Checkout API infrastructure miniature"><path class="iso-base-side" d="M45 137 214 222 385 137v12l-171 85-169-85Z"/><path class="iso-base-top" d="M45 137 215 52 385 137 215 222Z"/><g class="iso-platform-line"><path d="m79 120 170 85m-136-102 170 85m-136-102 170 85m-136-102 170 85M79 154 249 69M113 171 283 86M147 188 317 103M181 205 351 120"/></g><path class="iso-connection" d="M140 137 196 166 284 122"/>${cube(142, 130, 37, 19, 43, 'frontend', 'service:frontend', state.graphNodeId === 'service:frontend', false)}${cube(281, 120, 42, 21, 60, 'Checkout API', 'service:api', state.graphNodeId === 'service:api', breach)}</svg></div><div class="panel-footer"><span>Colors reflect the selected recorded window.</span><span class="mono">${esc(e?.id || 'No event')}</span></div>`);
  }
  function graphInspector() {
    const g = graph(), node = g.nodes.find(n => n.id === state.graphNodeId), related = g.edges.filter(edge => edge.from === state.graphNodeId || edge.to === state.graphNodeId);
    const linkedWorkload = state.snapshot.workloads.find(w => w.id === node?.workloadId || `workload:${w.id}` === node?.id);
    const linkedNode = state.snapshot.nodes.find(n => `node:${n.name}` === node?.id);
    const linkedPod = (state.snapshot.pods || []).find(p => `pod:${p.id}` === node?.id);
    const details = linkedWorkload ? { namespace: linkedWorkload.namespace, name: linkedWorkload.name, uid: linkedWorkload.uid,
      resources: linkedWorkload.current || linkedWorkload.resources, readyReplicas: linkedWorkload.readyReplicas,
      desiredReplicas: linkedWorkload.replicas, observedAt: linkedWorkload.observedAt || state.snapshot.observedAt }
      : linkedNode ? { name: linkedNode.name, ready: linkedNode.ready, allocatableCpuM: linkedNode.allocatableCpuM,
        allocatedCpuM: linkedNode.allocatedCpuM, availableCpuM: linkedNode.availableCpuM, observedAt: state.snapshot.observedAt }
        : linkedPod ? { name: linkedPod.name, namespace: linkedPod.namespace, nodeName: linkedPod.nodeName, phase: linkedPod.phase,
          ownerReferences: linkedPod.ownerReferences, observedAt: state.snapshot.observedAt } : null;
    return panel('Selected graph object', node?.label || 'Select a sourced node', `<div class="panel-body"><div class="graph-node-list" role="group" aria-label="Dependency graph objects">${g.nodes.map(n => `<button type="button" class="button small ${n.id === state.graphNodeId ? 'active' : ''}" data-select-node="${esc(n.id)}" aria-pressed="${n.id === state.graphNodeId}">${esc(n.label || n.id)}<small>${esc(n.type)}</small></button>`).join('')}</div>${node ? `<dl class="identity-list"><dt>Identity</dt><dd>${esc(node.id)}</dd><dt>Relationship type</dt><dd>${esc(node.type)}</dd><dt>Selected event</dt><dd>${esc(selectedEvent()?.id || 'Unavailable')}</dd></dl>` : ''}${details ? `<h3 class="inspector-heading">Observed resources</h3><pre class="probe-detail">${esc(JSON.stringify(details, null, 2))}</pre>` : '<p class="explanation">No resource observation is mapped to this graph object.</p>'}</div>${related.map(edge => `<article class="edge-detail"><div>${badge(edge.status || 'inferred')}<strong>${esc(edge.relation)}</strong></div><p><code>${esc(edge.from)}</code> → <code>${esc(edge.to)}</code></p><p>${esc(edge.source?.statement || edge.applicability || 'Applicability is limited to the supplied model.')}</p><small>${esc(edge.source?.kind || 'Source unavailable')}${edge.source?.observedAt ? ` · ${esc(date(edge.source.observedAt))}` : ''}</small>${edge.source?.traceId ? `<p class="mono">Trace ${esc(edge.source.traceId)}</p>` : ''}</article>`).join('') || empty('No sourced edges for this selection', 'Unknown relationships stay unknown; no propagation probabilities are invented.')}`);
  }
  function evidencePanel() {
    const e = selectedEvent();
    if (!e) return panel('Selected evidence', 'Source identity is required', empty('No matching measurement', 'Inventory or readiness alone cannot establish application latency.'));
    const selectedService = state.graphNodeId === 'service:frontend' ? 'frontend' : 'api'; const service = e.services?.[selectedService];
    return panel('Selected measured window', e.title || e.id, `<div class="window-detail-title"><code>${esc(e.id)}</code>${badge(e.p99Ms > (e.latencyTargetMs || data.protocol.latencyTargetMs) ? 'Rejected' : 'neutral', e.p99Ms > (e.latencyTargetMs || data.protocol.latencyTargetMs) ? 'Recorded SLO violation' : 'Recorded observation')}</div><div class="window-detail"><div><span>Scheduled-arrival p99</span><strong>${num(e.p99Ms, 3)} <small>ms</small></strong></div><div><span>${esc(selectedService)} mean CPU</span><strong>${num(service?.meanCpuM ?? e.meanCpuM)} <small>m</small></strong></div><div><span>Throttled periods</span><strong>${Number.isFinite(service?.throttledPeriodFraction ?? e.throttledPeriodFraction) ? `${num((service?.throttledPeriodFraction ?? e.throttledPeriodFraction) * 100, 2)}%` : 'Unavailable'}</strong></div><div><span>Requests / errors</span><strong>${num(e.requestCount ?? e.load?.scheduledRequests, 0)} / ${num(e.errors, 0)}</strong></div></div><div class="panel-body"><dl class="identity-list"><dt>Receipt UTC</dt><dd>${esc(e.receivedAt || e.received?.utc)}</dd><dt>Raw measurement</dt><dd>${esc(e.path || e.sourceRefs?.[0]?.kind || 'Unavailable')}</dd><dt>SHA-256</dt><dd>${esc(e.sha256 || e.sourceRefs?.[0]?.digest || 'Unavailable')}</dd></dl><p class="disclaimer">One finite window under recorded code, load, quota and host conditions. No calibrated future-production confidence is claimed.</p>${sourceDetails(e.sourceRefs || [])}</div>`);
  }
  function timeline() {
    const rows = receipts(), selected = selectedEvent();
    return panel('Retained receipt timeline', 'Playback selects records; it runs no experiment', rows.length ? `<div class="timeline">${rows.map(row => `<button type="button" class="timeline-event ${row.p99Ms > (row.latencyTargetMs || data.protocol.latencyTargetMs) ? 'violation' : ''} ${selected?.id === row.id ? 'active' : ''}" data-select-event="${esc(row.id)}" aria-pressed="${selected?.id === row.id}"><span class="timeline-main"><strong>${esc(row.title || row.id)}</strong><small>${esc(date(row.receivedAt))}</small></span><span class="timeline-latency">${num(row.p99Ms)} ms<small>${esc(row.kind)}</small></span></button>`).join('')}</div><div class="panel-footer"><span>${rows.length} retained measurement receipts</span><button class="button text small" type="button" data-action="play">${state.playTimer ? 'Pause playback' : 'Play receipts ▷'}</button></div>` : empty('No matching retained receipts', 'No measurement is fabricated for an imported workload.'));
  }
  function verificationView() {
    const d = state.decision;
    const controls = !hasArchiveWorkload() ? `<div class="verification-controls"><label>Evidence checkpoint<select id="evidence-checkpoint" disabled><option value="final">All imported receipts</option></select></label><label>Evaluation scope<select id="evaluation-mode" disabled><option value="current">Current observed conditions · freshness checked</option></select></label><button class="button amber" type="button" data-action="verify" ${!candidate() ? 'disabled' : ''}>Re-evaluate selected candidate</button></div>` : `<div class="verification-controls"><label>Evidence checkpoint<select id="evidence-checkpoint"><option value="final" ${state.checkpoint === 'final' ? 'selected' : ''}>All original staged receipts</option><option value="before-staging" ${state.checkpoint === 'before-staging' ? 'selected' : ''}>Before staging · latency missing</option></select></label><label>Evaluation scope<select id="evaluation-mode"><option value="historical" ${state.mode === 'historical' ? 'selected' : ''}>Original recorded conditions</option><option value="current" ${state.mode === 'current' ? 'selected' : ''}>Check as current · stale placement</option></select></label><button class="button amber" type="button" data-action="verify" ${!candidate() ? 'disabled' : ''}>Re-evaluate selected candidate</button></div>`;
    const verdicts = d ? `<div class="objective-list">${Object.entries(d.verdicts).map(([objective, result]) => `<article class="objective-row"><div><h3>${esc(objective)}</h3>${badge(result.status)}</div><p>${esc(result.reason)}</p><small>${esc(result.scope || 'Scope unavailable')}</small>${result.observedAt ? `<time>${esc(date(result.observedAt))}</time>` : ''}</article>`).join('')}</div>` : empty('No objective verdict yet', 'Evaluate a generated candidate to inspect independent placement, rollout, latency and error results.');
    const missing = d?.missingEvidence || [];
    return controls + sensitivity.panel() + `<div class="grid-two">${panel('Independent objective verdicts', 'One failing or unknown objective cannot be hidden by another pass', verdicts)}${decisionPanel()}</div><div class="grid-two">${panel('Missing evidence and first witness', d?.overall || 'Not evaluated', `<div class="panel-body">${missing.length ? `<ul class="next-tests">${missing.map(row => `<li><strong>${esc(row.objective)}</strong> ${esc(row.reason)}</li>`).join('')}</ul>` : `<p class="explanation">${d ? 'No missing objective in this recorded evaluation scope. This is not production authorization.' : 'The evaluator has not run.'}</p>`}${d?.firstFailureWitness ? `<pre class="witness-detail">${esc(JSON.stringify(d.firstFailureWitness, null, 2))}</pre>` : ''}</div>`)}${probePanel()}</div>`;
  }
  function probePanel() {
    const p = state.probePlan || state.decision?.nextProbe, suggested = state.decision?.suggestedNextExperiment;
    return panel('Next useful experiment', 'Cost estimates are not calibrated probabilities', `<div class="panel-body"><div class="cl-launch"><button class="button" type="button" data-action="probe-ledger">Probe cost ledger</button><span>Inspect planned order and recorded costs</span></div><label class="field-label" for="policy-select">Acquisition policy</label><select id="policy-select">${policyOptions.map(([id, title]) => `<option value="${id}" ${state.policy === id ? 'selected' : ''}>${esc(title)}</option>`).join('')}</select><p class="explanation">${esc(p?.reason || p?.statement || suggested?.reason || 'Select a policy to inspect its applicability and the missing evidence it could resolve.')}</p><pre class="probe-detail">${esc(JSON.stringify(p || suggested || { state: 'No unresolved probe identified', executable: false }, null, 2))}</pre><button class="button" type="button" data-action="plan" ${!candidate() ? 'disabled' : ''}>Inspect probe plan</button><p class="disclaimer">No functioning disposable cluster is connected. Planning does not execute staging. B5 did not meet its Stage A improvement hypothesis.</p><details class="policy-history"><summary>Inspect original Stage A policy behavior</summary><p class="explanation">This opens one preserved pre-acquisition selection from the misleading-CPU loss case. It is a separate thirteen-candidate research domain; no hidden outcome is revealed or reused for checkout tuning.</p><button class="button" type="button" data-action="policy-history">Open original ${esc(state.policy)} selection</button>${state.policyHistory ? `<pre class="probe-detail">${esc(JSON.stringify(state.policyHistory, null, 2))}</pre>` : ''}</details></div>`);
  }
  function outcomeView() {
    const raw = archived() ? data.recordedOutcome : null, matched = state.candidateId === raw?.candidateId;
    if (!raw || !matched) return panel('Deployment outcome', 'Exact candidate and environment identity required', empty('No matched deployment outcome', 'The original deployment selected limit-500m. A different candidate cannot inherit its post-sync measurements.'));
    const o = state.outcome, post = raw.postSync;
    return `<div class="grid-two">${panel('Original operator-controlled Argo promotion', 'Recorded outcome · no synchronization requested by this application', `<div class="panel-body"><dl class="identity-list"><dt>Applied revision</dt><dd>${esc(raw.appliedRevision)}</dd><dt>Staging environment</dt><dd>${esc(data.archive.environmentId)}</dd><dt>Serving environment</dt><dd>${esc(data.archive.servingEnvironmentId)}</dd><dt>Manifest/spec identity</dt><dd>${esc(raw.candidateSpecDigest)}</dd><dt>Replica availability</dt><dd>${num(raw.availability?.availableReplicas, 0)} available / ${num(raw.availability?.desiredReplicas, 0)} desired</dd><dt>Post-sync receipt</dt><dd>${esc(post?.receivedAt)}</dd></dl><p class="explanation">The original experiment explicitly mapped cpu-stage to cpu-demo with matching code/load/spec identity. This mapping does not apply to another cluster.</p><button class="button amber" type="button" data-action="reconcile" ${!state.decision ? 'disabled' : ''}>Reconcile with selected decision</button></div>`)}${panel('Prediction versus observation', o?.status || 'Reconcile to inspect mismatches', `<div class="panel-body"><dl class="identity-list"><dt>Post-sync p99</dt><dd>${num(post?.p99Ms, 3)} ms</dd><dt>Errors / requests</dt><dd>${num(post?.errors, 0)} / ${num(post?.requestCount, 0)}</dd><dt>CPU requests</dt><dd>100m before → 100m after; no reservation reduction</dd><dt>Automatic sync</dt><dd>False</dd></dl>${o ? `<pre class="outcome-detail">${esc(JSON.stringify(o.comparison || o.predictionComparison || { status: o.status, mismatches: o.mismatches, missingEvidence: o.missingEvidence }, null, 2))}</pre>` : ''}<p class="disclaimer">A retained post-sync window is not future SLO certification. Missing event history and incomplete observations remain limitations.</p><button class="button" type="button" data-action="inspect-post">Replay the post-sync receipt</button></div>`)}</div>${o?.missingEvidence?.length ? panel('Outcome evidence gaps', 'Preserved rather than silently filled', `<div class="panel-body"><ul>${o.missingEvidence.map(row => `<li>${esc(typeof row === 'string' ? row : JSON.stringify(row))}</li>`).join('')}</ul></div>`) : ''}`;
  }
  function observationActions() {
    if (archived()) return '';
    return panel('Original supporting observations', 'UIDs, resource versions and read intervals; never an atomic snapshot', `<div class="panel-body"><p>${esc(state.snapshot.consistency?.statement || 'Imported observations have no verified cross-resource collection consistency.')}</p><p>${esc(state.snapshot.scope?.nodeAccess || 'Imported Node visibility')} · global reservation accounting: ${state.snapshot.scope?.globalPodAccounting === true ? 'operator asserted complete' : 'incomplete'}</p><button class="button" type="button" data-action="inventory-report">Inspect and export inventory advisory</button><button class="button" type="button" data-action="save-comparison">Save comparison baseline</button>${state.comparisonBaseline ? '<p>Baseline · '+esc(short(state.comparisonBaseline.beforeSnapshotDigest))+'</p>' : ''}<button class="button" type="button" data-action="compare-snapshot" ${!state.comparisonBaseline ? 'disabled' : ''}>Compare with saved decision or baseline</button></div>`);
  }
  function formatMetric(metric) {
    const v = metric.distribution.p95;
    if (!Number.isFinite(v)) return 'Unavailable';
    if (metric.unit === 'ratio') return v > 0 && v < .000001 ? '&lt;0.0001%' : num(v * 100, 4) + '%';
    if (metric.unit === 'bytes' && v >= 1048576) return num(v / 1048576, 2) + ' MiB';
    return num(v, 4) + ' ' + esc(metric.unit);
  }
  function telemetryAge(metric) {
    const age = Date.now() - Date.parse(metric.coverage.to);
    const limit = window.cloudProofFreshness?.history ?? metric.freshness?.staleAfterMs;
    if (!Number.isFinite(age) || !Number.isFinite(limit)) return 'Unknown';
    if (age < -30000) return 'Future date';
    return metric.stale || age > limit ? 'Stale' : 'Within ' + limit / 60000 + 'm';
  }
  function telemetryPanel() {
    if (archived()) return '';
    const rows = Object.values(state.workspace?.telemetry?.metrics || {});
    return panel('Historical demand and source coverage', state.workspace?.telemetry?.sourceMode === 'fixture' ? 'ILLUSTRATIVE OFFLINE FIXTURE · not real measurements' : 'Imported historical matrices · current inventory is separate', rows.length ? `<div class="table-scroll"><table class="data-table"><thead><tr><th>Metric</th><th>Observed p95</th><th>Coverage</th><th>Freshness</th></tr></thead><tbody>${rows.map(m => `<tr><td>${esc(m.metric)}<br>${esc(m.definition?.aggregationScope || m.provenance?.mode)}</td><td>${formatMetric(m)}</td><td>${num(m.coverage.sampleCount,0)} aligned samples / ${num(m.coverage.durationSeconds,0)}s<br>${esc(m.coverage.from)} → ${esc(m.coverage.to)}</td><td>${telemetryAge(m)}<br>${esc(m.provenance.mode)}</td></tr>`).join('')}</tbody></table></div>` : empty('Inconclusive · CPU history missing', 'Recent, mapped repeated CPU history is required. Current inventory alone produces no proposals.'));
  }
  function fleetView() {
    const w = workload();
    const demo=archived() ? '<div class="sp-launch"><div><strong>Compare verification needs across candidates</strong><p>Compare two CPU limits with partial or complete inventory. Synthetic payments example.</p></div><button class="button" type="button" data-action="shared-example">Try shared planning</button></div>' : '';
    return demo + review.chart() + resourceSummary() + review.coverage() + review.fleet() + review.inventory() + observationActions() + telemetryPanel() + `<div class="grid-two">${topology()}${miniature()}</div><div class="grid-two">${panel('Selected workload', state.snapshot.provenance?.mode === 'archive' ? 'Original measured checkout experiment' : 'Imported / connected inventory', `<div class="panel-body"><dl class="identity-list"><dt>Workload</dt><dd>${esc(w?.namespace)} / ${esc(w?.name)}</dd><dt>Controller UID</dt><dd>${esc(w?.uid)}</dd><dt>Ready replicas</dt><dd>${num(w?.readyReplicas, 0)} / ${num(w?.replicas, 0)}</dd><dt>Observed at</dt><dd>${esc(state.snapshot.observedAt)}</dd><dt>Historical demand</dt><dd>${hasArchiveWorkload() ? 'Three eight-second baseline windows; no long-term demand coverage' : (state.workspace?.telemetry?.historySummary?.usable ? 'Mapped CPU history; see coverage below' : 'No verified matching historical demand source')}</dd><dt>Application evidence</dt><dd>${hasArchiveWorkload() ? '10 requests/s; 20ms CPU/request; finite scheduled-arrival windows' : 'Unavailable until matching measurements are imported'}</dd></dl></div>`)}${decisionPanel()}</div>${candidateTable()}`;
  }
  function renderContext() {
    $('cluster-select').innerHTML = (state.environments.length ? state.environments : [{ digest: state.snapshot.digest, label: state.snapshot.environmentId, mode: state.snapshot.provenance.mode }]).map(e => `<option value="${esc(e.digest)}" ${e.digest === state.snapshot.digest ? 'selected' : ''}>${esc(e.label)} · ${esc(e.mode)}${e.digest !== data.snapshot.digest ? ' · '+esc(date(e.observedAt))+' · '+esc(short(e.digest,7)) : ''}</option>`).join('');
    $('namespace-select').innerHTML = [...new Set(state.snapshot.workloads.map(w => w.namespace))].map(n => `<option ${n === workload()?.namespace ? 'selected' : ''}>${esc(n)}</option>`).join('');
    $('workload-select').innerHTML = options(state.snapshot.workloads.filter(w => w.namespace === workload()?.namespace), state.workloadId);
    $('profile-select').innerHTML = hasArchiveWorkload() ? '<option value="checkout-demo">Original checkout · 10 rps / 20ms CPU</option>' : '<option value="unavailable">Matching demand profile unavailable</option>';
    $('profile-select').disabled = true; $('cluster-select').disabled = state.environments.length < 2;
    $('context-source').textContent = archived() ? 'Verified original archive' : state.snapshot.provenance?.mode === 'connected' ? 'Connected read-only inventory' : state.snapshot.provenance?.mode === 'fixture' ? 'Synthetic software example' : 'Imported snapshot · provenance unverified';
    $('top-source').textContent = archived() ? 'Archived evidence · not live' : state.snapshot.provenance?.mode === 'connected' ? 'Last collected inventory · read only' : state.snapshot.provenance?.mode === 'fixture' ? 'Illustrative offline fixture' : 'Imported inventory';
    $('source-banner').innerHTML = `${badge('neutral', archived() ? 'ARCHIVED · CLUSTER CLEANED UP' : state.snapshot.provenance?.mode === 'fixture' ? 'SYNTHETIC · OFFLINE ONLY' : 'IMPORTED / LAST OBSERVED')}<span>Observed ${esc(date(state.snapshot.observedAt))}. ${archived() ? 'Current capacity is not established. ' : ''}<strong>${state.mode === 'current' || !archived() ? 'Current-time checks cannot reuse stale placement.' : 'Advice is scoped to the original experiment.'}</strong></span>`;
    $('generate-top').disabled = Boolean(state.busy) || !workload(); $('generate-top').textContent = state.candidates.length ? 'Regenerate candidates ↗' : 'Generate candidates ↗';
    $('export-top').disabled = !state.decision || Boolean(state.busy); $('verification-count').textContent = state.decision ? String(Object.keys(state.decision.verdicts).length) : '—';
    $('revision-footer').textContent = `revision ${short(data.implementation.revision)} · source ${short(data.implementation.sourceDigest)} · advisory only`;
  }
  function render() {
    const page = views[state.view] || views.fleet;
    $('page-eyebrow').textContent = page[0]; $('page-title').textContent = page[1]; $('page-subtitle').textContent = page[2]; $('breadcrumb-current').textContent = page[3]; document.title = `CloudProof · ${page[3]}`;
    document.querySelectorAll('[data-view]').forEach(el => el.setAttribute('aria-current', el.dataset.view === state.view ? 'page' : 'false'));
    renderContext();
    const body = state.view === 'fleet' ? fleetView() : state.view === 'replay' ? review.replay() : state.view === 'optimization' ? resourceSummary() + matrix() + telemetryPanel() + `<div class="grid-two">${candidateTable()}${decisionPanel()}</div><div class="grid-two">${exactDiff()}${probePanel()}</div>` : state.view === 'dependencies' ? `<div class="grid-two">${topology()}${miniature()}</div>${graphInspector()}` : state.view === 'verification' ? verificationView() : state.view === 'observe' ? outcomeView() : `<div class="theatre-grid"><div class="theatre-left"><div class="grid-two grid-equal">${topology()}${miniature()}</div>${evidencePanel()}${decisionPanel()}</div>${timeline()}</div>`;
    $('view-content').innerHTML = (['fleet','replay'].includes(state.view) ? '' : workflow()) + body; save();
  }
  async function compareCandidates(inputs, active, previous) {
    const rows = [];
    for (const [index, input] of inputs.entries()) {
      if (!active()) throw Error('Comparison changed. Reopen the plan.');
      const d = await api('evaluate', input);
      if (d.snapshotDigest !== input.snapshotDigest || d.candidateId !== input.candidateId ||
          d.workloadId !== input.workloadId || d.mode !== input.mode || d.checkpoint !== input.checkpoint ||
          d.policy !== input.policy || d.environmentId !== input.environmentId)
        throw Error('Comparison response does not match the selected scope.');
      if (previous) {
        const prior = previous[index];
        const {contentDigest, ...body} = d;
        if (d.entityType !== 'VerificationDecision' || d.productionApproval !== false || d.automaticSync !== false ||
            d.manifestDigest !== prior.manifestDigest || d.candidate?.contentDigest !== prior.candidate.contentDigest ||
            d.identity?.sourceDigest !== prior.identity.sourceDigest || d.identity.sourceRevision !== prior.identity.sourceRevision ||
            d.identity.archiveDigest !== prior.identity.archiveDigest || await window.cloudProofReconcile.hash(body) !== contentDigest)
          throw Error('Recheck identity mismatch. Reopen the workload before comparing.');
      }
      rows.push(d);
    }
    return rows;
  }
  function planComparison() {
    let epoch = state.epoch;
    const current = () => epoch === state.epoch && !state.busy;
    function suspend() {
      if (!current()) return;
      invalidate();
      epoch = state.epoch;
      message('Comparison withheld. Recheck the saved candidates or import current evidence.', true);
      render();
    }
    async function recheckComparison(previous, active) {
      const inputs = previous.map(({snapshotDigest,environmentId,workloadId,candidateId,mode,checkpoint,policy}) =>
        ({snapshotDigest,environmentId,workloadId,candidateId,mode,checkpoint,policy}));
      const rows = await compareCandidates(inputs, () => current() && active(), previous);
      // Only publish a complete, validated batch. A closed or replaced dialog loses its claim.
      return {rows, apply() {
        if (!current() || !active()) throw Error('Comparison changed. Reopen the plan.');
        invalidate();
        epoch = state.epoch;
        state.matrix = rows;
        state.decision = rows.find(d => d.candidateId === state.candidateId);
        message('Rechecked the saved comparison. Evidence timestamps are unchanged.');
        render();
      }};
    }
    return {rows:state.matrix,recheckComparison,suspend};
  }
  async function evaluateSelection() {
    if (!candidate()) return message('Generate and select a candidate first.', true);
    return run('Evaluating exact candidate evidence', () => api('evaluate', context()), value => { state.reviewReport = null; state.decision = value; message(`${value.candidateId}: ${value.overall}. Independent objective verdicts are available.`); });
  }
  async function selectCandidate(id) {
    if (!state.candidates.some(c => c.id === id)) return;
    const matrix = state.matrix; invalidate(); state.matrix = matrix; state.candidateId = id; state.eventId = measurement(id)?.id || null; render();
    await evaluateSelection();
  }
  async function loadWorkspace(extra = {}) {
    const value = await api('workspace', context(extra));
    if (value.snapshot.digest !== state.snapshot.digest || value.workloadId !== state.workloadId) return;
    state.workspace = value; state.environments = value.environments; return value;
  }
  function selectEvent(id) {
    const row = receipts().find(item => item.id === id);
    if (!row) return;
    if (row.candidateId && row.candidateId !== state.candidateId && state.candidates.some(c => c.id === row.candidateId)) {
      invalidate(); state.candidateId = row.candidateId; state.eventId = id; render(); evaluateSelection(); return;
    }
    state.eventId = id; render();
  }
  function showArtifact(value) { state.artifact = value; $('artifact-title').textContent = ({'cloudproof.decision-review':'Decision fragility and expiry','cloudproof.trace-pair':'Matched request traces','cloudproof.snapshot-comparison':'Snapshot comparison','cloudproof.infrastructure-advisory':'Inventory observations'})[value.kind] || 'Advisory configuration and evidence'; $('artifact-note').textContent = value.note || value.statement || 'Exact manifest changes and source identities. No infrastructure write or Argo sync is authorized.'; $('artifact-summary').innerHTML = review.report(value); $('artifact-raw').open = value.kind !== 'cloudproof.snapshot-comparison'; $('artifact-preview').textContent = JSON.stringify(value, null, 2); $('artifact-dialog').showModal(); message('Advisory export ready. Review the exact changes; no deployment was requested.'); }
  function useSnapshot(snapshot) { invalidate(); state.workspace = null; state.snapshot = snapshot; state.workloadId = archived() ? data.archive.workloadId : snapshot.workloads[0]?.id || null; state.candidates = []; state.candidateId = null; state.eventId = null; state.view = 'fleet'; state.mode = snapshot.digest === data.snapshot.digest ? 'historical' : 'current'; state.checkpoint = 'final'; state.graphNodeId = snapshot.digest === data.snapshot.digest ? 'service:api' : 'workload:' + state.workloadId; render(); }
  function openHandoff(d) {
    const epoch=state.epoch;
    window.openEvidenceHandoff({api,persistent:!pitchSession,candidateId:d.candidateId,
      binding:{decisionId:d.id,decisionDigest:d.contentDigest,manifestDigest:d.manifestDigest,snapshotDigest:d.snapshotDigest},
      imported:async ()=>{
        if (epoch!==state.epoch) return message('Evidence saved for the previous selection. Reopen that workload to evaluate.',true);
        if ($('sp-dialog').open) $('sp-dialog').close();
        invalidate();
        state.candidateId=d.candidateId;
        state.workspace=null;
        state.view='verification';
        render();
        try {
          const updated=await loadWorkspace();
          if (!updated) return;
          state.candidates=updated.candidates || [];
          if (!candidate()) {
            state.candidateId=null;
            message('Evidence saved. Regenerate candidates with current history before evaluating.',true);
            render(); return;
          }
          await evaluateSelection();
        } catch { message('Evidence saved. Reload the workload before evaluating it.',true); }
      }
    });
  }
  async function action(name, e) {
    if (name==='handoff' && state.decision) return openHandoff(state.decision);
    if (name==='placement-review' && state.decision) {
      const d=state.decision;
      return window.openPlacementReview({api,binding:{decisionId:d.id,decisionDigest:d.contentDigest,
        manifestDigest:d.manifestDigest,snapshotDigest:d.snapshotDigest},candidateId:d.candidateId});
    }
    if (['render-review','rollback-review'].includes(name) && state.decision) {
      const { id:decisionId, contentDigest } = state.decision;
      return run('Revalidating the saved decision', () => api('export', {decisionId}), bundle => {
        if (bundle.decision?.id !== decisionId || bundle.decision.contentDigest !== contentDigest ||
            state.decision?.contentDigest !== contentDigest) throw Error('Decision changed. Reopen the review.');
        window.openRenderReview(bundle, name === 'rollback-review');
      });
    }
    if (name === 'shared-plan' || name === 'shared-example') {
      if (state.busy) return;
      const example=name==='shared-example';
      if (!example && !state.matrix?.length) await action('evaluate-all');
      if (!example && !state.matrix?.length) return;
      window.openSharedPlan({api,...(example?{rows:null}:planComparison()),openHandoff,connect:()=>action('connections')});
      return;
    }
    if (name === 'probe-ledger') return window.openProbeLedger({ decision:state.decision, api });
    if (name === 'review-open') { go('verification'); return sensitivity.action('fragility'); }
    if (name.startsWith('review-')) return sensitivity.action(name.slice(7));
    if (review.handle(name, e, render, showArtifact, chooseWindow, () => useSnapshot(data.snapshot))) return;
    if (name === 'example') return importReview.example();
    if (name === 'search') { $('finder-input').value = ''; finder(); $('finder').showModal(); $('finder-input').focus?.(); return; }
    if (name === 'close-search') { $('finder').close(); return; }
    if (name === 'evaluate-all' && state.candidates.length) {
      const epoch = state.epoch;
      const inputs = state.candidates.map(c => context({candidateId:c.id}));
      return run('Checking each candidate', () => compareCandidates(inputs, () => epoch === state.epoch), rows => {
        state.matrix = rows;
        state.reviewReport = null; state.decision = rows.find(d => d.candidateId === state.candidateId);
        message('Compared ' + rows.length + ' candidates. Expand any verdict for its reason.');
      });
    }
    if (name === 'connections') { $('connection-error').hidden = true; $('connections-dialog').showModal(); return; }
    if (name === 'close-connections') { $('connections-dialog').close(); return; }
    if (name === 'close-artifact') { $('artifact-dialog').close(); return; }
    if (name === 'restore-study') { useSnapshot(data.snapshot); $('connections-dialog').close(); message('Original checkout archive restored. No imported data inherits its measurements.'); return; }
    if (name === 'generate') {
      return run('Generating bounded candidates', () => api('candidates', context(archived() ? {} : { allowedEdits: ['cpu-request','cpu-limit'] })), value => {
        state.reviewReport = null; state.matrix = null; state.probePlan = null; state.restored = false; state.policyHistory = null;
        if (state.workspace) state.workspace.generation = value;
        state.candidates = value.candidates; state.candidateId = value.candidates[0]?.id || null; state.eventId = measurement(state.candidateId)?.id || null; state.decision = null; state.outcome = null; state.view = 'optimization'; window.scrollTo?.(0,0); message(state.candidates.length ? `${state.candidates.length} candidates generated. Select a row or evaluate it to recompute all objectives.` : `Inconclusive: ${(value.missingEvidence || ['Matching history is missing.']).join(' ')}`);
      });
    }
    if (name === 'verify') { go('verification'); return evaluateSelection(); }
    if (name === 'plan') return run('Inspecting probe applicability', () => api('probes/plan', context()), value => { state.probePlan = value; message('Probe plan inspected. No remote or staging acquisition was executed.'); });
    if (name === 'policy-history') return run('Checking frozen policy selection', () => api('policies/history', { policy: state.policy, caseId: 'heldout-2-1', budgetSeconds: 1.029, index: 0, reveal: false }), value => { state.policyHistory = value; message('Original pre-acquisition selection inspected. No held-out result was revealed or used for tuning.'); });
    if (name === 'export') {
      if (!state.decision) return message('Evaluate the selected candidate before exporting.', true);
      return run('Checking advisory identity', () => api('export', { decisionId: state.decision.id }), showArtifact);
    }
    if (name === 'download-artifact') {
      if (!state.artifact) return;
      const url = URL.createObjectURL(new Blob([JSON.stringify(state.artifact, null, 2) + '\n'], { type: 'application/json' }));
      const anchor = document.createElement('a'); anchor.href = url; anchor.download = state.artifact.kind === 'cloudproof.decision-review' ? 'cloudproof-decision-review.json' : state.artifact.kind === 'cloudproof.trace-pair' ? 'cloudproof-trace-pair.json' : `cloudproof-${state.candidateId || 'decision'}-advisory.json`; document.body.append(anchor); anchor.click(); anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); return;
    }
    if (name === 'reconcile') return run('Reconciling retained outcome', () => api('outcome', { decisionId: state.decision?.id }), value => { state.outcome = value; message('Original outcome reconciled. No new deployment occurred.'); });
    if (name === 'inspect-post') { state.view = 'theatre'; state.eventId = data.recordedOutcome?.postSync?.id; render(); return; }
    if (name === 'inventory-report') return run('Reading original collection receipts', () => api('inventory/observations', context()), showArtifact);
    if (name === 'save-comparison') {
      state.comparisonBaseline = { beforeSnapshotDigest: state.snapshot.digest, decisionId: state.decision?.id || null };
      if (!pitchSession) {
        try { window.localStorage?.setItem('cloudproof.snapshot-comparison.v1', JSON.stringify(state.comparisonBaseline)); } catch {}
      }
      message(pitchSession ? 'Baseline retained for this pitch page only.' : 'Saved the exact decision/snapshot baseline. Later observations will not refresh its approval.');
      render(); return; }
    if (name === 'compare-snapshot') { if (!state.comparisonBaseline) return; return run('Comparing later observations', () => api('snapshots/compare', { ...state.comparisonBaseline, afterSnapshotDigest: state.snapshot.digest }), showArtifact); }
    if (name === 'import-metrics' || name === 'import-staging') {
      const epoch = state.epoch;
      if (archived()) { $('connection-error').textContent = 'Select an imported workload; the archive cannot be extended.'; $('connection-error').hidden = false; return; }
      try {
        const value = JSON.parse($(name === 'import-metrics' ? 'telemetry-json' : 'staging-json').value);
        await api(name === 'import-metrics' ? 'metrics/import' : 'staging/import', context({ data: value }));
        if (epoch !== state.epoch) return;
        invalidate(); state.candidates = []; state.candidateId = null;
        const updated = await loadWorkspace({ allowedEdits: ['cpu-request','cpu-limit'] });
        if (!updated) return;
        state.candidates = updated.candidates || []; state.candidateId = state.candidates[0]?.id || null;
        $('connections-dialog').close(); message('Imported source-bound evidence. Evaluate candidate verdicts.'); render();
      } catch (error) { $('connection-error').textContent = error.message; $('connection-error').hidden = false; }
      return;
    }
    if (name === 'import-plan') {
      if (!await action('import-fleet')) return;
      const epoch=state.epoch;
      state.policy='cheapest-first';
      await action('generate');
      if (epoch===state.epoch && state.candidates.length) await action('shared-plan');
      return;
    }
    if (name === 'import-fleet' || name === 'connect-live') {
      const epoch = state.epoch; $('connection-error').hidden = true;
      if (state.busy) return;
      state.busy = 'Reading inventory'; render();
      try {
        const input = name === 'import-fleet' ? importReview.read() : { context: $('kube-context').value.trim(), namespaces: $('kube-namespaces').value.split(',').map(n => n.trim()).filter(Boolean), nodeMode: $('node-mode').value, credentialScope: $('dedicated-credentials').checked ? 'dedicated-read-only' : null };
        if (name==='import-fleet') importReview.saving(true);
        const result = await api(name === 'import-fleet' ? 'inventory/import' : 'inventory/connect', input);
        if (epoch !== state.epoch) return;
        const scope = {snapshotDigest:result.digest, environmentId:result.environmentId, workloadId:result.workloads[0]?.id};
        if (input.telemetry) {
          const target = result.workloads.find(w => w.uid === input.telemetry.workloadUid);
          if (!target) throw Error('Telemetry workload UID is absent from the imported inventory.');
          scope.workloadId = target.id;
        }
        const next = await api('workspace', scope);
        if (epoch !== state.epoch) return;
        useSnapshot(result); state.workloadId = next.workloadId; state.graphNodeId = 'workload:' + next.workloadId; state.workspace = next; state.environments = next.environments;
        if (name==='import-fleet') importReview.clear();
        $('connections-dialog').close(); message('Inventory loaded. Archived telemetry stays separate.'); render(); return true;
      } catch (error) { if (epoch === state.epoch) { $('connection-error').textContent = error instanceof SyntaxError ? 'Enter valid snapshot JSON. Secrets and kubeconfigs are not accepted.' : error.message; $('connection-error').hidden = false; } }
      finally { if (name==='import-fleet') importReview.saving(false); if (epoch === state.epoch) { state.busy = null; render(); } } return;
    }
    if (name === 'play') {
      if (state.playTimer) { stopPlayback(); render(); return; }
      const rows = receipts(); if (!rows.length) return;
      state.playTimer = setInterval(() => { const i = rows.findIndex(e => e.id === selectedEvent()?.id); if (i >= rows.length - 1) { stopPlayback(); render(); } else selectEvent(rows[i + 1].id); }, 1500); render();
    }
  }
  document.addEventListener('click', e => {
    const el = e.target.closest('[data-action], [data-workload], [data-view], [data-navigate], [data-select-candidate], [data-select-node], [data-select-event]');
    if (!el || el.disabled) return;
    if (el.dataset.action) { action(el.dataset.action, e); return; }
    if ($('finder').open) $('finder').close();
    if (el.dataset.workload) { switchWorkload(el.dataset.workload); go('fleet'); return; }
    if (el.dataset.view || el.dataset.navigate) { go(el.dataset.view || el.dataset.navigate); return; }
    if (el.dataset.selectCandidate) { selectCandidate(el.dataset.selectCandidate); return; }
    if (el.dataset.selectNode) { state.graphNodeId = el.dataset.selectNode; render(); return; }
    if (el.dataset.selectEvent) selectEvent(el.dataset.selectEvent);
  });
  document.addEventListener('keydown', e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && !document.querySelector('dialog[open]')) {
      e.preventDefault(); action('search'); return;
    }
    const el = e.target.closest('g[data-select-node]'); if (el && ['Enter', ' '].includes(e.key)) { e.preventDefault(); state.graphNodeId = el.dataset.selectNode; render(); } });
  document.addEventListener('change', e => {
    if (e.target.id === 'evidence-checkpoint' || e.target.id === 'evaluation-mode' || e.target.id === 'policy-select') {
      invalidate(); state[e.target.id === 'evidence-checkpoint' ? 'checkpoint' : e.target.id === 'evaluation-mode' ? 'mode' : 'policy'] = e.target.value; render(); evaluateSelection();
    }
  });
  $('workload-select').addEventListener('change', e => switchWorkload(e.target.value));
  $('namespace-select').addEventListener('change', e => {
    const w = state.snapshot.workloads.find(row => row.namespace === e.target.value);
    if (w) switchWorkload(w.id);
  });
  $('cluster-select').addEventListener('change', async e => {
    const digest = e.target.value;
    const epoch = ++state.epoch;
    state.busy = 'Loading environment';
    try {
      const next = await api('workspace', {snapshotDigest:digest});
      if (epoch !== state.epoch || next.snapshot.digest !== digest) return;
      useSnapshot(next.snapshot); state.workspace = next; state.environments = next.environments;
      message('Environment changed. Previous decisions cleared.'); render();
    } catch (error) { if (epoch === state.epoch) message(error.message, true); }
    finally { if (epoch === state.epoch) { state.busy = null; render(); } }
  });
  $('open-connections').addEventListener('click', () => action('connections'));
  const importReview=window.createImportReview({api,pitch:!!pitchSession});
  window.addEventListener('pagehide', stopPlayback);
  window.cloudProofPlatform = { getState: () => ({ platformVersion: 2, ready: true, view: state.view, workloadId: state.workloadId,
    candidateId: state.candidateId, eventId: selectedEvent()?.id || null, graphNodeId: state.graphNodeId, decisionId: state.decision?.id || null,
    generated: state.candidates.length > 0, verified: Boolean(state.decision), status: state.decision?.overall || null, snapshotDigest: state.snapshot.digest,
    mode: state.mode, checkpoint: state.checkpoint, busy: state.busy, restored: state.restored }) };
  async function restore() {
    if (pitchSession) {
      message('Pitch mode · Files stay in local server memory. Reload to clear this workspace. Live collection is disabled.');
      return;
    }
    try { const saved = JSON.parse(window.localStorage?.getItem('cloudproof.snapshot-comparison.v1') || 'null'); if (/^[a-f0-9]{64}$/.test(saved?.beforeSnapshotDigest)) state.comparisonBaseline = saved; } catch {}
    const epoch = state.epoch;
    let stored = {};
    try { stored = JSON.parse(window.localStorage?.getItem('cloudproof.decision-workspace.v1') || '{}'); } catch { /* Ignore unreadable selection metadata. */ }
    const query = new URL(window.location.href).searchParams;
    const value = key => query.get(key) || stored[key];
    if (value('snapshotDigest') && value('snapshotDigest') !== data.snapshot.digest) {
      try { const imported = await api('workspace', { snapshotDigest: value('snapshotDigest'), workloadId: value('workloadId') }); if (epoch !== state.epoch) return; state.snapshot = imported.snapshot; state.workloadId = imported.workloadId; state.workspace = imported; state.environments = imported.environments; }
      catch { message('The previous imported snapshot must be imported again. Its candidate, decision and telemetry were not attached to the archive.', true);
      return; }
    }
    if (archived() && state.snapshot.workloads.some(w => w.id === value('workloadId'))) state.workloadId = value('workloadId');
    if (Object.hasOwn(views, value('view'))) state.view = value('view');
    if (['historical', 'current'].includes(value('mode'))) state.mode = value('mode');
    if (['final', 'before-staging'].includes(value('checkpoint'))) state.checkpoint = value('checkpoint');
    if (!hasArchiveWorkload()) { state.mode = 'current'; state.checkpoint = 'final'; }
    if (policyOptions.some(([id]) => id === value('policy'))) state.policy = value('policy');
    if (value('graphNodeId') && graph().nodes.some(n => n.id === value('graphNodeId'))) state.graphNodeId = value('graphNodeId');
    if (value('eventId')) state.eventId = value('eventId');
    const candidateId = value('candidateId');
    if (candidateId || value('generated')) {
      const result = await api('candidates', context()); if (epoch !== state.epoch) return; state.candidates = result.candidates;
      state.candidateId = result.candidates.some(c => c.id === candidateId) ? candidateId : result.candidates[0]?.id || null;
    }
    const decisionId = value('decisionId');
    if (decisionId && state.candidateId) {
      try {
        const decision = await api(`decisions/${encodeURIComponent(decisionId)}`);
        if (epoch !== state.epoch) return;
        if (decision.snapshotDigest !== state.snapshot.digest || decision.environmentId !== state.snapshot.environmentId
          || decision.workloadId !== state.workloadId || decision.candidateId !== state.candidateId || decision.mode !== state.mode
          || decision.checkpoint !== state.checkpoint || decision.policy !== state.policy) throw Error('Saved decision context differs.');
        const check = await api('decision/check', { decision });
        if (epoch !== state.epoch) return;
        if (!check.ok) throw Error('Saved decision no longer verifies for the current source/evidence.');
        state.decision = decision; state.restored = true; message(`Restored exact decision ${short(decision.id)}. Evidence identity rechecked.`);
      } catch (error) { message(`${error.message} Re-evaluate the selected candidate.`, true); }
    }
  }
  document.body.classList.add('decision-platform'); $('boot-state').hidden = true; $('application').hidden = false;
  const pitch=window.location.hash==='#shared-plan';
  window.addEventListener?.('hashchange',()=>{
    if (window.location.hash==='#shared-plan' && !document.querySelector('dialog[open]')) action('shared-example');
  });
  restore().then(()=>{
    render();
    if (pitch) action('shared-example');
  }).catch(error => { message(error.message, true); render(); });
}

(async function openWorkspace() {
  // The v1 DOM harness and older exports have no location; preserve their original behavior.
  if (!window.location || new URL(window.location.href).searchParams.get('workspace') === 'study') { legacyPlatform(); return; }
  try {
    if (window.pitchLanding?.(new URL(window.location.href).searchParams.get('demo'))) return;
    const response = await fetch('/api/v2/bootstrap');
    if (response.status===429 && window.pitchLanding?.('full')) return;
    if (response.status === 404) { legacyPlatform(); return; }
    const data = await response.json();
    if (!response.ok) throw Error(data?.error?.message || `Decision bootstrap failed (${response.status}).`);
    if (data?.schema !== 'cloudproof.decision-platform.v1' || !data.snapshot || !Array.isArray(data.candidates)) throw Error('The decision server returned an incompatible contract.');
    const session=response.headers?.get?.('X-CloudProof-Session');
    if (session || data.pitchReadiness) {
      let verified=false;
      try { verified=!!session && await window.verifyPitchReadiness(data); }
      catch { /* A missing asset or invalid digest must not admit an unverified pitch. */ }
      if (!verified) {
        if (session) fetch('/api/v2/session/end',{method:'POST',headers:{'X-CloudProof-Session':session},keepalive:true}).catch(()=>{});
        window.pitchLanding('invalid');
        return;
      }
    }
    decisionPlatform(data, session, response);
  } catch (error) {
    const target = document.getElementById('boot-state');
    target.textContent = `The decision workspace could not load: ${error.message} Start the local application server and reload. The later study remains available at ?workspace=study.`;
  }
})();
