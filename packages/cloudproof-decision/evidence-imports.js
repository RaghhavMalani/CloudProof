'use strict';
const { digest, assertNoSecrets } = require('./contracts');
const telemetry = require('./telemetry');
const FRESHNESS = require('./freshness');
const fail = message => { throw Object.assign(Error(message), { code: 'invalid-evidence-import' }); };
const TYPES = {
    'cpu-usage-cores': ['cores', 'CPU rate per container; maximum across observed replicas'],
    'cpu-throttled-period-ratio': ['ratio', 'Throttled periods divided by all periods; maximum across observed replicas'],
    'memory-working-set-bytes': ['bytes', 'Container working set; maximum across observed replicas'],
    'memory-usage-bytes': ['bytes', 'Container memory usage; maximum across observed replicas'],
    'container-restarts-total': ['count', 'Cumulative restart counter; resets are reported, not interpreted as negative restarts'],
    'workload-latency-p99-ms': ['ms', 'Operator-computed request latency p99; observational, not candidate verification'],
    'workload-error-ratio': ['ratio', 'Operator-computed error/request ratio; observational, not candidate verification'],
    'workload-request-rate': ['requests/s', 'Operator-computed requests per second'],
};
function importMetrics(input, { snapshot, workload, now = Date.now() }) {
    assertNoSecrets(input);
    if (input?.kind !== 'cloudproof.telemetry-package' || input.schemaVersion !== 1 || input.environmentId !== snapshot.environmentId
        || input.workloadUid !== workload.uid || !Array.isArray(input.metrics) || !input.metrics.length || input.metrics.length > 8) fail('Telemetry package version or exact environment/workload identity differs.');
    const containers = workload.manifest.spec.template.spec.containers;
    if (!containers.some(c => c.name === input.containerName)) fail('Map telemetry to an explicit container in this workload.');
    const pods = snapshot.pods.filter(p => p.workloadId === workload.id && p.phase === 'Running');
    const expectedPods = new Map(pods.map(p => [p.name, p.uid]));
    const metrics = {};
    for (const item of input.metrics) {
        const definition = TYPES[item.metric];
        if (!definition || metrics[item.metric] || item.unit !== definition[0] || typeof item.query !== 'string' || !item.query.trim() || item.query.length > 4000) fail('Metric definition, query, unit or uniqueness is invalid.');
        const workloadMetric = item.metric.startsWith('workload-');
        const series = item.data?.data?.result;
        if (!Array.isArray(series) || !series.length) fail('Historical matrix series are required.');
        if (!workloadMetric) {
            const seen = new Set();
            for (const row of series) {
                const labels = row.metric;
                if (!expectedPods.has(labels?.pod) || expectedPods.get(labels.pod) !== labels.uid
                    || labels.container !== input.containerName || seen.has(labels.pod)) fail('Telemetry pod/container labels are mismatched, unresolved or duplicated.');
                seen.add(labels.pod);
            }
            if (!expectedPods.size || seen.size !== expectedPods.size || pods.length !== workload.replicas) fail('CPU/resource telemetry must cover every currently mapped replica.');
        }
        const value = telemetry.importPrometheus(item.data, { metric: item.metric, aggregation: 'maximum',
            environmentId: snapshot.environmentId, workloadId: workload.id, now,
            requiredLabels: { namespace: workload.namespace, deployment: workload.name, ...(!workloadMetric ? { container: input.containerName } : {}) } });
        const { contentDigest, ...record } = value;
        record.definition = { query: item.query, sourceUnit: item.unit, description: definition[1], aggregationScope: workloadMetric ? 'workload' : 'maximum-per-replica-container', containerName: input.containerName };
        record.containerName = input.containerName;
        record.collectedAt = new Date(now).toISOString();
        record.coverage.expectedPodCount = workload.replicas;
        record.coverage.mappedPodCount = workloadMetric ? null : series.length;
        record.freshness = { ageMs: now - Date.parse(record.coverage.to), staleAfterMs: FRESHNESS.history };
        record.provenance.mode = input.sourceMode === 'fixture' ? 'fixture' : 'import';
        record.provenance.limitations.push('Source authenticity and query execution are operator assertions. Imported values do not prove an experiment occurred.');
        record.contentDigest = digest(record);
        metrics[item.metric] = record;
    }
    return { kind: 'cloudproof.telemetry-context', schemaVersion: 1, environmentId: snapshot.environmentId, workloadId: workload.id,
        containerName: input.containerName, metrics, history: metrics['cpu-usage-cores'] || null, collectedAt: new Date(now).toISOString(), inputDigest: digest(input),
        sourceMode: input.sourceMode === 'fixture' ? 'fixture' : 'import' };
}
function usableHistory(history, now) {
    if (!history) return { usable: false, reason: 'Mapped repeated CPU usage history is missing.' };
    if (history.provenance?.mode === 'archive') return { usable: true };
    const end = Date.parse(history.coverage?.to), duration = history.coverage?.durationSeconds;
    if (!Number.isFinite(end) || end > now + 30000 || now - end > FRESHNESS.history) return { usable: false, reason: 'CPU history is stale or future-dated; import a recent range ending within 15 minutes.' };
    if (duration < 120 || history.coverage?.sampleCount < 3 || history.coverage?.completeSeries !== true) return { usable: false, reason: 'CPU history needs at least three aligned samples spanning two minutes.' };
    const times = history.samples.map(s => Date.parse(s.observedAt));
    if (times.some((t, i) => i && t - times[i - 1] > Math.max(120000, duration * 1000 / 2))) return { usable: false, reason: 'CPU history has excessive gaps; declared range duration is not coverage.' };
    return { usable: true };
}
function importStaging(input, { snapshot, workload, candidate, now = Date.now() }) {
    assertNoSecrets(input);
    if (input?.kind !== 'cloudproof.staging-measurements' || input.schemaVersion !== 1 || input.environmentId !== snapshot.environmentId
        || input.snapshotDigest !== snapshot.digest || input.workloadUid !== workload.uid || input.candidateManifestDigest !== candidate.manifestDigest
        || input.candidateSpecDigest !== candidate.candidateSpecDigest) fail('Staging evidence must bind the exact environment, snapshot, workload and candidate configuration.');
    if (input.loadProfile?.type !== 'fixed-rate-complete-window') fail('Only complete fixed-rate staging windows are supported by this adapter.');
    if (typeof input.experimentId !== 'string' || !input.experimentId.trim() || !input.loadProfile?.id || !Number.isFinite(input.loadProfile.requestsPerSecond)
        || input.loadProfile.requestsPerSecond <= 0 || input.independence?.attested !== true || typeof input.independence.method !== 'string' || !input.independence.method.trim()) fail('Declare experiment/load identity and an independently collected window design.');
    const images = candidate.manifest.spec.template.spec.containers.map(c => ({ name: c.name, image: c.image || null }));
    if (digest(input.images) !== digest(images) || images.some(i => !/@sha256:[a-f0-9]{64}$/.test(i.image || ''))) fail('Measured container images must match the candidate.');
    if (!Number.isFinite(input.slo?.latencyTargetMs) || input.slo.latencyTargetMs <= 0 || !Number.isFinite(input.slo.maxErrorRatio)
        || input.slo.maxErrorRatio < 0 || input.slo.maxErrorRatio > 1 || !input.slo.id) fail('Explicit SLO identity and thresholds are required.');
    if (!Array.isArray(input.windows) || !input.windows.length || input.windows.length > 100) fail('Provide bounded raw staging windows.');
    let previousEnd = -Infinity;
    const ids = new Set();
    const windows = input.windows.map(w => {
        const start = Date.parse(w.startedAt), end = Date.parse(w.endedAt), received = Date.parse(w.receivedAt);
        if (!w.id || ids.has(w.id) || ![start, end, received].every(Number.isFinite) || start < previousEnd || start < Date.parse(snapshot.observedAt)
            || end <= start || received < end || received > now + 30000) fail('Staging windows are duplicated, overlapping, future-dated or precede their snapshot.');
        ids.add(w.id); previousEnd = end;
        const scheduled = Math.round(input.loadProfile.requestsPerSecond * (end - start) / 1000);
        if (w.completeRequestAccounting !== true || w.droppedRequests !== 0 || w.scheduledRequests !== scheduled || w.latenciesMs?.length !== scheduled) fail('Incomplete offered-load/request accounting cannot establish the declared staging load.');
        if (!Array.isArray(w.latenciesMs) || w.latenciesMs.length < 100 || w.latenciesMs.length > 100000
            || w.latenciesMs.some(v => !Number.isFinite(v) || v < 0) || !Number.isInteger(w.errors) || w.errors < 0 || w.errors > w.latenciesMs.length) fail('Raw latency samples and valid error/request counts are required.');
        return { id: w.id, candidateId: candidate.id, environmentId: snapshot.environmentId, workloadId: workload.id, manifestSpecDigest: candidate.candidateSpecDigest,
            startedAt: w.startedAt, endedAt: w.endedAt, receivedAt: w.receivedAt, p99Ms: telemetry.quantile(w.latenciesMs, .99), errors: w.errors, requestCount: w.latenciesMs.length,
            sourceRefs: [{ kind: 'operator-staging-window', digest: digest(w), observedAt: w.receivedAt }], title: input.experimentId + ' / ' + w.id,
            latencyTargetMs: input.slo.latencyTargetMs, scope: 'operator-supplied-staging', sourceMode: input.sourceMode === 'fixture' ? 'fixture' : 'import' };
    });
    return { kind: 'cloudproof.staging-context', schemaVersion: 1, experimentId: input.experimentId, snapshotDigest: snapshot.digest,
        workloadId: workload.id, candidateManifestDigest: candidate.manifestDigest, candidateSpecDigest: candidate.candidateSpecDigest,
        slo: input.slo, loadProfile: input.loadProfile, images, windows, independence: input.independence, importedAt: new Date(now).toISOString(), inputDigest: digest(input),
        provenance: { mode: input.sourceMode === 'fixture' ? 'fixture' : 'import', sourceRefs: [{ kind: 'staging-import', digest: digest(input) }],
            limitations: ['Sample p99 and finite error counts are descriptive, not population-SLO confidence bounds.', 'Independence, load and authenticity are operator assertions, not independently certified by this import.'] } };
}
function stagingVerdicts(record, now) {
    const unknown = reason => ({ latency: { status: 'Inconclusive', reason, evidenceRefs: [], scope: 'operator-supplied-staging' }, errors: { status: 'Inconclusive', reason, evidenceRefs: [], scope: 'operator-supplied-staging' }, windows: [] });
    if (!record) return unknown('Import independent staging windows bound to this exact candidate and snapshot.');
    const windows = record.windows;
    if (windows.some(w => Date.parse(w.receivedAt) > now) || now - Date.parse(windows.at(-1).receivedAt) > FRESHNESS.staging) return unknown('Matching staging windows are not yet visible or are stale.');
    if (record.provenance.mode === 'fixture') return unknown('Illustrative fixture windows cannot support an infrastructure recommendation.');
    const worst = Math.max(...windows.map(w => w.p99Ms)), near = worst >= record.slo.latencyTargetMs * .75;
    const enough = windows.length >= (near ? 3 : 2);
    const refs = [...record.provenance.sourceRefs, ...windows.flatMap(w => w.sourceRefs)];
    const common = { experiment: { id: record.experimentId, loadProfile: record.loadProfile, slo: record.slo, images: record.images, independence: record.independence }, scope: 'operator-supplied-staging', evidenceRefs: refs, observedAt: windows.at(-1).receivedAt, windowCount: windows.length, samplingLimitations: record.provenance.limitations };
    const violation = windows.find(w => w.p99Ms > record.slo.latencyTargetMs), error = windows.find(w => w.errors / w.requestCount > record.slo.maxErrorRatio);
    return { latency: { ...common, status: violation ? 'Fail' : enough ? 'Pass' : 'Inconclusive', observedP99Ms: worst, targetMs: record.slo.latencyTargetMs, nearBoundary: near,
            reason: violation ? 'A matching imported window exceeds the declared latency SLO.' : enough ? 'Repeated matching imported windows meet the descriptive latency threshold.' : 'Repeated independent windows are insufficient, especially near the SLO.', firstFailureWitness: violation || null },
        errors: { ...common, status: error ? 'Fail' : enough ? 'Pass' : 'Inconclusive', reason: error ? 'A matching imported window exceeds the error ratio.' : enough ? 'Repeated imported windows meet the declared error ratio.' : 'Additional matched independent windows are required.', firstFailureWitness: error || null }, windows };
}
module.exports = { importMetrics, usableHistory, importStaging, stagingVerdicts, metricDefinitions: TYPES };
