'use strict';

const { seal, validate, verify, digest } = require('./contracts');
const { cpuM, memoryBytes } = require('../cloudproof-product/fleet');
const copy = value => JSON.parse(JSON.stringify(value));

function reconcileOutcome({ decision, outcome, candidate = null, historicalMapping = null } = {}) {
    validate('VerificationDecision', decision);
    if (!verify(decision)) throw Object.assign(Error('Decision digest mismatch'), { code: 'evidence-mismatch' });
    if (!outcome || typeof outcome !== 'object') throw new TypeError('An observed deployment outcome is required');
    validate('DeploymentOutcome', outcome);
    if (outcome.candidateId && outcome.candidateId !== decision.candidateId) throw Object.assign(Error('Outcome candidate differs from decision'), { code: 'evidence-mismatch' });
    const mapped = historicalMapping && historicalMapping.sourceVerified === true
        && historicalMapping.fromEnvironmentId === decision.environmentId && historicalMapping.toEnvironmentId === outcome.environmentId
        && historicalMapping.candidateSpecDigest === decision.candidateSpecDigest && outcome.candidateSpecDigest === decision.candidateSpecDigest
        && historicalMapping.experimentFingerprint === decision.experimentFingerprint && decision.experimentFingerprint;
    if (outcome.environmentId !== decision.environmentId && !mapped) throw Object.assign(Error('Outcome crosses environment identity without a verified archived experiment mapping'), { code: 'cross-environment-evidence' });
    const historicalComparison = Boolean(mapped);
    if (outcome.decisionId !== decision.id && !historicalComparison) throw Object.assign(Error('Outcome is not bound to the original decision identity'), { code: 'evidence-mismatch' });
    const missingEvidence = [...(outcome.missingEvidence || [])], comparisons = [], mismatches = [];
    const add = (objective, expected, observed, mismatch, statement) => {
        const row = { objective, expected, observed, mismatch, statement };
        comparisons.push(row); if (mismatch === true) mismatches.push(row);
    };
    const expectedRevision = decision.candidateRevision || decision.expectedAppliedRevision;
    const actualRevision = outcome.appliedRevision || outcome.gitSha;
    if (actualRevision && expectedRevision) add('applied-revision', expectedRevision, actualRevision, expectedRevision !== actualRevision, 'Candidate deployment revision is separate from product implementation revision.');
    else if (!actualRevision) missingEvidence.push('Exact applied candidate revision is missing.');
    else missingEvidence.push('The new advisory decision does not independently verify a candidate Git commit; retained applied revision is shown without claiming a new deployment.');
    const measured = outcome.measurement || outcome.postSyncMeasurement || outcome.postSync || outcome.performance;
    if (measured && Number.isFinite(measured.p99Ms) && measured.p99Ms >= 0 && Number.isInteger(measured.errors) && measured.errors >= 0) {
        const target = decision.verdicts.latency.targetMs;
        add('latency', { recordedStagingP99Ms: decision.verdicts.latency.observedP99Ms ?? null, targetMs: target ?? null },
            { p99Ms: measured.p99Ms, receivedAt: measured.receivedAt || measured.received?.utc || null },
            Number.isFinite(target) ? measured.p99Ms > target : null,
            'Matched post-deployment measurement; numeric change is descriptive, not a causal effect estimate.');
        add('errors', { maxErrors: decision.verdicts.errors.targetErrors ?? 0 }, { errors: measured.errors }, measured.errors > (decision.verdicts.errors.targetErrors ?? 0), 'Observed errors are independent of rollout readiness.');
    } else missingEvidence.push('Post-deployment application latency/error measurement is missing.');
    let resources = outcome.resources || outcome.resourceAllocation;
    const measuredResources = measured?.resources?.[candidate?.manifest?.spec?.template?.spec?.containers?.[0]?.name || 'api'];
    if (!outcome.resources && measuredResources?.requests?.cpu && measuredResources?.limits?.cpu) resources = {
        cpuRequestM: cpuM(measuredResources.requests.cpu), cpuLimitM: cpuM(measuredResources.limits.cpu),
        memoryRequestBytes: memoryBytes(measuredResources.requests.memory), memoryLimitBytes: memoryBytes(measuredResources.limits.memory),
        replicas: outcome.availability?.desiredReplicas ?? decision.resources?.replicas ?? null };
    else if (!outcome.resources && outcome.resourceAllocation?.appliedLimitCpuM !== undefined) resources = {
        cpuRequestM: outcome.resourceAllocation.requestCpuM, cpuLimitM: outcome.resourceAllocation.appliedLimitCpuM,
        replicas: outcome.availability?.desiredReplicas };
    const expectedResources = candidate?.resources || decision.resources;
    if (resources && expectedResources) {
        const differences = Object.keys(expectedResources).filter(key => resources[key] !== undefined && resources[key] !== expectedResources[key]);
        add('resources', copy(expectedResources), copy(resources), differences.length > 0, differences.length ? `Observed resource fields differ: ${differences.join(', ')}` : 'Compared only resource fields supplied by the outcome; limits and requests remain distinct.');
        if (Object.keys(expectedResources).some(key => resources[key] === undefined)) missingEvidence.push('Some expected resource fields lack post-deployment observations.');
    } else missingEvidence.push('Observed post-deployment resource requests/limits are missing.');
    const available = outcome.availableReplicas ?? outcome.rollout?.availableReplicas ?? outcome.availability?.availableReplicas;
    const minimum = decision.verdicts.rollout.minimumAvailable;
    if (Number.isInteger(available)) add('availability', minimum ?? null, available, Number.isInteger(minimum) ? available < minimum : null, 'Observed ready/available replicas are distinct from request performance.');
    else missingEvidence.push('Post-deployment replica availability is missing.');
    const observedPods = outcome.snapshot?.objects?.pods?.items || [];
    const nodeNames = outcome.nodeNames || outcome.placement?.nodeNames || [...new Set(observedPods
        .filter(pod => pod.metadata?.namespace === 'cpu-demo' && pod.metadata?.labels?.app === 'api' && pod.spec?.nodeName).map(pod => pod.spec.nodeName))];
    const eligible = decision.verdicts.placement.nodes?.map(node => node.node);
    if (Array.isArray(nodeNames) && nodeNames.length && Array.isArray(eligible)) add('placement', eligible, nodeNames, nodeNames.some(node => !eligible.includes(node)), 'Compare captured scheduling scope; archived serving mapping does not reserve or validate current capacity.');
    else missingEvidence.push('Matched actual node placement is missing.');
    if (historicalComparison) missingEvidence.push('This is reconciliation with the original archived deployment, not an outcome caused by the new product advisory.');
    return seal('DeploymentOutcome', { id: `outcome:${digest({ decisionId: decision.id, outcome, comparisons }).slice(0, 32)}`,
        decisionId: decision.id, originalDecisionId: outcome.decisionId || null, candidateId: decision.candidateId,
        environmentId: outcome.environmentId, sourceEnvironmentId: decision.environmentId, appliedRevision: actualRevision || null,
        manifestDigest: outcome.manifestDigest || null, observedAt: outcome.observedAt || measured?.receivedAt || outcome.completionReceived?.utc || null,
        comparisons, mismatches, missingEvidence: [...new Set(missingEvidence)],
        status: mismatches.length ? 'observed-mismatch' : missingEvidence.length ? 'partial-observation' : 'observations-match',
        historicalComparison, historicalMapping: historicalComparison ? copy(historicalMapping) : null,
        predictionScope: decision.statement, rollout: outcome.rollout || null, measurement: measured || null,
        automaticRetraining: false, automaticSync: false,
        provenance: outcome.provenance || { mode: 'import', sourceRefs: outcome.sourceRefs || [], limitations: ['Operator-supplied outcome; origin authenticity is not an external signature.'] } });
}

module.exports = { reconcileOutcome };
