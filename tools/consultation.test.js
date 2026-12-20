'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createServer}=require('./consultation');
const {digest}=require('../packages/cloudproof-decision/contracts');

test('synthetic reviewer isolates examples and rejects writes and unknown routes',async t=>{
  const server=createServer();
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>server.close());
  const url='http://127.0.0.1:'+server.address().port;
  for (const name of ['limited','complete','constrained']) {
    const response=await fetch(url+'/example/'+name);
    assert.equal(response.status,200);
    const {report,sampleRequests}=await response.json();
    const {reportDigest,...body}=report;
    assert.equal(digest(body),reportDigest);
    assert.equal(report.source,'fixture');
    assert.equal(report.automaticExecution,false);
    assert.equal(report.infrastructureWrites,false);
    assert.equal(report.productionApproval,false);
    assert(sampleRequests.every(r=>r.previewOnly));
    if (name==='limited') {
      assert.deepEqual(report.totals,{requests:6,jobs:5,duplicates:1,sharedReads:1});
      assert(report.candidates.every(c=>c.placement==='Inconclusive'));
    } else if (name==='complete') {
      assert.equal(report.jobs.length,2);
      assert(report.jobs.every(j=>j.type==='staging-latency' && j.forCandidates.length===1));
    } else {
      assert.equal(report.jobs.length,0);
      assert(report.candidates.every(c=>c.verdict==='Rejected'));
    }
  }
  for (const route of ['/api/v2/bootstrap','/example/customer','/.git/config','/package.json'])
    assert.equal((await fetch(url+route)).status,404);
  assert.equal((await fetch(url+'/example/limited',{method:'POST'})).status,403);
});
