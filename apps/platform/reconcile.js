'use strict';

// Compare the supported projection in two CloudProof inventory advisories.
// This module has no network, cluster, persistence or decision-store access.
(function expose() {
    const types = ['deployments', 'allPods', 'replicaSets', 'resourceQuotas', 'events', 'nodes'];
    const sha = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
    const text = x => typeof x === 'string' && x.length <= 512 && x.trim().length > 0;
    const object = x => x && typeof x === 'object' && !Array.isArray(x);
    function check(ok, message) { if (!ok) throw Error(message); }
    function stable(x, depth = 0) {
        check(depth <= 50, 'Observation nesting exceeds the supported limit.');
        if (Array.isArray(x)) return x.map(v => stable(v, depth + 1));
        if (!object(x)) {
            check(x === null || ['string','boolean'].includes(typeof x) || Number.isFinite(x), 'Expected JSON evidence.');
            return x;
        }
        return Object.fromEntries(Object.keys(x).sort().map(k => {
            check(!['__proto__','prototype','constructor'].includes(k), 'Unsafe evidence key.');
            return [k, stable(x[k], depth + 1)];
        }));
    }
    async function hash(x) {
        const bytes = new TextEncoder().encode(JSON.stringify(stable(x)));
        const buffer = await globalThis.crypto.subtle.digest('SHA-256', bytes);
        return Array.from(new Uint8Array(buffer), b => b.toString(16).padStart(2,'0')).join('');
    }
    const stamp = s => text(s) && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(s)
        && Number.isFinite(Date.parse(s));
    function interval(receipt, observedAt) {
        if (!receipt) return null;
        const from = receipt.startedAt ?? receipt.requested;
        const to = receipt.receivedAt ?? receipt.received;
        check(stamp(from) && stamp(to) && Date.parse(from) <= Date.parse(to) &&
            Date.parse(to) <= Date.parse(observedAt), 'Invalid or reversed collection interval.');
        return { from, to };
    }

    function relationOf(a,b) {
        if (!a || !b) return 'missing interval';
        if (Date.parse(a.to) < Date.parse(b.from)) return 'A before B';
        if (Date.parse(b.to) < Date.parse(a.from)) return 'B before A';
        return 'overlap';
    }

    async function read(input) {
        check(input?.kind === 'cloudproof.infrastructure-advisory' && input.schemaVersion === 1 &&
            input.productionApproval === false && input.automaticSync === false, 'Select a CloudProof inventory advisory JSON export.');
        const { readerDigest, ...body } = input;
        check(sha(readerDigest) && await hash(body) === readerDigest, 'Missing or invalid advisory digest. Export the observations again.');
        const raw = body.supportingObservations, mode = body.source?.mode;
        const connected = mode === 'connected';
        check(['import','connected','fixture'].includes(mode) && sha(body.snapshotDigest) && text(body.environmentId) &&
            raw?.schemaVersion === 1 && object(raw.objects) && object(raw.receipts) &&
            stamp(raw.observedAt) && raw.observedAt === body.observedAt, 'Incomplete inventory source or observation time.');
        check(connected ? raw.kind === 'cloudproof.kubernetes-inventory' && raw.identity?.environmentId === body.environmentId :
            raw.kind === 'cloudproof.imported-observation-projection' && raw.sourceMode === mode, 'Source mode or environment differs from the observation.');
        const source = connected ? await hash(raw) : raw.inputDigest;
        const kind = connected ? 'namespace-scoped-kubernetes-collection' : 'inventory-import';
        check(sha(source) && Array.isArray(body.source.sourceRefs) && body.source.sourceRefs.some(ref =>
            ref.kind === kind && ref.digest === source), 'Observation source binding differs.');
        const namespaces = raw.scope?.namespaces;
        check(Array.isArray(namespaces) && namespaces.length && namespaces.every(text) &&
            new Set(namespaces).size === namespaces.length, 'Missing or ambiguous namespace scope.');
        const seen = new Set(), lists = {}, times = {};
        for (const type of types) {
            const list = raw.objects[type];
            if (list === undefined || (type === 'nodes' && raw.scope.nodeAccess && raw.scope.nodeAccess !== 'observed')) continue;
            check(Array.isArray(list?.items), 'Invalid resource list.');
            times[type] = interval(raw.receipts[type], raw.observedAt);
            lists[type] = new Map();
            for (const row of list.items) {
                const m = row?.metadata;
                check(text(m?.uid) && text(m.name) && !seen.has(m.uid), 'Missing or duplicate object identity.');
                check(type === 'nodes' ? !m.namespace : namespaces.includes(m.namespace), 'Object outside declared scope.');
                check(seen.size < 10000, 'Advisory exceeds the 10,000 object limit.');
                seen.add(m.uid);
                lists[type].set(m.uid, stable(row));
            }
        }
        // A combined receipt can span two passes across several namespaces.
        // When present, the last List interval actually produced the retained rows.
        const lastReads = new Map();
        const observations = raw.consistency?.observations;
        if (observations !== undefined) {
            check(Array.isArray(observations), 'Invalid per-list intervals.');
            for (const entry of observations) {
                const key = JSON.stringify([entry.resource,entry.namespace ?? null]);
                check(!lastReads.has(key) && entry.last, 'Duplicate or missing final read.');
                const last = interval(entry.last, raw.observedAt);
                const bounds = times[entry.resource];
                if (bounds) check(Date.parse(last.from) >= Date.parse(bounds.from) && Date.parse(last.to) <= Date.parse(bounds.to),
                    'Final read is outside its receipt.');
                lastReads.set(key,last);
            }
        }
        const effective = (type, row) => !row || !times[type] ? null : observations === undefined ? times[type] :
            lastReads.get(JSON.stringify([type,row.metadata.namespace ?? null])) || null;
        return { readerDigest, source, mode, effective, snapshot: body.snapshotDigest, environment: body.environmentId,
            fingerprint: connected ? raw.identity.clusterFingerprint : null,
            context: connected ? raw.identity.contextDigest : null,
            stableReads: raw.consistency?.stableBetweenReads, observedAt: raw.observedAt, lists, times, namespaces };
    }

    // Public field names only. Values and user-defined keys (e.g. labels)
    // stay local. Compare all other projected content under a fixed label.
    const known = {
        metadata: ['name','namespace','labels','generation','ownerReferences','deletionTimestamp'],
        spec: ['replicas','template','selector','strategy','containers','initContainers','nodeName','taints','hard','scopes','unschedulable'],
        status: ['conditions','readyReplicas','availableReplicas','updatedReplicas','observedGeneration','containerStatuses','allocatable','phase','hard','used']
    };
    function differences(a,b) {
        const fields = [];
        const different = (x,y) => JSON.stringify(x) !== JSON.stringify(y);
        for (const [group, keys] of Object.entries(known)) {
            for (const k of keys) if (different(a[group]?.[k], b[group]?.[k])) fields.push(group+'.'+k);
        }
        for (const k of ['reason','observedStrategy','involvedObject','lastTimestamp'])
            if (different(a[k], b[k])) fields.push(k);
        if (!fields.length && different(a,b)) fields.push('other projected fields');
        return fields;
    }

    async function reconcile(first, second, independent = false) {
        const [a,b] = await Promise.all([read(first),read(second)]);
        check(a.mode === b.mode, 'Use two observations from the same source mode.');
        check(a.source !== b.source && a.snapshot !== b.snapshot, 'The same observation cannot serve as both readers.');
        const sharedCluster = sha(a.fingerprint) && a.fingerprint === b.fingerprint;
        check(a.environment === b.environment || sharedCluster, 'Readers do not share a declared environment or Node fingerprint.');
        const gaps = [], coverage = [], rows = [];
        if (a.fingerprint && b.fingerprint && !sharedCluster) gaps.push('Node UID fingerprints differ.');
        if (a.mode === 'connected' && (!sha(a.context) || !sha(b.context) || a.context === b.context))
            gaps.push('Distinct reader contexts are not established.');
        if (a.stableReads === false || b.stableReads === false) gaps.push('A reader reported unstable or incomplete observations.');
        if (independent !== true) gaps.push('Separate collection has not been attested.');
        const overlap = new Set(a.namespaces.filter(n => b.namespaces.includes(n)));
        if (overlap.size !== a.namespaces.length || overlap.size !== b.namespaces.length)
            gaps.push('Only shared namespaces are compared.');
        if (!overlap.size) gaps.push('No overlapping namespace.');
        for (const type of types) {
            const left = a.lists[type], right = b.lists[type];
            const fromA = a.times[type] || null, fromB = b.times[type] || null;
            const available = Boolean(left && right);
            const relation = !available ? 'not shared' : relationOf(fromA,fromB);
            coverage.push({ type, a: fromA, b: fromB, relation, visibleA: Boolean(left), visibleB: Boolean(right) });
            if (!available) {
                if (left || right || ['deployments','allPods'].includes(type)) gaps.push(type+' visibility is incomplete.');
                continue;
            }
            if (relation !== 'overlap') gaps.push(type+' · '+relation);
            for (const uid of [...new Set([...left.keys(), ...right.keys()])].sort()) {
                const l = left.get(uid), r = right.get(uid);
                if (type !== 'nodes' && ![l,r].some(row => row && overlap.has(row.metadata.namespace))) continue;
                const va = l?.metadata.resourceVersion, vb = r?.metadata.resourceVersion;
                const intervalA = a.effective(type,l), intervalB = b.effective(type,r);
                const timing = relationOf(intervalA,intervalB);
                let state, reason, fields = [];
                if (!l || !r) {
                    state = 'unresolved'; reason = l ? 'Only A observed this UID' : 'Only B observed this UID';
                } else if (!text(va) || !text(vb)) {
                    state = 'unresolved'; reason = 'Missing object version';
                } else if (va !== vb) {
                    state = 'unresolved'; reason = 'Different object versions';
                } else if ((fields = differences(l,r)).length) {
                    state = 'conflict'; reason = 'Same version, different fields';
                } else if (timing !== 'overlap') {
                    state = 'unresolved'; reason = 'No shared read interval';
                } else {
                    state = 'consistent'; reason = 'Same version and projection';
                }
                rows.push({ type, uid, versionA: text(va) ? va : null, versionB: text(vb) ? vb : null,
                    state, reason, fields, intervalA, intervalB, timing });
            }
        }
        if (!rows.length) gaps.push('No shared object evidence.');
        const counts = { conflict:0, unresolved:0, consistent:0 };
        for (const row of rows) counts[row.state]++;
        const status = counts.conflict ? 'Blocked' : counts.unresolved || gaps.length ? 'Unresolved' : 'Consistent';
        const reader = s => ({ digest:s.readerDigest, sourceDigest:s.source, snapshotDigest:s.snapshot, observedAt:s.observedAt });
        const report = { kind:'cloudproof.two-reader-reconciliation', schemaVersion:1, status, counts, gaps, coverage,
            a:reader(a), b:reader(b), sharedNamespaces:overlap.size, mode:a.mode, independenceAttested:independent === true,
            independenceVerified:false, qualification:false, productionApproval:false, automaticSync:false,
            statement:'Projection agreement cannot certify independence, atomicity or live conformance. One-sided visibility does not prove creation or deletion.' };
        // The UI can inspect exact identities locally. The portable report
        // uses domain-separated references rather than raw infrastructure IDs.
        report.rows = [];
        for (let i=0; i<rows.length; i+=100) {
            report.rows.push(...await Promise.all(rows.slice(i,i+100).map(async row => {
                const { uid, versionA, versionB, ...rest } = row;
                const ref = v => v ? hash(['version',v]) : null;
                return { ...rest, uidRef:await hash(['uid',uid]), versionARef:await ref(versionA), versionBRef:await ref(versionB) };
            })));
        }
        return { rows, report:{ ...report, reportDigest:await hash(report) } };
    }
    const api = Object.freeze({ reconcile, hash, read });
    if (typeof module !== 'undefined' && module.exports) module.exports = api;
    else window.cloudProofReconcile = api;
})();
