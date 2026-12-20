'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');

function invalid(message, code = 'invalid-contract') {
    throw Object.assign(new Error(message), { code });
}

function stable(value, seen = new Set()) {
    if (value === null || ['string', 'boolean'].includes(typeof value)) return value;
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) invalid('Non-finite numbers are not JSON evidence');
        return value;
    }
    if (!value || typeof value !== 'object' || seen.has(value)) invalid('Evidence must be acyclic JSON');
    if (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid('Evidence must contain plain objects');
    seen.add(value);
    const out = Array.isArray(value) ? value.map(item => stable(item, seen))
        : Object.fromEntries(Object.keys(value).sort().map(key => {
            if (['__proto__', 'prototype', 'constructor'].includes(key)) invalid('Unsafe object property');
            if (value[key] === undefined) invalid('Undefined is not a versioned JSON value');
            return [key, stable(value[key], seen)];
        }));
    seen.delete(value);
    return out;
}

function digest(value) {
    return crypto.createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}

function hashBytes(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function clone(value) { return JSON.parse(JSON.stringify(stable(value))); }

const {assertNoSecrets}=require('./input-guard');

function safeRelativePath(value) {
    if (typeof value !== 'string' || !value || value.length > 500 || value.includes('\\')
        || path.posix.isAbsolute(value) || /^[A-Za-z]:/.test(value)
        || value.split('/').some(part => !part || part === '..' || part === '.')) invalid('Evidence references require a repository-relative path');
    return value;
}

function sourceRef(relative, bytes, options = {}) {
    const ref = { path: safeRelativePath(relative), sha256: hashBytes(bytes), ...options };
    if (ref.path !== relative || ref.sha256 !== hashBytes(bytes)) invalid('Source identity cannot be overridden');
    assertNoSecrets(ref);
    return ref;
}

function verifySourceRef(root, ref) {
    try {
        const relative = safeRelativePath(ref.path);
        if (!/^[a-f0-9]{64}$/.test(ref.sha256 || '')) return false;
        return hashBytes(fs.readFileSync(path.resolve(root, ...relative.split('/')))) === ref.sha256;
    } catch { return false; }
}

function provenance(mode, sourceRefs = [], limitations = []) {
    if (!['archive', 'import', 'connected', 'fixture', 'unavailable'].includes(mode)) invalid('Unknown evidence source mode');
    if (!Array.isArray(sourceRefs) || !Array.isArray(limitations)) invalid('Invalid provenance');
    const result = { mode, sourceRefs: clone(sourceRefs), limitations: clone(limitations) };
    assertNoSecrets(result);
    return result;
}

module.exports = { invalid, stable, digest, hashBytes, clone, assertNoSecrets, safeRelativePath, sourceRef, verifySourceRef, provenance };
