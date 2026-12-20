'use strict';

// Serve exactly the platform projection declared by the build, from a fixed
// in-memory copy of the authored UI. No request path ever selects a disk file.
const fs=require('node:fs');
const path=require('node:path');
const {Script}=require('node:vm');
const {ASSETS}=require('./build-web');
const {hashBytes,digest}=require('../packages/cloudproof-decision/provenance');

function loadPitchAssets(root) {
    const base=fs.realpathSync(root);
    const bytes=new Map(), files=[];
    const fail=()=>{
        throw Object.assign(Error('Check the platform asset list and restore the matching authored HTML, JavaScript and CSS.'),{code:'pitch-assets'});
    };
    for (const [source,target] of ASSETS) {
        if (!target.startsWith('web/platform/')) continue;
        if (!/^web\/platform\/(?:index\.html|[a-z0-9-]+\.(?:js|css))$/.test(target) ||
            !/^(?:apps\/platform|packages\/cloudproof-decision)\/[a-z0-9-]+\.(?:js|css|html)$/.test(source))
            fail();
        const url=target.slice(3);
        const file=path.join(base,source);
        try {
            const stat=fs.lstatSync(file);
            if (!stat.isFile() || stat.size<=0 || stat.size>2*1024*1024 ||
                fs.realpathSync(file)!==file || bytes.has(url)) fail();
            const body=fs.readFileSync(file);
            const text=new TextDecoder('utf-8',{fatal:true}).decode(body);
            if (url.endsWith('.js')) new Script(text,{filename:source});
            bytes.set(url,body);
            files.push({source,url,sha256:hashBytes(body)});
        } catch { fail(); }
    }
    const index=bytes.get('/platform/index.html')?.toString('utf8');
    if (!index) fail();
    // Keep the meeting page self-contained and catch omissions on either side
    // of the build map. These checks target the repository's static HTML.
    const seen=new Set(['/platform/index.html']);
    for (const [tag] of index.matchAll(/<(?:script|link)\b[^>]*>/gi)) {
        if (/^<link\b/i.test(tag) && !/\brel=["']stylesheet["']/i.test(tag)) continue;
        const name=tag.match(/\b(?:src|href)=["']([^"']+)["']/i)?.[1];
        const url='/platform/'+name;
        if (!name || !bytes.has(url) || seen.has(url)) fail();
        seen.add(url);
    }
    if (seen.size!==bytes.size || !seen.has('/platform/platform.js') || !seen.has('/platform/pitch-session.js')) fail();
    return {
        assetCount:files.length,assetDigest:digest(files),
        matches(identity) {
            const hashes=new Map(identity.files.map(f=>[f.path,f.sha256]));
            return files.every(f=>hashes.get(f.source)===f.sha256);
        },
        get(route) {
            const body=bytes.get(route==='/platform/'?'/platform/index.html':route);
            return body && Buffer.from(body);
        }
    };
}
module.exports={loadPitchAssets};
