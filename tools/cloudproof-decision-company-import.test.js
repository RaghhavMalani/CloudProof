'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const {spawnSync} = require('node:child_process');
const {companyFiles} = require('./fixtures/cloudproof-company');
const {createReviewWorkspace} = require('../packages/cloudproof-decision/service');
const {prepare,run} = require('./cloudproof-company-import');
const {hashBytes} = require('../packages/cloudproof-decision/provenance');

function capture(t,withNodes=false) {
    const directory=fs.mkdtempSync(path.join(os.tmpdir(),'cloudproof-company-'));
    t.after(()=>fs.rmSync(directory,{recursive:true,force:true}));
    const now=Date.now()-5000;
    const files=companyFiles(now,withNodes);
    const write=()=>{for (const [file,data] of Object.entries(files))
        fs.writeFileSync(path.join(directory,file+'.json'),JSON.stringify(data));};
    write();
    const output=path.join(directory,'out.json');
    return {directory,files,write,now,output,args:['--input',directory,'--output',output]};
}

test('CLI projects a namespace capture, preserving read times and refusing to replace an output',t=>{
    const {directory,now,output,args}=capture(t);
    const cli=spawnSync(process.execPath,[require.resolve('./cloudproof-company-import'),...args],{encoding:'utf8'});
    assert.equal(cli.status,0,cli.stderr);
    const raw=fs.readFileSync(output,'utf8');
    assert.equal(JSON.parse(cli.stdout).sha256,hashBytes(Buffer.from(raw)));
    assert.doesNotMatch(raw,/private-|cloudproof-company-/);
    const {inventory,telemetry,environmentId}=JSON.parse(raw);
    assert.equal(inventory.observedAt,new Date(now).toISOString());
    assert.equal(inventory.receipts.allPods.sha256,hashBytes(fs.readFileSync(path.join(directory,'pods.json'))));
    assert.equal(inventory.receipts.nodes,undefined);
    const service=createReviewWorkspace();
    const snapshot=service.importSnapshot({snapshot:inventory,telemetry,environmentId});
    assert.equal(snapshot.capabilities.placement,false);
    assert.equal(snapshot.capabilities.nodeAllocatable,false);
    const scope={snapshotDigest:snapshot.digest,workloadId:snapshot.workloads[0].id};
    const candidates=service.generate(scope).candidates;
    assert.equal(candidates.length,2);
    const decisionIds=candidates.map(c=>service.evaluate({...scope,candidateId:c.id}).id);
    const {report}=service.sharedPlan({decisionIds});
    assert.equal(report.source,'import');
    assert.equal(report.totals.sharedReads,1);
    assert.equal(report.inventory.globalReservations,false);
    assert.equal(report.jobs.filter(j=>j.type==='staging-latency').length,2);
    assert.throws(()=>run(args),{code:'EEXIST'});
    assert.equal(fs.readFileSync(output,'utf8'),raw);
});

test('optional Node observations never establish complete reservations and stale CPU history stays stale',t=>{
    const {directory,files,write,now}=capture(t,true);
    files.nodes.kind='NodeList';
    files.nodes.items.forEach(item=>{delete item.kind;delete item.apiVersion;});
    write();
    const {summary,value}=prepare(directory,now+901000);
    assert.equal(summary.nodeAccess,'observed');
    assert.equal(value.inventory.objects.nodes.items.length,2);
    assert.equal(summary.globalPodAccounting,false);
    assert.equal(summary.historyUsable,false);
    assert.match(summary.historyGap,/stale/);
    assert.equal(value.inventory.observedAt,new Date(now).toISOString());
});

test('invalid receipts, hidden gaps and target substitutions fail before output',t=>{
    const {directory,files,write,now}=capture(t);
    const original=structuredClone(files);
    for(const change of [
        f=>{delete f.scope.receipts.pods;},
        f=>{f.scope.globalPodAccounting=true;},
        f=>{f.scope.receipts.nodes=f.scope.receipts.pods;},
        f=>{f.scope.receipts.pods.received=new Date(now+1000).toISOString();},
        f=>{f.scope.receipts.pods.requested='2026-02-30T00:00:00Z';},
        f=>{f.scope.workloadUid='wrong';},
        f=>{f.pods.metadata={continue:'truncated'};},
        f=>{f.pods.items[0].metadata.namespace='different';},
        f=>{f.pods.items[0].metadata.uid=f.pods.items[1].metadata.uid;},
        f=>{f.pods.items[0].kind='Secret';},
        f=>{f.pods.items[0].spec.containers=[];},
        f=>{f.cpu.data.result[0].metric.uid='old-pod';},
        f=>{f.cpu.data.result.forEach((row,i)=>{row.metric.cluster='cluster-'+i;});},
        f=>{f.cpu.data.result.pop();},
        f=>{f.cpu.warnings=['partial response'];},
        f=>{f.cpu.data.result[0].metric.environment='unrelated';},
        f=>{f.cpu.data.result[1].metric.container='sidecar';}
    ]){
        Object.assign(files,structuredClone(original));
        change(files);write();
        assert.throws(()=>prepare(directory,now),undefined,String(change));
    }
});

test('ambiguous keys and credential-shaped fields are refused without echoing their values or file paths',t=>{
    const {directory,files,write,args,output}=capture(t);
    files.scope.token='private-credential';
    write();
    const cli=spawnSync(process.execPath,[require.resolve('./cloudproof-company-import'),...args],{encoding:'utf8'});
    assert.equal(cli.status,1);
    assert.doesNotMatch(cli.stdout+cli.stderr,/private-credential|cloudproof-company-/);
    assert(!fs.existsSync(output));
    fs.writeFileSync(path.join(directory,'scope.json'),'{"uid":"one","\\u0075id":"two"}');
    assert.throws(()=>prepare(directory),/duplicate/);
});
