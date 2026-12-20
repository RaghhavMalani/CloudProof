'use strict';

// Local, summary-only P06-B reader. No path from a file is ever opened.
(function expose() {
    const protocol = 'd071546a881292e323da5050adaa5c68bfdb3a3a37b4e8d6cf7dc930b5913f01';
    const knownFlags = [
        'contention monitor has no samples', 'contention monitor has no recent sample',
        'monitor gap exceeds three seconds', 'unassigned CPU busy >20% for five samples',
        'selected CPU steal exceeds 1%', 'host memory headroom fell below 1 GiB', 'monitor missing'
    ];
    const valid = n => Number.isFinite(n) && n >= 0;
    function check(ok) {
        if (!ok) throw Error('Invalid P06-B v1 summaries. Check the file set, hashes, protocol, order and elapsed times.');
    }
    async function sha(bytes) {
        const digest = await globalThis.crypto.subtle.digest('SHA-256',bytes);
        return Array.from(new Uint8Array(digest),n=>n.toString(16).padStart(2,'0')).join('');
    }
    // Indices into family × candidate × rate × repetition, shuffled by
    // random.Random(710031) in the pinned v1 calibration runner.
    const scan = [20,16,12,19,1,4,14,17,22,5,6,18,0,13,21,7,11,10,23,15,9,3,8,2];
    function verifyOrder(actions, complete) {
        const plan = [];
        const families = ['cpu-hash','json-fanout'];
        const candidates = ['r100-l150-n2-s1','r100-l300-n2-s1'];
        for (const family of families) {
            for (const i of [0,1]) plan.push([family,'baseline',6,'staging','history-'+family+'-'+i]);
            plan.push([family,candidates[0],2,'readiness','cold-'+family]);
        }
        for (const n of scan) {
            const cell = [families[Math.floor(n/12)],candidates[Math.floor(n/6)%2],[2,6,10][Math.floor(n/2)%3]];
            for (const probe of ['placement','replay','staging'])
                plan.push([...cell,probe,probe==='staging' ? 'scan-'+n%2 : probe]);
        }
        if (actions.length>=78) for (const family of families) {
            const eligible = actions.slice(6,78).filter(r=>r.family===family && r.probe==='staging' &&
                valid(r.observedP99Ms) && r.observedP99Ms>=187.5 && r.observedP99Ms<=312.5);
            eligible.sort((a,b)=>Math.abs(a.observedP99Ms-250)-Math.abs(b.observedP99Ms-250) ||
                a.candidateId.localeCompare(b.candidateId) || a.rateRps-b.rateRps);
            const cell = eligible[0];
            if (cell) for (const i of [0,1,2]) plan.push([family,cell.candidateId,cell.rateRps,'staging','near-repeat-'+i]);
        }
        check(complete ? actions.length===plan.length : actions.length<=plan.length);
        actions.forEach((r,i)=>check([r.family,r.candidateId,r.rateRps,r.probe,r.tag].every((v,j)=>v===plan[i][j])));
    }
    async function parse(files) {
        const inputs = new Map();
        check(files.length === 3);
        for (const f of files) {
            check(['manifest.json','run.json','observations.json'].includes(f.name) &&
                !inputs.has(f.name) && f.size > 0 && f.size <= 4*1024*1024);
            const bytes = await f.arrayBuffer();
            let data;
            try { data = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes)); }
            catch { throw Error('Use the original JSON summaries without editing them.'); }
            inputs.set(f.name,{data,bytes:bytes.byteLength,sha256:await sha(bytes)});
        }
        const manifest = inputs.get('manifest.json').data;
        check(manifest?.schema === 'cloudproof.p06b.evidence.v1' && manifest.protocolSha256 === protocol &&
            Array.isArray(manifest.files));
        const entries = new Map();
        for (const f of manifest.files) {
            check(typeof f?.path === 'string' && !entries.has(f.path) && typeof f.sha256 === 'string' &&
                /^[0-9a-f]{64}$/.test(f.sha256) && Number.isSafeInteger(f.bytes) && f.bytes>=0);
            entries.set(f.path,f);
        }
        function checked(name) {
            const match = entries.get(name), input = inputs.get(name);
            check(match?.sha256 === input.sha256 && match.bytes === input.bytes);
            return input.data;
        }
        const run = checked('run.json'), actions = checked('observations.json');
        check(run?.scope === 'P06-B limited calibration, not held-out policy evaluation' &&
            run.protocolSha256 === protocol && run.formalRecommendation === 'Inconclusive' &&
            run.liveAssumptionsEstablished === false && run.goForFullHeldOutStageB === false &&
            ['CalibrationCollected','Contaminated','FailedOrInterrupted','Incomplete'].includes(run.status) &&
            valid(run.elapsedSeconds) && Array.isArray(run.contentionFlags) &&
            run.contentionFlags.every(f => knownFlags.includes(f)) &&
            Array.isArray(actions) && actions.length>0 && actions.length<=84);
        verifyOrder(actions,run.status === 'CalibrationCollected');
        const rows = actions.map((r,index) => {
            check(valid(r.acquisitionSeconds) && (r.maxDispatchLagMs === null || valid(r.maxDispatchLagMs)) &&
                (r.observedP99Ms === null || valid(r.observedP99Ms)));
            const receipt = String(index).padStart(4,'0')+'-'+r.tag+'/receipt.json';
            check(r.receiptPath === receipt && entries.has(receipt));
            return { index, candidateId:r.candidateId, family:r.family, rateRps:r.rateRps, probe:r.probe,
                tag:r.tag, observedP99Ms:r.observedP99Ms, state:'Reported', counted:false, estimateSeconds:null, acquisitionSeconds:r.acquisitionSeconds,
                maxDispatchLagMs:r.maxDispatchLagMs, receiptSha256:entries.get(receipt).sha256 };
        });
        const acquisitionSeconds = rows.reduce((v,r) => v+r.acquisitionSeconds,0);
        check(acquisitionSeconds <= run.elapsedSeconds+1e-6);
        const flags = new Set(run.contentionFlags);
        if (!entries.get('contention.jsonl')?.bytes) flags.add('monitor missing');
        if (rows.some(row=>row.maxDispatchLagMs>100)) flags.add('Dispatch lag exceeds 100 ms');
        if (run.status === 'Contaminated') flags.add('Runner marked this attempt contaminated');
        const report = { kind:'cloudproof.probe-cost-ledger', schemaVersion:1, scope:'pilot-summary',
            evidence:{protocol,manifest:inputs.get('manifest.json').sha256,run:inputs.get('run.json').sha256,
                observations:inputs.get('observations.json').sha256},
            runnerStatus:run.status, decision:'Inconclusive', abstained:true, elapsedSeconds:run.elapsedSeconds,
            acquisitionSeconds, rows, contention:{ flags:[...flags], rawMonitorVerified:false },
            acquisitionExecuted:false, independentValidation:false, efficiencyClaim:false,
            productionApproval:false, automaticSync:false, advisoryOnly:true,
            explanation:'Operator-supplied summary. Only run and observation bytes were checked against the supplied manifest. Listed receipt hashes, host samples, source identity and independence are unverified. Rows follow the fixed pilot sequence, not a policy comparison. Only completed actions are itemized.' };
        return { ...report, reportDigest:await sha(new TextEncoder().encode(JSON.stringify(report))),
            digestEncoding:'SHA-256 of compact JSON in output key order, excluding reportDigest and digestEncoding' };
    }
    if (typeof module !== 'undefined' && module.exports) module.exports = {parse,protocol};
    else window.cloudProofPilotCosts = {parse};
})();
