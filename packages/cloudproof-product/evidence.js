'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { canonicalDigest } = require('../cloudproof-ops/sha256');
const ROOT = path.resolve(__dirname, '../..');
const KIND = 'cloudproof.product-decision';
const SHA = /^[a-f0-9]{64}$/;
const REVISION = /^[a-f0-9]{40}$/;
function copy(value) { return JSON.parse(JSON.stringify(value)); }
function hashBytes(value) { return crypto.createHash('sha256').update(value).digest('hex'); }
function digest(value) { return canonicalDigest(value); }
function assert(ok, message) { if (!ok) throw Object.assign(Error(message), { code: 'evidence-mismatch' }); }
function snapshotDigest(snapshot) { const { digest: ignored, ...rest } = snapshot; return digest(rest); }
function manifestData(manifest, exactText) {
    const text = exactText || (typeof manifest === 'string' ? manifest : `${JSON.stringify(manifest, null, 2)}\n`);
    assert(typeof text === 'string' && text.length > 0, 'Missing exact candidate manifest bytes');
    let value;
    try { value = JSON.parse(text); } catch { throw Error('Candidate manifest must be exact JSON Deployment bytes'); }
    assert(value?.apiVersion === 'apps/v1' && value.kind === 'Deployment', 'Expected an apps/v1 Deployment candidate');
    assert(value.metadata?.name && value.metadata?.namespace && value.spec?.template?.spec?.containers?.length, 'Candidate Deployment identity/spec missing');
    if (manifest && typeof manifest === 'object') assert(digest(manifest) === digest(value), 'Exact manifest bytes differ from supplied object');
    return { text, value, sha256: hashBytes(text), canonicalSha256: digest(value) };
}
function receiptPath(root, runId, relative) {
    assert(typeof runId === 'string' && /^[a-zA-Z0-9-]+$/.test(runId), 'Missing or invalid source run identity');
    assert(typeof relative === 'string' && relative.length && !path.isAbsolute(relative), 'Evidence receipt needs a relative path');
    const run = path.resolve(root, 'cpu-live-study-evidence', runId);
    const file = path.resolve(run, relative);
    const within = path.relative(run, file);
    assert(within && !within.startsWith('..') && !path.isAbsolute(within), 'Evidence receipt path escapes the retained run');
    return file;
}
function sourceStudy({ sourceRoot = ROOT, retainedStudy } = {}) {
    // retainedStudy is a private server dependency, never a request parameter.
    // Hosted adapters authenticate its build projection before constructing a service.
    if (!retainedStudy) return require('./optimization').loadStudy(sourceRoot);
    assert(retainedStudy.kind === 'cloudproof.retained-cpu-study' && retainedStudy.integrity?.ok === true
        && retainedStudy.runId === '20261122T133757Z-5003e0'
        && retainedStudy.identity?.manifestSha256 === '3510a0179ebe8c0a54d2be7e67f1e4b7d747a4980210cad54c560deba4794d03',
    'Trusted retained-study projection identity is invalid');
    return retainedStudy;
}
function verifySourceReceipts(windows, { sourceRoot = ROOT, retainedStudy, _checkedStudy } = {}) {
    const checks = [];
    let retained;
    try {
        retained = _checkedStudy || sourceStudy({ sourceRoot, retainedStudy });
        checks.push({ name: retainedStudy ? 'trusted-build-projection' : 'pinned-acquisition-manifest',
            ok: retained.integrity.ok === true,
            scope: retainedStudy ? 'Compared with server-authenticated projection of source-verified acquisition; raw files were verified at build time.'
                : 'Raw files rechecked against the pinned acquisition manifest.' });
    } catch (error) {
        return [{ name: 'pinned-acquisition-manifest', ok: false, message: error.message }];
    }
    for (const window of windows) {
        const id = window.id || window.windowId;
        try {
            const authoritative = retained.profiles.flatMap(profile => profile.measurements).find(row => (row.id || row.windowId) === id);
            assert(authoritative && digest(authoritative) === digest(window), `Measurement differs from pinned acquisition: ${id}`);
            if (retainedStudy) { checks.push({ name: `source:${id}`, ok: true, scope: 'authenticated-build-projection' }); continue; }
            assert(SHA.test(window.sha256) && SHA.test(window.recordSha256), `Missing source hashes for ${id}`);
            const file = receiptPath(sourceRoot, window.identity?.runId, window.path);
            const raw = fs.readFileSync(file);
            const recordFile = path.join(path.dirname(file), 'record.json');
            const recordBytes = fs.readFileSync(recordFile);
            const record = JSON.parse(recordBytes);
            assert(hashBytes(raw) === window.sha256 && hashBytes(recordBytes) === window.recordSha256, `Retained source receipt changed: ${id}`);
            assert(record.sha256 === window.sha256 && record.windowId === id && record.candidateId === window.candidateId, `Receipt identity differs: ${id}`);
            assert(record.measurement?.p99Ms === window.p99Ms && record.measurement?.errors === window.errors,
                `Embedded measurement differs from retained receipt: ${id}`);
            assert(record.caseId === window.identity?.profileId && record.limitCpuM === window.cpuLimitM, `Profile/CPU identity differs: ${id}`);
            const metadata = JSON.parse(fs.readFileSync(path.resolve(path.dirname(file), '../../metadata.json'), 'utf8'));
            assert(metadata.codeHash === window.identity?.codeHash && metadata.protocolFileSha256 === window.identity?.protocolSha256,
                `Protocol/application code identity differs: ${id}`);
            const snapshotFile = receiptPath(sourceRoot, window.identity.runId, record.snapshotPath);
            if (window.snapshotSha256) assert(hashBytes(fs.readFileSync(snapshotFile)) === window.snapshotSha256, `Staging snapshot hash differs: ${id}`);
            checks.push({ name: `source:${id}`, ok: true });
        } catch (error) { checks.push({ name: `source:${id}`, ok: false, message: error.message }); }
    }
    return checks;
}
function assessment(candidate, windows, options) {
    return require('./optimization').assessCandidate(candidate, windows, options);
}
function windowIdentities(windows) {
    return windows.map(row => ({ id: row.id || row.windowId, path: row.path, sha256: row.sha256,
        recordSha256: row.recordSha256, stagedManifestSha256: row.stagedManifestSha256 || null,
        snapshotSha256: row.snapshotSha256 || null, workloadUid: row.workloadUid || null,
        resourceVersion: row.resourceVersion || null, identity: row.identity }));
}
function bundleDigest(bundle) { const { digests, ...payload } = bundle; return digest({ ...payload, digests: { ...digests, bundle: null } }); }

