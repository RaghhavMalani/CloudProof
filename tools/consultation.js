'use strict';

// This public walkthrough accepts only three synthetic cases. There is no
// route to the full platform API, the local filesystem or an actual cluster.
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const {createReviewWorkspace} = require('../packages/cloudproof-decision/service');

function createServer() {
  const root = path.resolve(__dirname, '..');
  const read = file => fs.readFileSync(path.join(root,file),'utf8');
  const ui = name => read('apps/platform/'+name);
  const source = ui('index.html');
  const dialogs = ['sp','pl','eh','cb'].map(id => {
    const start = source.indexOf('<dialog id="'+id+'-dialog"');
    const end = source.indexOf('</dialog>',start);
    if (start < 0 || end < 0) throw Error('Missing review dialog: '+id);
    return source.slice(start,end+9);
  }).join('\n');
  const scripts = ['reconcile','manifest-projection','render-review','freshness',
    'placement-review','handoff','change-brief','change-brief-ui','shared-plan','consultation'];
  const assets = new Map();
  const css = ui('platform.css')+'\n'+ui('review.css')+
    '\nbody{overflow:auto} main{max-width:640px;margin:12vh auto;padding:24px;line-height:1.6} #sp-dialog #sp-import{display:none}';
  assets.set('/style.css',['text/css',css]);
  for (const name of scripts) {
    const dir = ['manifest-projection','freshness'].includes(name) ? 'packages/cloudproof-decision/' : 'apps/platform/';
    assets.set('/'+name+'.js',['text/javascript',read(dir+name+'.js')]);
  }
  assets.set('/',['text/html',`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>CloudProof · Synthetic review</title><link rel="icon" href="data:,"><link rel="stylesheet" href="/style.css">
${scripts.map(s=>'<script defer src="/'+s+'.js"></script>').join('\n')}</head><body>
<main><p class="eyebrow">CLOUDPROOF / TECHNICAL REVIEW</p>
<h1>Which checks can we share?</h1>
<p>Compare two CPU limits for a synthetic payments service. Start with partial inventory, then switch to complete inventory and a capacity shortfall.</p>
<button type="button" id="review" class="button amber">Compare candidates</button>
<p>Offline examples only. No customer files, historical study data or cluster access are required. Exported plans are illustrative.</p></main>
${dialogs}</body></html>`]);
  const examples = createReviewWorkspace();
  const cases = new Map(['limited','complete','constrained'].map(k=>['/example/'+k,k]));
  const server=http.createServer((req,res)=>{
    function send(code,type,body) {
      res.writeHead(code,{'Content-Type':type+'; charset=utf-8','Cache-Control':'no-store',
        'X-Content-Type-Options':'nosniff','Cross-Origin-Resource-Policy':'same-origin',
        'Content-Security-Policy':"default-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"});
      res.end(body);
    }
    if (req.headers.host!=='127.0.0.1:'+server.address().port || req.method!=='GET')
      return send(403,'text/plain','Local GET only');
    if (assets.has(req.url)) return send(200,...assets.get(req.url));
    if (!cases.has(req.url)) return send(404,'text/plain','Unknown example');
    try {
      const result=examples.sharedExample({coverage:cases.get(req.url)});
      if (result.report.source!=='fixture' || result.report.automaticExecution!==false ||
          result.report.productionApproval!==false || result.report.infrastructureWrites!==false)
        throw Error('Not a synthetic advisory');
      send(200,'application/json',JSON.stringify(result));
    } catch { send(500,'text/plain','Could not verify this synthetic example.'); }
  });
  return server;
}
if (require.main===module) {
  const server=createServer();
  server.listen(0,'127.0.0.1',()=>console.log('Open http://127.0.0.1:'+server.address().port+'/'));
}
module.exports={createServer};
