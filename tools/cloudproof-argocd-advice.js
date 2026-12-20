#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { analyzeFile } = require('./cloudproof-promotion-advice');
const { requireFact } = require('../packages/cloudproof-ops/cpu-rollout-replay');

function stable(value) {
    return Array.isArray(value) ? value.map(stable) : value && typeof value === 'object'
        ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])])) : value;
}
function digest(value) { return crypto.createHash('sha256').update(JSON.stringify(stable(value))).digest('hex'); }
function deploymentIntent(manifest, namespace) {
    requireFact(manifest?.apiVersion === 'apps/v1' && manifest.kind === 'Deployment', 'Argo must render one apps/v1 Deployment');
    requireFact(manifest.metadata?.name === 'api' && manifest.spec, 'Expected api Deployment');
    requireFact(!manifest.metadata.namespace || manifest.metadata.namespace === namespace, 'Rendered namespace mismatch', 'digest-mismatch');
    return { apiVersion: manifest.apiVersion, kind: manifest.kind,
        metadata: { name: manifest.metadata.name, namespace,
            ...(manifest.metadata.labels ? { labels: manifest.metadata.labels } : {}),
            ...(manifest.metadata.annotations ? { annotations: manifest.metadata.annotations } : {}) }, spec: manifest.spec };
}
function bindAdvisory({ expected, application, rendered, advice }) {
    requireFact(/^[a-f0-9]{40}$/.test(expected?.revision), 'Candidate must be a full Git commit SHA', 'revision-mismatch');
    requireFact(application?.metadata?.name === expected.application && application.metadata.uid === expected.applicationUid, 'Application identity mismatch', 'revision-mismatch');
    requireFact(application.spec.source.targetRevision === expected.revision && rendered.revision === expected.revision,
        'Rendered, expected and Application revisions must agree', 'revision-mismatch');
    requireFact(application.spec.source.repoURL === expected.repoURL && application.spec.destination.namespace === expected.namespace
        && application.spec.destination.server === 'https://kubernetes.default.svc', 'Repository or destination mismatch', 'revision-mismatch');
    requireFact(!application.spec.syncPolicy?.automated, 'Lab requires manual sync');
    const intent = deploymentIntent(rendered.deployment, expected.namespace);
    const manifestDigest = digest(intent);
    requireFact(manifestDigest === expected.manifestDigest, 'Rendered manifest digest mismatch', 'digest-mismatch');
    requireFact(advice?.advisoryOnly && ['conditional', 'blocked'].includes(advice.recommendation?.status), 'Expected advisory Conditional or Blocked verdict');
    return { kind: 'cloudproof.argocd-advisory-sync', schemaVersion: 1, advisoryOnly: true,
        application: expected.application, applicationUid: expected.applicationUid, namespace: expected.namespace,
        repoURL: expected.repoURL, gitSha: expected.revision, manifestDigest,
        digestDefinition: 'SHA-256 of sorted compact JSON of full rendered Deployment intent, resolving destination namespace; live comparison projects these same declared fields and excludes only server-added defaults/tracking fields.',
        evidenceReceipt: advice.asOf, recommendationTimestamp: advice.evaluation,
        verdict: advice.recommendation.status, recommendation: advice.recommendation,
        syncRequest: { application: expected.application, revision: expected.revision, async: true, prune: false },
        intent, advice };
}
function projectLike(actual, template) {
    if (Array.isArray(template)) {
        requireFact(Array.isArray(actual) && actual.length === template.length, 'Applied manifest array differs', 'digest-mismatch');
        return template.map((value, index) => projectLike(actual[index], value));
    }
    if (template && typeof template === 'object') {
        requireFact(actual && typeof actual === 'object', 'Applied manifest object missing', 'digest-mismatch');
        return Object.fromEntries(Object.keys(template).map(key => [key, projectLike(actual[key], template[key])]));
    }
    requireFact(actual === template, 'Applied manifest field differs', 'digest-mismatch');
    return actual;
}
function inspectApplication(binding, application, deployment) {
    requireFact(application.metadata.uid === binding.applicationUid && application.spec.source.targetRevision === binding.gitSha,
        'Applied Application identity/revision mismatch', 'revision-mismatch');
    const state = application.status?.operationState;
    requireFact(application.status?.sync?.revision === binding.gitSha && state?.syncResult?.revision === binding.gitSha,
        'Argo did not report applying the pinned SHA', 'revision-mismatch');
    const resource = state.syncResult.resources?.find(r => r.kind === 'Deployment' && r.name === 'api' && r.namespace === binding.namespace);
    requireFact(resource?.status === 'Synced', 'Argo has not reported manifest application');
    const projected = projectLike(deployment, binding.intent);
    requireFact(digest(projected) === binding.manifestDigest, 'Applied Deployment digest mismatch', 'digest-mismatch');
    const tracking = deployment.metadata.annotations?.['argocd.argoproj.io/tracking-id'];
    requireFact(tracking === `${binding.application}:apps/Deployment:${binding.namespace}/api`
        || deployment.metadata.labels?.['app.kubernetes.io/instance'] === binding.application, 'Missing Argo ownership tracking');
    return { manifestApplied: true, appliedGitSha: state.syncResult.revision, appliedManifestDigest: digest(projected),
        resourceStatus: resource.status, operationPhase: state.phase,
        argoSyncStatus: application.status.sync.status, argoHealth: application.status.health?.status || null,
        deploymentUid: deployment.metadata.uid, availableReplicas: deployment.status?.availableReplicas || 0,
        updatedReplicas: deployment.status?.updatedReplicas || 0,
        workloadComplete: ['updatedReplicas', 'readyReplicas', 'availableReplicas', 'replicas'].every(key => deployment.status?.[key] === binding.intent.spec.replicas) };
}
function analyzeBindingFile(filename) {
    const data = JSON.parse(fs.readFileSync(filename, 'utf8'));
    requireFact(data.promotionInput === 'input.json', 'Use the sibling pre-sync promotion input');
    const promotion = JSON.parse(fs.readFileSync(path.join(path.dirname(filename), data.promotionInput), 'utf8'));
    requireFact(digest(deploymentIntent(promotion.candidate, data.expected.namespace)) === data.expected.manifestDigest,
        'CloudProof input differs from Argo rendered manifest', 'digest-mismatch');
    return bindAdvisory({ ...data, advice: analyzeFile(path.join(path.dirname(filename), data.promotionInput)) });
}
if (require.main === module) {
    try { console.log(JSON.stringify(analyzeBindingFile(path.resolve(process.argv[2])), null, 2)); }
    catch (error) { console.error(JSON.stringify({ status: 'inconclusive', code: error.code || 'invalid-input', message: error.message })); process.exitCode = 2; }
}
module.exports = { digest, deploymentIntent, bindAdvisory, projectLike, inspectApplication, analyzeBindingFile };
