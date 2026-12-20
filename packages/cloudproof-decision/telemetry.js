'use strict';

const { digest } = require('./contracts');
const fail = message => { throw Object.assign(new Error(message), { code: 'invalid-telemetry' }); };
const finite = x => typeof x === 'number' && Number.isFinite(x);
const quantile = (values, p) => values.length ? [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * p) - 1)] : null;
const METRICS = {
    'cpu-usage-cores': { unit: 'mCPU', factor: 1000, maximum: Infinity },
    'cpu-usage-millicores': { unit: 'mCPU', factor: 1, maximum: Infinity },
    'cpu-throttled-period-ratio': { unit: 'ratio', factor: 1, maximum: 1 },
    'memory-working-set-bytes': { unit: 'bytes', factor: 1, maximum: Infinity },
    'memory-usage-bytes': { unit: 'bytes', factor: 1, maximum: Infinity },
    'container-restarts-total': { unit: 'count', factor: 1, maximum: Infinity },
    'workload-latency-p99-ms': { unit: 'ms', factor: 1, maximum: Infinity },
    'workload-error-ratio': { unit: 'ratio', factor: 1, maximum: 1 },
    'workload-request-rate': { unit: 'requests/s', factor: 1, maximum: Infinity },
};
function requireIdentity(options) {
    if (typeof options.environmentId !== 'string' || !options.environmentId || typeof options.workloadId !== 'string' || !options.workloadId) fail('Explicit environmentId and workloadId mappings are required');
}
function importPrometheus(input, options = {}) {
    requireIdentity(options);
    if (options.mode && !['import', 'fixture', 'archive'].includes(options.mode)) fail('Imported telemetry cannot claim a live connected source');
    const metric = options.metric || 'cpu-usage-cores';
    const spec = METRICS[metric];
    if (!spec) fail('Unsupported historical metric; import a declared CPU rate, throttle-period ratio or memory series');
    if (input?.status !== 'success' || input.data?.resultType !== 'matrix' || !Array.isArray(input.data.result)) fail('A Prometheus range-query matrix is required; a current instant sample is not history');
    if (!input.data.result.length || input.data.result.length > 1000) fail('Empty or excessive telemetry series');
    const now = options.now ?? Date.now(), grouped = new Map();
    let totalSamples = 0;
    const environmentLabels = options.environmentLabels || {};
    const requiredLabels = options.requiredLabels || {};
    for (const series of input.data.result) {
        if (!series.metric || !Array.isArray(series.values) || !series.values.length || series.values.length > 100000) fail('Invalid Prometheus series');
        for (const [key, value] of Object.entries({ ...requiredLabels, ...environmentLabels })) {
            if (series.metric[key] !== value) fail('Telemetry identity labels do not match the selected environment/workload');
        }
        let previous = -Infinity;
        for (const sample of series.values) {
            if (++totalSamples > 100000) fail('Telemetry exceeds the total sample limit');
            if (!Array.isArray(sample) || sample.length !== 2) fail('Invalid Prometheus sample');
            if (!['string','number'].includes(typeof sample[1]) || String(sample[1]).trim() === '') fail('Telemetry sample values must be numeric.');
            const seconds = Number(sample[0]), value = Number(sample[1]);
            if (!finite(seconds) || !finite(value) || value < 0 || value > spec.maximum || seconds <= previous || seconds * 1000 > now + 30000) fail('Telemetry samples are invalid, future-dated or not strictly ordered');
            previous = seconds;
            if (!grouped.has(seconds)) grouped.set(seconds, []);
            grouped.get(seconds).push(value * spec.factor);
        }
    }
    const aggregation = options.aggregation || 'sum';
    if (!['sum', 'mean', 'maximum'].includes(aggregation)) fail('Unsupported metric aggregation');
    if (metric === 'cpu-throttled-period-ratio' && aggregation === 'sum' && input.data.result.length > 1) fail('Throttle ratios cannot be summed; declare a mean or maximum aggregation');
    const samples = [...grouped.entries()].sort((a, b) => a[0] - b[0]).map(([seconds, values]) => ({
        observedAt: new Date(seconds * 1000).toISOString(), value: aggregation === 'sum' ? values.reduce((a, b) => a + b, 0)
            : aggregation === 'mean' ? values.reduce((a, b) => a + b, 0) / values.length : Math.max(...values), seriesCount: values.length,
    }));
    const values = samples.map(x => x.value), from = Date.parse(samples[0].observedAt), to = Date.parse(samples.at(-1).observedAt);
    const completeSeries = samples.every(s => s.seriesCount === input.data.result.length);
    const historical = samples.length >= 2 && to > from && completeSeries;
    const limitations = [
        'Query semantics, exporter coverage and workload label selection are supplied by the operator; this adapter does not infer raw counter rates.',
        'Sample summaries describe this observed interval and do not establish future demand or SLO safety.',
        ...(!historical ? ['Insufficient repeated, aligned range samples for a historical demand profile.'] : []),
        ...(!Object.keys(requiredLabels).length ? ['No workload label filter was attested; explicit workload mapping must be reviewed.'] : []),
    ];
    const result = { kind: 'cloudproof.historical-telemetry', schemaVersion: 1, environmentId: options.environmentId,
        workloadId: options.workloadId, metric, unit: spec.unit, aggregation, samples, historical,
        coverage: { from: samples[0].observedAt, to: samples.at(-1).observedAt, durationSeconds: (to - from) / 1000,
            sampleCount: samples.length, sourceSeriesCount: input.data.result.length, completeSeries },
        distribution: { minimum: Math.min(...values), p50: quantile(values, .5), p95: quantile(values, .95), p99: quantile(values, .99),
            maximum: Math.max(...values), sampleMean: values.reduce((a, b) => a + b, 0) / values.length },
        collectedAt: new Date(now).toISOString(),
        counterResets: metric === 'container-restarts-total' ? input.data.result.reduce((sum, row) => sum + row.values.filter((v, i) => i > 0 && Number(v[1]) < Number(row.values[i-1][1])).length, 0) : null,
        identityMapping: { method: 'explicit-import-map', verifiedAgainstLabels: Object.keys(requiredLabels).length > 0,
            environmentScope: 'declared-source-environment' },
        provenance: { mode: options.mode || 'import', sourceRefs: [{ kind: 'prometheus-range-import', digest: digest(input),
            ...(options.sourceId ? { id: options.sourceId } : {}) }], limitations },
    };
    result.contentDigest = digest(result);
    return result;
}

