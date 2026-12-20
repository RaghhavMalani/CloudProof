'use strict';

// Only caller-supplied JSON and the revalidated advisory enter this comparison.
(function expose() {
    const node = typeof module !== 'undefined' && module.exports;
    const { compare, parse, parseJson, differences } = node ? require('./render-review') : window.cloudProofRenderReview;
    const { read, hash } = node ? require('./reconcile') : window.cloudProofReconcile;
    const { projectManifest } = node ? require('../../packages/cloudproof-decision/manifest-projection') : window.cloudProofProjection;
    const { placement } = node ? require('../../packages/cloudproof-decision/freshness') : window.cloudProofFreshness;
    const pointer = key => key.replaceAll('~','~0').replaceAll('/','~1');
    const equal = (a,b) => a === b || differences(a,b).length === 0;
    const classification = (a,b,c) => equal(a,b) ? (equal(a,c) ? 'unchanged' : 'introduced') :
        equal(a,c) ? 'restored' : equal(b,c) ? 'retained' : 'diverged';

    // Descend together. If one side loses an entire subtree, compare at that
    // boundary so dropping a parent cannot count as restoring its children.
    function changes(base,current,revert) {
        const groups = { retained:[], diverged:[], introduced:[], restored:[] };
        function walk(path,values) {
            if (values.every(v=>v === values[0])) return;
            if (values.every(v=>v && typeof v === 'object' && Array.isArray(v) === Array.isArray(values[0]))) {
                const keys = new Set(values.flatMap(Object.keys));
                for (const key of [...keys].sort()) walk(path+'/'+pointer(key),
                    values.map(v=>Object.hasOwn(v,key) ? v[key] : undefined));
                return;
            }
            const state = classification(...values);
            if (state !== 'unchanged') groups[state].push(path);
        }
        walk('',[base,current,revert]);
        return groups;
    }

    // Fixed reference locations only. No arbitrary key, path, image or object
    // name from the files is written to the exported dependency summary.
    function references(manifest) {
        const pod = manifest.spec.template.spec;
        const refs = new Map();
        const add = (path,type,value) => {
            if (value === undefined) return;
            if (typeof value !== 'string' || !value.trim()) throw Error('Invalid dependency reference.');
            refs.set(path,{type,value});
        };
        const list = value => {
            if (value === undefined) return [];
            if (!Array.isArray(value) || value.some(v=>!v || typeof v !== 'object' || Array.isArray(v)))
                throw Error('Invalid pod dependency list.');
            return value;
        };
        for (const group of ['containers','initContainers']) list(pod[group]).forEach((container,i)=>{
            const path = group+'/'+i;
            if (!container.image) throw Error('Include the image for every regular and init container.');
            add(path+'/image','Image',container.image);
            list(container.env).forEach((env,j)=>{
                for (const [key,type] of [['configMapKeyRef','ConfigMap'],['secretKeyRef','Secret']]) {
                    const ref = env.valueFrom?.[key];
                    if (ref) {
                        add(path+'/env/'+j+'/valueFrom/'+key+'/name',type,ref.name ?? null);
                        add(path+'/env/'+j+'/valueFrom/'+key+'/key',type+' key',ref.key ?? null);
                    }
                }
            });
            list(container.envFrom).forEach((env,j)=>{
                for (const [key,type] of [['configMapRef','ConfigMap'],['secretRef','Secret']])
                    if (env[key]) add(path+'/envFrom/'+j+'/'+key+'/name',type,env[key].name ?? null);
            });
        });
        list(pod.volumes).forEach((v,i)=>{
            const path = 'volumes/'+i;
            if (v.configMap) add(path+'/configMap/name','ConfigMap',v.configMap.name ?? null);
            if (v.secret) add(path+'/secret/secretName','Secret',v.secret.secretName ?? null);
            if (v.persistentVolumeClaim) add(path+'/persistentVolumeClaim/claimName','PVC',v.persistentVolumeClaim.claimName ?? null);
            list(v.projected?.sources).forEach((source,j)=>{
                for (const [key,type] of [['configMap','ConfigMap'],['secret','Secret']])
                    if (source[key]) add(path+'/projected/sources/'+j+'/'+key+'/name',type,source[key].name ?? null);
            });
        });
        add('serviceAccountName','Service account',pod.serviceAccountName);
        list(pod.imagePullSecrets).forEach((s,i)=>add('imagePullSecrets/'+i+'/name','Secret',s.name ?? null));
        return refs;
    }

    function dependencies(manifests) {
        const sets = manifests.map(references);
        const counts = {}, paths = [];
        const keys = new Set(sets.flatMap(set=>[...set.keys()]));
        let changed = 0, unpinned = 0;
        for (const key of [...keys].sort()) {
            const rows = sets.map(set=>set.get(key));
            const {type} = rows.find(Boolean);
            const state = classification(...rows.map(row=>row?.value));
            const mutable = type === 'Image' && !!rows[2] && !/@sha256:[a-f0-9]{64}$/.test(rows[2].value);
            const count = counts[type] ??= {unchanged:0,restored:0,retained:0,diverged:0,introduced:0};
            count[state]++;
            if (state !== 'restored' && state !== 'unchanged') changed++;
            if (mutable) unpinned++;
            paths.push({type,state,path:'/spec/template/spec/'+key,mutable});
        }
        return { paths, summary:{ counts, changed, unpinned, total:keys.size, contentsVerified:false } };
    }

    async function observe(source,decision,current,now) {
        const result = { status:'No observation', readerDigest:null, ageMs:null, maxAgeMs:placement,
            expiresAt:null, mode:null, projectionMatches:null, gaps:[] };
        if (source == null) return result;
        const reader = await read(parseJson(source,true));
        result.readerDigest=reader.readerDigest;
        result.mode=reader.mode;
        const stop = status => ({...result,status});
        if (reader.environment !== decision.environmentId) return stop('Different environment');
        const target = current.metadata;
        const rows = [...(reader.lists.deployments?.values() || [])].filter(({metadata:m})=>
            m.name===target.name && m.namespace===target.namespace);
        if (rows.length !== 1) return stop(rows.length ? 'Ambiguous workload' : 'Workload unobserved');
        const row = rows[0];
        const interval = reader.effective('deployments',row);
        const gaps = result.gaps;
        const original = decision.graph?.nodes?.find(n=>n.id==='workload:'+decision.workloadId);
        if (!original?.uid) gaps.push('Unknown original workload UID');
        else if (original.uid!==row.metadata.uid) gaps.push('Workload UID changed');
        if (reader.mode === 'fixture' || decision.provenance.mode==='fixture') gaps.push('Synthetic fixture');
        if (decision.provenance.mode!==reader.mode) gaps.push('Different source mode');
        if (reader.mode === 'connected' && reader.stableReads !== true) gaps.push('Unconfirmed read stability');
        if (typeof row.metadata.resourceVersion !== 'string' || !row.metadata.resourceVersion.trim()) gaps.push('Missing object version');
        if (row.metadata.deletionTimestamp) gaps.push('Deletion in progress');
        for (const field of ['uid','resourceVersion']) {
            if (Object.hasOwn(target,field) && target[field] !== row.metadata[field]) gaps.push('Different '+field);
        }
        if (row.kind !== 'Deployment' || row.apiVersion !== 'apps/v1') gaps.push('Unsupported observed workload');
        else {
            try { result.projectionMatches = equal(projectManifest(row),projectManifest(current)); }
            catch { gaps.push('Incomplete resource projection'); }
            if (result.projectionMatches === false) gaps.push('Current projection differs');
        }
        if (!interval) gaps.push('Missing deployment read time');
        else {
            const start = Date.parse(interval.from);
            result.ageMs = now-start;
            if (result.ageMs > placement) gaps.push('Stale deployment read');
            if (Date.parse(reader.observedAt)>now) gaps.push('Future observation');
            if (!gaps.length) result.expiresAt = new Date(start+placement+1).toISOString();
        }
        return stop(gaps.length ? 'Observation unresolved' : 'Recent projection match');
    }

    async function review(bundle,baselineText,currentText,revertText,options={}) {
        const { example=false, observation=null, now=Date.now() } = options;
        const { report:forward } = await compare(bundle,baselineText,currentText,{example});
        const manifests = [baselineText,currentText,revertText].map(text=>parse(text));
        const { namespace,workload } = bundle.destination;
        if (manifests.some(m=>m.metadata.namespace!==namespace || m.metadata.name!==workload))
            throw Error('All three files must target the reviewed Deployment name and namespace.');
        const groups = changes(...manifests);
        const counts = Object.fromEntries(Object.entries(groups).map(([key,paths])=>[key,paths.length]));
        // Returning to a prior file can also discard a hotfix that was never
        // part of the evaluated patch. Only exact forward edits are covered.
        const matched = new Set(forward.edits.filter(e=>e.matched).map(e=>e.path));
        const unreviewed = groups.restored.filter(path=>!matched.has(path));
        const deps = dependencies(manifests);
        const evidence = await observe(observation,bundle.decision,manifests[1],now);
        const remaining = counts.retained + counts.diverged + counts.introduced;
        const status = remaining ? 'Rollback differs' : !counts.restored ? 'No change to reverse' :
            forward.status === 'Drift detected' ? 'Unverified baseline or change' : 'Baseline restored in files';
        const checks = [];
        if (unreviewed.length) checks.push('Review changes this rollback would undo outside the evaluated edits. Preserve any required hotfixes.');
        if (forward.status==='Drift detected') checks.push('Reconcile the baseline and current render against the saved decision.');
        if (remaining) checks.push('Resolve the remaining differences from baseline or evaluate them as a separate change.');
        if (deps.summary.unpinned) checks.push('Verify the prior image digest before relying on a mutable reference.');
        if (evidence.status!=='Recent projection match') checks.push('Confirm workload identity and obtain a fresh inventory of the current state.');
        checks.push('Verify external dependency contents and rollback health separately.');
        const report = {
            kind:'cloudproof.rollback-review',schemaVersion:1,example:example===true,
            decisionId:forward.decisionId,decisionDigest:forward.decisionDigest,snapshotDigest:forward.snapshotDigest,
            candidateDigest:forward.candidateDigest,advisoryVerdict:forward.advisoryVerdict,historical:forward.historical,
            resourceProjectionOnly:forward.resourceProjectionOnly,forwardStatus:forward.status,
            baselineDigest:forward.baselineRenderDigest,currentDigest:forward.proposedRenderDigest,
            rollbackDigest:await hash(manifests[2]),reviewedAt:new Date(now).toISOString(),
            status,counts,remaining,unreviewedRestorations:unreviewed.length,
            forwardDifferences:forward.differences,dependencies:deps.summary,evidence,checks,
            safety:'Inconclusive',productionApproval:false,automaticSync:false,advisoryOnly:true,
            limitation:'File comparison only. Object contents, rollout health, destination and runtime safety remain unverified.'
        };
        return {groups,unreviewed,paths:deps.paths,report:{...report,reportDigest:await hash(report)}};
    }
    const api=Object.freeze({ review });
    if (node) module.exports=api;
    else window.cloudProofRollback=api;
})();
