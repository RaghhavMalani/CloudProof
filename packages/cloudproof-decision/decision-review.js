'use strict';

const { digest } = require('./contracts');
const { placementVerdict, rolloutVerdict, applicationVerdicts, classify } = require('./evaluator');
const { stagingVerdicts, usableHistory } = require('./evidence-imports');
const limits = require('./freshness');

const objectives = ['placement', 'rollout', 'latency', 'errors'];
const iso = ms => new Date(ms).toISOString();
const statuses = result => Object.fromEntries(objectives.map(k => [k, result.verdicts[k].status]));
function describe(result, baseline) {
    const changed = objectives.filter(k => result.verdicts[k].status !== baseline.verdicts[k].status);
    return { overall: result.overall, statuses: statuses(result), changed,
        overallChanged: result.overall !== baseline.overall,
        reasons: Object.fromEntries(changed.map(k => [k, result.verdicts[k].reason])) };
}

// Only measured windows and the sealed inventory are removable. The fixed
// candidate, policy, protocol and bounded model are assumptions, not receipts.
function reviewDecision({ decision, snapshot, workload, candidate, archive, staging, history, advanceMs }) {
    const origin = Date.parse(decision.evaluatedAt);
    const historical = decision.historical;
    const inventory = { key: 'inventory', label: 'Placement snapshot', observedAt: snapshot.observedAt, digest: snapshot.digest };
    const source = archive?.measurements || staging?.windows || [];
    const windows = decision.applicationWindows.map((used, i) => {
        const row = source.find(r => r.id === used.id && r.candidateId === decision.candidateId);
        if (!row || Date.parse(row.receivedAt) > origin || row.p99Ms !== used.p99Ms || row.errors !== used.errors)
            throw Error('Original staging receipt cannot be reproduced');
        return { row, receipt: { key: 'window-' + (i + 1), label: String(row.id), observedAt: row.receivedAt,
            digest: row.sha256 || row.sourceRefs[0].digest } };
    });
    function application(kept, at) {
        const rows = kept.map(w => w.row);
        if (archive) return applicationVerdicts({ snapshot, candidate, archive: { ...archive, measurements: rows },
            historical, cutoff: origin });
        return stagingVerdicts(rows.length ? { ...staging, windows: rows } : null, at);
    }
    // Reuse the two verified rollout simulations when their entire input is
    // unchanged. Withholding or expiring placement always rechecks its gate.
    function run(at, kept = windows, includeInventory = true) {
        let placement = decision.verdicts.placement;
        if (!includeInventory) {
            placement = { status: 'Inconclusive', reason: 'The placement snapshot was withheld.', evidenceRefs: [] };
        } else if (at - Date.parse(snapshot.observedAt) > limits.placement) {
            placement = placementVerdict({ snapshot, candidate, workload, historical: false, now: at });
        }
        const rollout = placement === decision.verdicts.placement ? decision.verdicts.rollout :
            rolloutVerdict({ snapshot, candidate, workload, placement, archive });
        return classify({ snapshot, historical, placement, rollout, application: application(kept, at),
            staging: staging && { ...staging, windows: kept.map(w => w.row) } });
    }
    const baseline = { overall: decision.overall, statuses: statuses(decision) };
    const verified = run(origin);
    if (digest(statuses(verified)) !== digest(baseline.statuses) || verified.overall !== baseline.overall)
        throw Error('Review baseline does not reproduce the decision');

    const removals = [{ receipt: inventory, ...describe(run(origin, windows, false), decision) }];
    for (const w of windows) {
        const result = run(origin, windows.filter(other => other !== w));
        removals.push({ receipt: w.receipt, ...describe(result, decision) });
    }
    // Exact minimum for the supported adapters. A violation needs a witness
    // and possibly a fresh final window. A pass needs at most three windows
    // (near boundary). Try the latest first, preserving original receipt order.
    function minimumFor(key) {
        const status = baseline.statuses[key];
        if (!['Pass','Fail'].includes(status)) return null;
        if (key === 'placement' || key === 'rollout') return ['inventory'];
        function find(end, count, selected) {
            if (!count) return application(selected, origin)[key].status === status ?
                selected.map(w => w.receipt.key) : null;
            for (let i = end - 1; i >= count - 1; --i) {
                const found = find(i, count - 1, [windows[i], ...selected]);
                if (found) return found;
            }
            return null;
        }
        for (let count = 1; count <= Math.min(3, windows.length); ++count) {
            const result = find(windows.length, count, []);
            if (result) return result;
        }
        throw Error('No verified minimum for this application gate');
    }
    const minimum = Object.fromEntries(objectives.map(k => [k, minimumFor(k)]));
    const rules = [];
    function rule(id, stamp, affects, label, alreadyStale = false) {
        const observed = Date.parse(stamp);
        if (!Number.isFinite(observed)) throw Error('Missing evidence timestamp');
        const firstStale = observed + limits[id] + 1;
        const remainingMs = firstStale - origin;
        const expiredAtStart = alreadyStale || remainingMs <= 0;
        rules.push({ id, label, observedAt: iso(observed), limitMs: limits[id], affects,
            lastValidAt: iso(firstStale - 1), firstStaleAt: iso(firstStale), remainingMs, expiredAtStart,
            expiredAtReview: expiredAtStart || remainingMs <= advanceMs,
            atBoundary: expiredAtStart ? null : describe(run(firstStale), run(firstStale - 1)) });
    }
    rule('placement', snapshot.observedAt, ['placement','rollout'], 'Placement snapshot', !historical && snapshot.stale === true);
    if (!archive && windows.length) rule('staging', windows.at(-1).row.receivedAt, ['latency','errors'], 'Final matched staging receipt');
    if (!archive && history && usableHistory(history, origin).usable)
        rule('history', history.coverage.to, ['candidate generation'], 'CPU history coverage end');
    rules.sort((a,b) => a.remainingMs - b.remainingMs);
    const next = rules.find(r => !r.expiredAtStart);
    const firstChange = rules.find(r => r.atBoundary?.changed.length || r.atBoundary?.overallChanged);
    const report = {
        kind: 'cloudproof.decision-review', schemaVersion: 1, decisionId: decision.id, decisionDigest: decision.contentDigest,
        snapshotDigest: snapshot.digest, workloadId: candidate.workloadId, candidateId: candidate.id,
        manifestDigest: decision.manifestDigest, candidateDigest: candidate.contentDigest, environmentId: decision.environmentId,
        sourceRevision: decision.identity.sourceRevision, historyDigest: history?.contentDigest || null,
        mode: decision.mode, checkpoint: decision.checkpoint, policy: decision.policy, sourceDigest: decision.identity.sourceDigest,
        baseline, fragility: { removals, minimum,
            method: 'One receipt removed at a time at the original checkpoint. Minimum sets reproduce each Pass or Fail independently. Alternative sets may exist.' },
        expiry: { origin: iso(origin), advanceMs, reviewAt: iso(origin + advanceMs), rules,
            nextRule: next?.id || null, firstChange: firstChange?.id || null,
            projected: describe(run(origin + advanceMs), decision),
            placementScope: historical ? 'Hypothetical five-minute placement rule from the recorded evaluation. Historical verdicts remain fixed.' :
                'Current-time freshness rules from the original evaluation, without new reads.',
            stagingScope: archive ? 'Recorded staging is historical only. It has no live freshness guarantee.' :
                windows.length ? 'The last window in the matched series sets the staging age.' : 'No admissible staging receipt to expire.' },
        note: 'Hypothetical review only. No later receipts, refreshed credentials, probes, approvals or infrastructure changes.',
        advisoryOnly: true, productionApproval: false, automaticSync: false
    };
    return { ...report, reportDigest: digest(report) };
}
module.exports = { reviewDecision };