function attributes(values = []) {
    const result = {};
    for (const item of values) {
        if (typeof item.key !== 'string') continue;
        const value = item.value?.stringValue ?? item.value?.intValue ?? item.value?.doubleValue ?? item.value?.boolValue;
        if (value !== undefined) result[item.key] = value;
    }
    return result;
}
function importOpenTelemetry(input, options = {}) {
    if (typeof options.environmentId !== 'string' || !options.environmentId) fail('An explicit environment identity is required');
    if (options.mode && !['import', 'fixture', 'archive'].includes(options.mode)) fail('Imported traces cannot claim a live connected source');
    const groups = input?.resourceSpans;
    if (!Array.isArray(groups) || !groups.length || groups.length > 1000) fail('Expected OTLP JSON resourceSpans');
    const mappings = Array.isArray(options.serviceMappings) ? options.serviceMappings
        : Object.entries(options.serviceMappings || {}).map(([serviceName, value]) => typeof value === 'string' ? { serviceName, workloadId: value } : { serviceName, ...value });
    const byService = new Map();
    for (const item of mappings) {
        if (!item.serviceName || !item.workloadId || byService.has(item.serviceName) || (item.environmentId && item.environmentId !== options.environmentId)) fail('Conflicting or cross-environment service identity mapping');
        byService.set(item.serviceName, item);
    }
    const spans = [], ids = new Set(), unresolved = new Set();
    const nowNs = BigInt(Math.floor((options.now ?? Date.now()) + 30000)) * 1000000n;
    for (const group of groups) {
        const resource = attributes(group.resource?.attributes), serviceName = resource['service.name'];
        if (typeof serviceName !== 'string' || !serviceName) fail('Trace resource service.name is required');
        const mapping = byService.get(serviceName);
        if (mapping?.namespace && resource['k8s.namespace.name'] !== mapping.namespace) fail('Trace namespace does not match its service identity mapping');
        if (mapping?.deploymentName && resource['k8s.deployment.name'] !== mapping.deploymentName) fail('Trace deployment does not match its service identity mapping');
        if (!mapping) unresolved.add(serviceName);
        for (const scope of group.scopeSpans || group.instrumentationLibrarySpans || []) {
            for (const span of scope.spans || []) {
                if (spans.length >= 100000) fail('Trace import exceeds the span limit');
                if (!/^[a-f0-9]{32}$/i.test(span.traceId || '') || !/^[a-f0-9]{16}$/i.test(span.spanId || '')) fail('Invalid trace/span identifier');
                const key = `${span.traceId}:${span.spanId}`;
                if (ids.has(key)) fail('Duplicate trace/span identity');
                ids.add(key);
                let start, end;
                try { start = BigInt(span.startTimeUnixNano); end = BigInt(span.endTimeUnixNano); } catch { fail('Invalid span timestamps'); }
                if (start < 0n || end < start || end > nowNs) fail('Conflicting or future span timestamps');
                const attrs = attributes(span.attributes);
                const route = attrs['http.route'];
                spans.push({ traceId: span.traceId, spanId: span.spanId, parentSpanId: span.parentSpanId || null,
                    serviceName, workloadId: mapping?.workloadId || null, environmentId: options.environmentId,
                    name: typeof span.name === 'string' ? span.name.slice(0, 200) : 'unnamed span',
                    kind: span.kind ?? null, startTimeUnixNano: String(start), endTimeUnixNano: String(end),
                    durationMs: Number(end - start) / 1e6, error: Number(span.status?.code) === 2,
                    ...(typeof route === 'string' ? { route: route.split('?')[0].slice(0, 200) } : {}),
                    mappingState: mapping ? 'explicit-service-workload-map' : 'unresolved' });
            }
        }
    }
    if (!spans.length) fail('Trace import contains no spans');
    const lookup = new Map(spans.map(s => [`${s.traceId}:${s.spanId}`, s])), edges = new Map();
    for (const span of spans) {
        const parent = lookup.get(`${span.traceId}:${span.parentSpanId}`);
        if (!parent || parent.serviceName === span.serviceName) continue;
        const key = `${parent.serviceName}->${span.serviceName}`;
        const edge = edges.get(key) || { from: parent.serviceName, to: span.serviceName, relationship: 'service-calls-service',
            observation: 'observed', source: 'joined-parent-child-trace-spans', traceIds: [], mappingComplete: Boolean(parent.workloadId && span.workloadId) };
        if (!edge.traceIds.includes(span.traceId)) edge.traceIds.push(span.traceId);
        edges.set(key, edge);
    }
    const contributions = [...new Set(spans.map(s => s.serviceName))].map(serviceName => {
        const selected = spans.filter(s => s.serviceName === serviceName), durations = selected.map(s => s.durationMs);
        return { serviceName, workloadId: byService.get(serviceName)?.workloadId || null, spanCount: selected.length,
            inclusiveDurationP50Ms: quantile(durations, .5), inclusiveDurationP95Ms: quantile(durations, .95),
            inclusiveDurationMaximumMs: Math.max(...durations), errorSpans: selected.filter(s => s.error).length,
            interpretation: 'Inclusive span timing may overlap. It is neither additive request-path cost nor proof of causation.' };
    });
    const result = { kind: 'cloudproof.trace-observations', schemaVersion: 1, environmentId: options.environmentId,
        spans, serviceContributions: contributions, callEdges: [...edges.values()], unresolvedServices: [...unresolved],
        provenance: { mode: options.mode || 'import', sourceRefs: [{ kind: 'otlp-json-import', digest: digest(input) }],
            limitations: ['Span correlation and duration identify hypotheses, not causal root causes or incident probabilities.',
                ...(unresolved.size ? ['Some services have no explicit workload mapping; affected infrastructure cannot be inferred for them.'] : [])] } };
    result.contentDigest = digest(result);
    return result;
}

module.exports = { importPrometheus, importOpenTelemetry, quantile, supportedMetrics: Object.keys(METRICS) };
