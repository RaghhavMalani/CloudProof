#!/usr/bin/env node
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { preparePitch, explain } = require('./cloudproof-pitch-check');
const { createService, createApiHandler } = require('../packages/cloudproof-product/service');
const { createDecisionService, createDecisionApiHandler } = require('../packages/cloudproof-decision/service');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon' };
// A pitch page owns its own imports. Only the fixed bootstrap and the synthetic
// examples can use the shared handler. Never put a session ID in a URL or report.
function pitchApi(root, {service,receipt}) {
    const sample = createDecisionApiHandler({
        ...service,bootstrap:()=>({...service.bootstrap(),pitchReadiness:receipt})
    });
    const sessions = new Map();
    const lifetime = 30 * 60 * 1000;
    function close(id) {
        clearTimeout(sessions.get(id)?.timer);
        sessions.delete(id);
    }
    async function handle(req, res) {
        const route = new URL(req.url, 'http://localhost').pathname;
        if (!route.startsWith('/api/')) return false;
        const fail = (status, message) => {
            res.writeHead(status, { 'Content-Type':'application/json', 'Cache-Control':'no-store' });
            res.end(JSON.stringify({error:{message}}));
            return true;
        };
        if (!route.startsWith('/api/v2/') || route === '/api/v2/inventory/connect')
            return fail(403, 'Pitch mode allows offline inputs only.');
        if ((req.headers.origin && req.headers.origin !== 'http://' + req.headers.host) ||
            (req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin'))
            return fail(403, 'Use the local pitch workspace.');
        const now = Date.now();
        let id = req.headers['x-cloudproof-session'];
        const bootstrap = route === '/api/v2/bootstrap' && req.method === 'GET';
        if (bootstrap) {
            // A suspended process may resume before its cleanup timers fire.
            for (const [key, entry] of sessions) if (entry.until <= now) close(key);
            if (sessions.size >= 8) return fail(429, 'Close an unused pitch page before opening another.');
            id = randomUUID();
            sessions.set(id, {});
            res.setHeader('X-CloudProof-Session', id);
        }
        const session = sessions.get(id);
        if (!session || session.until <= now) {
            close(id);
            return fail(410, 'Pitch session expired. Reload and import the files again.');
        }
        const renewal = route === '/api/v2/session/renew';
        const ending = route === '/api/v2/session/end';
        if (route.startsWith('/api/v2/session/')) {
            if (!renewal && !ending) return fail(404, 'Unknown session route.');
            if (req.method !== 'POST') {
                res.setHeader('Allow', 'POST');
                return fail(405, 'Use POST for session actions.');
            }
        }
        if (ending) {
            close(id);
            res.writeHead(204, { 'Cache-Control': 'no-store' }).end();
            return true;
        }
        clearTimeout(session.timer);
        session.until = now + lifetime;
        session.timer = setTimeout(() => close(id), lifetime).unref();
        res.setHeader('X-CloudProof-Expires-At', String(session.until));
        if (renewal) {
            res.writeHead(204, { 'Cache-Control': 'no-store' }).end();
            return true;
        }
        if (bootstrap || route === '/api/v2/example' || route === '/api/v2/probes/shared-example')
            return sample(req, res);
        if (!session.api) {
            const workspace=createDecisionService({ root, persist:false, allowLive:false });
            if (workspace.identity.sourceDigest!==receipt.sourceDigest)
                return fail(409, 'The local source changed. Restart the pitch server before importing data.');
            session.api=createDecisionApiHandler(workspace);
        }
        return session.api(req, res);
    }
    handle.dispose = () => { for (const id of sessions.keys()) close(id); };
    return handle;
}

function createServer(options = {}) {
    const root = options.root || path.resolve(__dirname, '..');
    const webRoot = path.join(root, 'web');
    const api = options.pitch ? null : createApiHandler(options.service || createService({ ...options, root, allowLive: false }));
    const pitch = options.pitch ? preparePitch(root) : null;
    const decisions = pitch ? pitchApi(root,pitch) : createDecisionApiHandler(options.decisionService || createDecisionService({ ...options, root }));
    const server = http.createServer(async (req, res) => {
        if (options.pitch) res.setHeader('Referrer-Policy', 'no-referrer');
        if (await decisions(req, res)) return;
        if (api && await api(req, res)) return;
        if (!['GET', 'HEAD'].includes(req.method)) { res.writeHead(405); res.end('Method not allowed'); return; }
        if (req.url === '/' || req.url === '/platform') {
            res.writeHead(302, { Location: '/platform/', 'Cache-Control': 'no-store' });
            res.end();
            return;
        }
        let requested;
        try { requested = decodeURIComponent(new URL(req.url, 'http://localhost').pathname); }
        catch { res.writeHead(400); res.end('Invalid path'); return; }
        if (pitch) {
            if (requested==='/platform/' && new URL(req.url,'http://localhost').searchParams.get('workspace')==='study') {
                res.writeHead(302, { Location:'/platform/', 'Cache-Control':'no-store' });
                res.end();
                return;
            }
            const body=pitch.assets.get(requested);
            if (!body) { res.writeHead(404,{'Cache-Control':'no-store'}); res.end('Page not found'); return; }
            const type=requested==='/platform/'?TYPES['.html']:TYPES[path.extname(requested)];
            res.writeHead(200,{'Content-Type':type,'Content-Length':body.length,'Cache-Control':'no-store',
                'X-Content-Type-Options':'nosniff'});
            res.end(req.method==='HEAD'?undefined:body);
            return;
        }
        const relative = requested.endsWith('/') ? requested + 'index.html' : requested;
        let file = path.resolve(webRoot, '.' + relative);
        if (file !== webRoot && !file.startsWith(webRoot + path.sep)) { res.writeHead(403); res.end('Forbidden'); return; }
        try {
            if (fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
            const data = fs.readFileSync(file);
            res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
            res.end(req.method === 'HEAD' ? undefined : data);
        } catch { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Page not found'); }
    });
    if (options.pitch) server.once('close', decisions.dispose);
    return server;
}
if (require.main === module) {
    const pitch = process.argv.includes('--pitch');
    let server;
    try {
        server=createServer(pitch ? {pitch:true} : { allowLive: process.env.CLOUDPROOF_ALLOW_LIVE_READONLY === '1', kubeconfig: process.env.CLOUDPROOF_KUBECONFIG, kubectl: process.env.CLOUDPROOF_KUBECTL || 'kubectl' });
    } catch(error) {
        if (!pitch) throw error;
        console.error('CloudProof demo did not start. '+explain(error));
        process.exitCode=1;
        return;
    }
    if (pitch) console.log('Offline checks passed. Three synthetic cases, retained archive and platform assets verified.');
    const port = pitch ? 4174 : Number(process.env.PORT || 4173);
    const host = pitch ? '127.0.0.1' : process.env.CLOUDPROOF_HOST || '127.0.0.1';
    server.on('error',error=>{
        if (pitch && error.code==='EADDRINUSE' && !server.listening) server.listen(0,host);
        else throw error;
    });
    server.once('listening',()=>console.log(`CloudProof advisory platform: http://${host}:${server.address().port}/platform/${pitch?'#shared-plan':''}`));
    server.listen(port,host);
}
module.exports = { createServer };
