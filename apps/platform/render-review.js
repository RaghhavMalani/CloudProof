'use strict';

// The application obtains the advisory from its existing revalidation route.
// The two user files are never sent there, stored in the workspace or executed.
(function expose() {
    const node = typeof module !== 'undefined' && module.exports;
    const { projectManifest } = node ? require('../../packages/cloudproof-decision/manifest-projection') : window.cloudProofProjection;
    const { hash } = node ? require('./reconcile') : window.cloudProofReconcile;
    const check = (ok, message) => { if (!ok) throw Error(message); };
    const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
    const named = v => typeof v === 'string' && v.trim().length > 0;
    const pointer = key => key.replaceAll('~','~0').replaceAll('/','~1');

    // JSON.parse keeps only the last duplicate key. Check original tokens
    // before allowing the parsed object into a comparison, including escaped keys.
    function parseJson(source, inventory = false) {
        const maximum = inventory ? 12582912 : 2097152;
        check(typeof source === 'string' && source.length && source.length <= maximum, inventory ? 'Select an inventory advisory up to 12 MiB.' : 'Use one Deployment JSON file up to 2 MiB per side.');
        let parsed;
        try { parsed = JSON.parse(source); } catch { throw Error(inventory ? 'Invalid inventory advisory JSON.' : 'Invalid JSON. Use a single rendered apps/v1 Deployment on each side.'); }
        const stack = [];
        let count = 0, pathCost = 0;
        for (const match of source.matchAll(/"(?:[^"\\]|\\.)*"|[{}\[\]]|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g)) {
            const token = match[0];
            check(++count <= (inventory ? 1000000 : 150000) && stack.length <= 50, 'Manifest exceeds review limits.');
            if (token === '{' || token === '[') stack.push(new Set());
            else if (token === '}' || token === ']') stack.pop();
            else if (token.startsWith('"')) {
                let i = match.index + token.length;
                while (/\s/.test(source[i])) i++;
                if (source[i] !== ':') continue;
                const key = JSON.parse(token);
                // Bound the total possible size of expanded JSON pointer paths.
                const depthCost = stack.reduce((n, level)=>n+(level.keyLength || 1),0);
                pathCost += depthCost;
                stack.at(-1).keyLength = key.length+1;
                check(depthCost + key.length <= 4096 && pathCost <= maximum*8, 'JSON paths exceed review limits.');
                check(!['__proto__','prototype','constructor'].includes(key) && !stack.at(-1).has(key),
                    'Duplicate or unsafe JSON key. Resolve it before reviewing.');
                stack.at(-1).add(key);
            } else check(inventory ? Number.isFinite(Number(token)) : Number.isSafeInteger(Number(token)) && !/[.eE]/.test(token),
                'Use integer JSON numbers or quoted Kubernetes quantities.');
        }
        return parsed;
    }

    function parse(source) {
        const parsed = parseJson(source);
        const pod = parsed?.spec?.template?.spec;
        check(parsed?.apiVersion === 'apps/v1' && parsed.kind === 'Deployment' &&
            named(parsed.metadata?.name) && named(parsed.metadata?.namespace) &&
            Array.isArray(pod?.containers) && pod.containers.length, 'Expected one named, explicitly namespaced apps/v1 Deployment.');
        const names = new Set();
        for (const list of [pod.containers,pod.initContainers ?? []]) {
            check(Array.isArray(list), 'Invalid container list.');
            for (const c of list) {
                check(named(c?.name) && !names.has(c.name),'Missing or duplicate container name.');
                names.add(c.name);
            }
        }
        return parsed;
    }

    function differences(a,b) {
        const paths = [];
        function walk(left,right,path) {
            if (left === right) return;
            if ((record(left) && record(right)) || (Array.isArray(left) && Array.isArray(right))) {
                const keys = new Set([...Object.keys(left),...Object.keys(right)]);
                for (const k of [...keys].sort()) walk(Object.hasOwn(left,k) ? left[k] : undefined,
                    Object.hasOwn(right,k) ? right[k] : undefined, path+'/'+pointer(k));
            } else paths.push(path);
        }
        walk(a,b,'');
        return paths;
    }

    function category(path) {
        if (['/metadata/namespace','/metadata/name'].includes(path)) return 'Workload identity';
        if (path.endsWith('/image')) return 'Container image';
        if (path.includes('/resources/')) return 'Resources';
        if (path.startsWith('/spec/strategy') || path === '/spec/replicas') return 'Rollout and replicas';
        if (/\/(labels|selector|annotations)(\/|$)/.test(path)) return 'Labels and metadata';
        return 'Other configuration';
    }

    async function compare(bundle, beforeText, afterText, options={}) {
        const { revision='', environment='', example=false } = options;
        check(typeof revision === 'string' && (!revision || /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(revision)),
            'Use a full 40 or 64 character Git commit ID or leave it empty.');
        check(typeof environment === 'string' && environment.length <= 512, 'Invalid destination.');
        const d = bundle?.decision;
        const c = d?.candidate;
        check(bundle?.kind === 'cloudproof.advisory-export' && bundle.schemaVersion === 1 &&
            d?.productionApproval === false && d.automaticSync === false && bundle.productionApproval === false &&
            bundle.automaticSync === false && bundle.syncRequest === null && c?.baseSnapshotDigest === d.snapshotDigest &&
            c?.id === d.candidateId && c?.environmentId === d.environmentId && d.identity.candidateDigest === c.contentDigest &&
            bundle.destination?.namespace === c.manifest.metadata.namespace && bundle.destination.workload === c.manifest.metadata.name &&
            bundle.destination.environmentId === d.environmentId, 'The decision and destination do not agree.');
        const {contentDigest,...decision} = d;
        const {contentDigest:candidateDigest,...candidate} = c;
        const partial = c.applicability.resourceProjectionOnly;
        const targetDigest = await hash(c.manifest);
        check(await hash(decision) === contentDigest && await hash(candidate) === candidateDigest &&
            await hash(c.baselineManifest) === c.baseManifestDigest && c.manifestDigest === targetDigest &&
            targetDigest === d.manifestDigest && bundle.candidateManifestDigest === targetDigest &&
            (partial === true ? bundle.candidateManifest === null :
                partial === false && c.applicability.manifestComplete === true && await hash(bundle.candidateManifest) === targetDigest) &&
            await hash(bundle.exactChanges) === await hash(c.changes), 'Advisory integrity check failed. Re-evaluate the candidate.');
        const before = parse(beforeText), after = parse(afterText);
        const approved = new Set(c.changes.map(edit=>edit.path));
        const expected = differences(c.baselineManifest,c.manifest);
        check(expected.length && expected.length === approved.size && expected.every(p=>approved.has(p)),
            'The candidate edit list does not cover the evaluated change.');
        let start=before, end=after;
        if (partial) {
            try { start=projectManifest(before); end=projectManifest(after); }
            catch { throw Error('Cannot reproduce the inventory projection from these files.'); }
        }
        const baseline = differences(c.baselineManifest,start);
        const proposed = differences(c.manifest,end);
        const changed = new Set(differences(before,after));
        const extra = [...changed].filter(path=>!approved.has(path));
        const intersects = (path,paths) => paths.some(p=>p===path || p.startsWith(path+'/') || path.startsWith(p+'/'));
        const edits = expected.map(path=>({ path, matched:changed.has(path) && !intersects(path,baseline) && !intersects(path,proposed) }));
        const destination = !environment ? 'Unspecified' : environment === d.environmentId ? 'Declared match' : 'Mismatch';
        const drift = baseline.length || proposed.length || extra.length || edits.some(e=>!e.matched) || destination==='Mismatch';
        const groups = { baseline, proposed, extra };
        const summarize = paths => {
            const result = {};
            for (const p of paths) result[category(p)] = (result[category(p)] || 0)+1;
            return { count:paths.length, categories:result };
        };
        // Only evaluated patch paths and fixed categories are exportable.
        // Unknown input keys, raw values, filenames and target names stay local.
        const report = {
            kind:'cloudproof.render-review', schemaVersion:1, example:example===true,
            status:drift ? 'Drift detected' : partial ? 'Projection match' : 'Exact match',
            decisionId:d.id, decisionDigest:contentDigest, candidateDigest, snapshotDigest:d.snapshotDigest,
            advisoryVerdict:d.overall, historical:d.historical, resourceProjectionOnly:partial,
            evaluatedBaselineDigest:c.baseManifestDigest, evaluatedManifestDigest:targetDigest,
            baselineRenderDigest:await hash(before), proposedRenderDigest:await hash(after),
            destination, declaredEnvironmentDigest:environment ? await hash(environment) : null,
            declaredGitRevision:revision.toLowerCase() || null, revisionVerified:false, destinationVerified:false,
            edits, differences:Object.fromEntries(Object.entries(groups).map(([key,paths])=>[key,summarize(paths)])),
            productionApproval:false, automaticSync:false, advisoryOnly:true,
            limitation:'Structural review only. No Git, cluster, admission, freshness or rollout verification. The original decision remains unchanged.'
        };
        return { groups, report:{...report,reportDigest:await hash(report)} };
    }
    const api = Object.freeze({compare,parse,parseJson,differences});
    if (node) module.exports=api;
    else window.cloudProofRenderReview=api;
})();
