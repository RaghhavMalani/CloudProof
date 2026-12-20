'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { hashBytes, safeRelativePath } = require('./provenance');

function requireMatch(ok, label) {
    if (!ok) throw Error('Invalid retained replay: ' + label);
}

// The pinned manifest is checked by loadCheckoutArchive. Read only its two
// staging receipts and expose numeric observations, never raw headers or URLs.
function projectWindow(m, raw) {
    const { requests, spans } = raw;
    requireMatch(m.sourceVerified && m.windowId === raw.phase && m.candidateId === raw.phase &&
        requests.length === m.requestCount && requests.length === m.load.scheduledRequests &&
        requests.length > 0 && m.errors === 0 && raw.errors === 0, 'measurement binding');
    const byTrace = new Map();
    for (const span of [...spans.frontend, ...spans.api]) {
        const group = byTrace.get(span.traceId) || [];
        group.push(span);
        byTrace.set(span.traceId, group);
    }
    const seen = new Set();
    const rows = requests.map((r, i) => {
        requireMatch(r.ok === true && r.index === i && /^[a-f0-9]{32}$/.test(r.traceId) && !seen.has(r.traceId) &&
            [r.latencyMs, r.startLagMs, r.httpDurationMs].every(n => Number.isFinite(n) && n >= 0) &&
            Math.abs(r.latencyMs - r.startLagMs - r.httpDurationMs) < 0.00001, 'request identity or duration');
        seen.add(r.traceId);
        const group = byTrace.get(r.traceId) || [];
        requireMatch(group.length === 3 && new Set(group.map(s => s.spanId)).size === 3, 'trace cardinality');
        let parent = r.loadSpanId;
        const chain = [['frontend', 'server'], ['frontend', 'client'], ['api', 'server']].map(([service, kind]) => {
            const s = group.find(s => s.parentSpanId === parent && s.service === service && s.spanKind === kind);
            requireMatch(s && s.phase === m.windowId && /^[a-f0-9]{16}$/.test(s.spanId) &&
                /^\d+$/.test(s.durationNs), 'trace parent or timing');
            parent = s.spanId;
            return { spanId: s.spanId, durationMs: Number(s.durationNs) / 1e6 };
        });
        const offsetMs = Number(BigInt(r.scheduledUnixNs) - BigInt(requests[0].scheduledUnixNs)) / 1e6;
        requireMatch(offsetMs === i * 1000 / m.load.rateRps, 'schedule');
        return { index: i, offsetMs, latencyMs: r.latencyMs, startLagMs: r.startLagMs,
            httpDurationMs: r.httpDurationMs, traceId: r.traceId, chain };
    });
    requireMatch(seen.size === byTrace.size, 'orphan span');
    const sorted = [...rows].sort((a,b) => a.latencyMs - b.latencyMs);
    const rank = p => sorted[Math.ceil(p * rows.length) - 1];
    requireMatch(rank(.99).latencyMs === m.p99Ms && raw.p99Ms === m.p99Ms, 'nearest-rank p99');
    return { candidateId: m.candidateId, sha256: m.sha256, cpuLimitM: m.cpuLimitM,
        requestCpuM: m.requestCpuM, p50Ms: rank(.5).latencyMs, p95Ms: rank(.95).latencyMs,
        p99Ms: m.p99Ms, p99Index: rank(.99).index, worstIndex: rank(1).index,
        throttledFraction: m.throttledPeriodFraction, rows };
}

function buildReplay(root, archive) {
    const windows = archive.measurements.map(m => {
        safeRelativePath(m.path);
        const bytes = fs.readFileSync(path.join(root, m.path));
        requireMatch(hashBytes(bytes) === m.sha256 && m.workloadId === archive.workloadId &&
            m.environmentId === archive.environmentId, 'source digest or scope');
        return projectWindow(m, JSON.parse(bytes));
    });
    requireMatch(windows.length === 2 && windows[0].rows.length === windows[1].rows.length &&
        windows[0].candidateId !== windows[1].candidateId, 'window pair');
    return { schema: 'cloudproof.request-replay.v1', snapshotDigest: archive.snapshot.digest,
        workloadId: archive.workloadId, windows, historicalOnly: true, productionApproval: false, automaticSync: false };
}

module.exports = { buildReplay, projectWindow };