function buildDecision({ snapshot, workload, candidate, verification, manifest, manifestText, revision, evidence = null,
    exportedAt = null, sourceRoot = ROOT, retainedStudy, repositoryState = null, options = {} } = {}) {
    assert(snapshot && workload && candidate && verification, 'Snapshot, workload, candidate and verification are required');
    assert(REVISION.test(revision), 'Decision requires the exact full repository Git revision');
    assert(workload.uid && workload.resourceVersion && workload.namespace && workload.clusterId, 'Workload UID/resourceVersion/namespace/cluster identity missing');
    const captured = snapshot.workloads?.find(row => row.id === workload.id);
    assert(captured && digest(captured) === digest(workload), 'Selected workload differs from the sealed fleet snapshot');
    const manifestInfo = manifestData(manifest || candidate.manifest, manifestText || candidate.manifestText);
    assert(manifestInfo.value.metadata.name === workload.name && manifestInfo.value.metadata.namespace === workload.namespace, 'Candidate targets another workload');
    if (candidate.manifestSha256) assert(candidate.manifestSha256 === manifestInfo.canonicalSha256, 'Candidate canonical manifest hash differs');
    if (candidate.stagedManifestSha256) assert(candidate.stagedManifestSha256 === manifestInfo.canonicalSha256, 'Candidate staged manifest identity differs');
    const cpu = manifestInfo.value.spec.template.spec.containers.find(row => row.name === (candidate.containerName || workload.name))
        || manifestInfo.value.spec.template.spec.containers[0];
    assert(cpu.resources?.limits?.cpu === `${candidate.cpuLimitM}m`, 'Candidate CPU limit differs from exact manifest');
    const windows = copy(verification.windows || evidence?.windows || []);
    assert(windows.length || verification.status === 'needs-measurement', 'Verification has no retained measurement windows');
    assert(options.latencyTargetMs === undefined || options.latencyTargetMs === 250, 'Cannot change the frozen SLO target');
    assert(options.nearTargetFraction === undefined || options.nearTargetFraction === .25, 'Cannot relax the product boundary rule');
    assert(options.minWindows === undefined || options.minWindows === 3, 'Cannot relax the product repetition rule');
    const assessmentOptions = { ...options, latencyTargetMs: 250, nearTargetFraction: .25, minWindows: 3,
        historical: snapshot.source?.kind === 'historical-study' };
    const recomputed = assessment(candidate, windows, assessmentOptions);
    assert(recomputed.status === verification.status, 'Verification verdict does not recompute from its windows');
    const trustedStudy = sourceStudy({ sourceRoot, retainedStudy });
    const sourceChecks = verifySourceReceipts(windows, { sourceRoot, retainedStudy, _checkedStudy: trustedStudy });
    assert(sourceChecks.every(row => row.ok), sourceChecks.find(row => !row.ok)?.message);
    const sourceCandidate = trustedStudy.profiles.flatMap(profile => profile.candidates)
        .find(row => row.id === candidate.id && row.manifestSha256 === manifestInfo.canonicalSha256);
    assert(sourceCandidate && digest(sourceCandidate.manifest) === manifestInfo.canonicalSha256, 'Candidate manifest differs from the pinned staged configuration');
    assert(digest(sourceCandidate) === digest(candidate), 'Candidate resource claims differ from the pinned staged configuration');
    const sourceProfile = trustedStudy.profiles.find(profile => profile.candidates.includes(sourceCandidate));
    assert(windows.every(row => digest(row.identity) === digest(sourceProfile.identity)), 'Measurement profile/protocol/code differs from the staged candidate');
    const identity = { repositoryRevision: revision, candidateCommitVerified: false,
        ...(repositoryState ? { repositoryState: copy(repositoryState) } : {}),
        clusterId: workload.clusterId, namespace: workload.namespace, workloadId: workload.id,
        workloadName: workload.name, workloadUid: workload.uid, resourceVersion: workload.resourceVersion,
        snapshotDigest: snapshotDigest(snapshot), candidateId: candidate.id,
        manifestBytesSha256: manifestInfo.sha256, manifestCanonicalSha256: manifestInfo.canonicalSha256,
        windows: windowIdentities(windows) };
    const bundle = { kind: KIND, schemaVersion: 1, advisoryOnly: true, exportedAt,
        scope: assessmentOptions.historical ? 'historical-staging-review' : 'advisory-review',
        statement: 'This decision binds retained measurements and a proposed configuration. It does not resize, deploy or certify production safety.',
        identity, snapshot: copy(snapshot), workload: copy(workload), candidate: copy(candidate),
        manifest: manifestInfo, verification: copy(recomputed), assessmentOptions,
        evidence: copy(evidence), provenanceChecks: sourceChecks,
        digests: { snapshot: identity.snapshotDigest, manifestBytes: manifestInfo.sha256, manifest: manifestInfo.canonicalSha256,
            measurements: digest(windows), bundle: null } };
    bundle.digests.bundle = bundleDigest(bundle);
    return bundle;
}

function verifyDecision(bundle, { snapshot, revision, repositoryState, manifest, sourceRoot = ROOT, retainedStudy } = {}) {
    const checks = [];
    const check = (name, fn) => { try { fn(); checks.push({ name, ok: true }); } catch (error) { checks.push({ name, ok: false, message: error.message }); } };
    check('schema', () => assert(bundle?.kind === KIND && bundle.schemaVersion === 1 && bundle.advisoryOnly === true, 'Unknown decision schema'));
    if (!bundle || !bundle.identity || !bundle.manifest || !bundle.verification) return { ok: false, checks, errors: ['Incomplete decision bundle'] };
    let trustedStudy;
    check('retained-study-source', () => { trustedStudy = sourceStudy({ sourceRoot, retainedStudy }); });
    check('bundle-digest', () => assert(SHA.test(bundle.digests?.bundle) && bundleDigest(bundle) === bundle.digests.bundle, 'Decision bundle digest mismatch'));
    check('snapshot-identity', () => {
        assert(snapshotDigest(bundle.snapshot) === bundle.identity.snapshotDigest && bundle.digests.snapshot === bundle.identity.snapshotDigest, 'Snapshot identity mismatch');
        const captured = bundle.snapshot.workloads.find(row => row.id === bundle.identity.workloadId);
        assert(captured && digest(captured) === digest(bundle.workload), 'Workload differs from captured snapshot');
        assert(captured.uid === bundle.identity.workloadUid && captured.resourceVersion === bundle.identity.resourceVersion,
            'Workload UID or resourceVersion changed');
        assert(captured.clusterId === bundle.identity.clusterId && captured.namespace === bundle.identity.namespace
            && captured.name === bundle.identity.workloadName, 'Workload cluster/namespace/name identity changed');
        if (snapshot) assert(snapshotDigest(snapshot) === bundle.identity.snapshotDigest, 'Current snapshot differs from decision');
    });
    check('revision-identity', () => assert(REVISION.test(bundle.identity.repositoryRevision)
        && (!revision || revision === bundle.identity.repositoryRevision), 'Git revision mismatch'));
    check('running-source-identity', () => {
        assert(bundle.identity.candidateCommitVerified === false, 'Candidate Git commit has not been verified');
        if (repositoryState) assert(digest(bundle.identity.repositoryState) === digest(repositoryState), 'Running implementation source identity differs');
        if (bundle.identity.repositoryState) {
            const state = bundle.identity.repositoryState;
            assert(state.baseRevision === bundle.identity.repositoryRevision && Array.isArray(state.files)
                && hashBytes(JSON.stringify(state.files)) === state.sourceDigest, 'Working-tree source digest mismatch');
        }
    });
    check('manifest-identity', () => {
        const parsed = manifestData(bundle.manifest.value, bundle.manifest.text);
        assert(parsed.sha256 === bundle.identity.manifestBytesSha256 && parsed.canonicalSha256 === bundle.identity.manifestCanonicalSha256,
            'Exact manifest identity mismatch');
        assert(digest(bundle.candidate.manifest) === parsed.canonicalSha256 && bundle.candidate.id === bundle.identity.candidateId, 'Candidate manifest differs');
        assert(parsed.value.metadata.name === bundle.workload.name && parsed.value.metadata.namespace === bundle.workload.namespace, 'Manifest workload differs');
        const containers = parsed.value.spec.template.spec.containers;
        assert(containers.some(row => row.resources?.limits?.cpu === `${bundle.candidate.cpuLimitM}m`), 'Candidate CPU limit differs');
        if (manifest) assert(manifestData(manifest).canonicalSha256 === parsed.canonicalSha256, 'Rendered manifest differs');
    });
    check('measurements-digest', () => {
        assert(digest(bundle.verification.windows) === bundle.digests.measurements, 'Measurement digest mismatch');
        assert(digest(windowIdentities(bundle.verification.windows)) === digest(bundle.identity.windows), 'Measurement identity list differs');
    });
    check('verification-recomputed', () => {
        assert(bundle.assessmentOptions.latencyTargetMs === 250 && bundle.assessmentOptions.nearTargetFraction === .25
            && bundle.assessmentOptions.minWindows === 3, 'Decision weakens the required conservative policy');
        assert(bundle.assessmentOptions.historical === (bundle.snapshot.source?.kind === 'historical-study'), 'Historical applicability differs from snapshot provenance');
        const result = assessment(bundle.candidate, bundle.verification.windows, bundle.assessmentOptions);
        assert(digest(result) === digest(bundle.verification), 'Verification assessment differs from recomputation');
    });
    check('staged-manifest-provenance', () => {
        const study = trustedStudy;
        assert(study, 'Retained study source could not be verified');
        const sourceCandidate = study.profiles.flatMap(profile => profile.candidates).find(row => row.id === bundle.candidate.id
            && row.manifestSha256 === bundle.identity.manifestCanonicalSha256);
        assert(sourceCandidate && digest(sourceCandidate.manifest) === digest(bundle.manifest.value), 'Candidate is not the pinned staged manifest');
        assert(digest(sourceCandidate) === digest(bundle.candidate), 'Candidate resource claims differ from the pinned staged configuration');
        const sourceProfile = study.profiles.find(profile => profile.candidates.includes(sourceCandidate));
        assert(bundle.verification.windows.every(row => digest(row.identity) === digest(sourceProfile.identity)), 'Staging windows belong to another profile/protocol/code');
    });
    if (trustedStudy) checks.push(...verifySourceReceipts(bundle.verification.windows || [], { sourceRoot, retainedStudy, _checkedStudy: trustedStudy }));
    return { ok: checks.length > 0 && checks.every(row => row.ok), checks, errors: checks.filter(row => !row.ok).map(row => row.message) };
}

function prepareArgoAdvice(bundle, { application = 'cloudproof-checkout', applicationUid = null, repoURL = null,
    namespace, revision, manifestDigest, sourceRoot = ROOT, retainedStudy } = {}) {
    const verification = verifyDecision(bundle, { revision, sourceRoot, retainedStudy });
    assert(verification.ok, `Decision evidence failed integrity verification: ${verification.errors.join('; ')}`);
    assert(bundle.verification.status === 'supported' && bundle.verification.eligible === true, 'Only a repeatedly supported candidate can prepare Argo advice');
    assert(!namespace || namespace === bundle.identity.namespace, 'Argo namespace differs from the decision');
    assert(!manifestDigest || manifestDigest === bundle.identity.manifestCanonicalSha256, 'Argo manifest digest differs from the decision');
    assert(typeof application === 'string' && /^[a-z0-9][a-z0-9.-]*$/.test(application), 'Invalid Argo Application name');
    if (repoURL) assert(typeof repoURL === 'string' && /^(https:\/\/|ssh:\/\/|git@)[^\s]+$/.test(repoURL), 'Invalid repository URL');
    return { kind: 'cloudproof.product-argocd-advice', schemaVersion: 1, advisoryOnly: true,
        status: 'requires-manual-validation', recommendation: 'Supported in retained staging windows; advisory preparation only.',
        application, applicationUid, repoURL, namespace: bundle.identity.namespace,
        repositoryRevision: bundle.identity.repositoryRevision, candidateCommitVerified: false,
        repositoryState: bundle.identity.repositoryState || null,
        manifestDigest: bundle.identity.manifestCanonicalSha256, manifestBytesSha256: bundle.identity.manifestBytesSha256,
        decisionDigest: bundle.digests.bundle, workloadUid: bundle.identity.workloadUid,
        resourceVersion: bundle.identity.resourceVersion, snapshotDigest: bundle.identity.snapshotDigest,
        manifest: bundle.manifest, automaticSync: false, syncRequest: null,
        requiredChecks: ['Commit the exact proposed manifest to the candidate Git revision and verify the full commit SHA.',
            'Render the pinned Argo revision and compare the full Deployment intent digest.',
            'Receive a fresh live cluster snapshot and revalidate workload UID, resourceVersion and available capacity.',
            'Run staging checks for the target workload and inspect any new uncertainty or violation.',
            'Have an operator review the evidence and request manual Argo sync.'],
        preservedIdentity: copy(bundle.identity), integrity: verification };
}

function gpuEvidenceSummary(root = ROOT) {
    const fixtures = 'gpu-rollout-evidence/20261122T075642Z-c760c5/results.json';
    const discovery = 'gpu-live-evidence/20261122T084534Z-d38a75/result.json';
    const receipt = relative => {
        const bytes = fs.readFileSync(path.join(root, relative));
        return { path: relative, sha256: hashBytes(bytes), value: JSON.parse(bytes) };
    };
    const a = receipt(fixtures), b = receipt(discovery);
    return { kind: 'cloudproof.gpu-evidence-status', fixtureTested: a.value.fixtureChecksPassed === true,
        liveVerified: false, status: b.value.status, rolloutCasesExecuted: b.value.rolloutCasesExecuted,
        cases: a.value.cases, blockers: b.value.blockers,
        statement: 'Whole-GPU scheduling and advisory cases were fixture tested. Hardware discovery found no eligible two-device lab; live GPU rollout verification remains pending.',
        sources: [a, b].map(({ path: sourcePath, sha256 }) => ({ path: sourcePath, sha256 })) };
}

module.exports = { KIND, digest, hashBytes, snapshotDigest, buildDecision, verifyDecision, prepareArgoAdvice, verifySourceReceipts, gpuEvidenceSummary };
