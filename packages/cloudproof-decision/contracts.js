'use strict';

const { invalid, digest, clone, assertNoSecrets, provenance } = require('./provenance');
const SCHEMAS = Object.freeze({
    InfrastructureSnapshot: 'cloudproof.infrastructure-snapshot',
    OptimizationCandidate: 'cloudproof.optimization-candidate',
    DependencyGraph: 'cloudproof.dependency-graph',
    VerificationProbe: 'cloudproof.verification-probe',
    VerificationDecision: 'cloudproof.verification-decision',
    DeploymentOutcome: 'cloudproof.deployment-outcome',
});
const SHA = /^[a-f0-9]{64}$/;
const VERDICTS = Object.freeze(['Pass', 'Fail', 'Inconclusive', 'Unsupported']);
const ADVICE = Object.freeze(['Supported', 'Rejected', 'Conditional', 'Inconclusive']);
const fact = (condition, message) => { if (!condition) invalid(message); };
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const string = value => typeof value === 'string' && value.length > 0;
const finite = value => typeof value === 'number' && Number.isFinite(value);
const timestamp = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)
    && Number.isFinite(Date.parse(value));

function payloadOf(record) {
    const payload = clone(record);
    delete payload.contentDigest;
    if (record.entityType === 'InfrastructureSnapshot') delete payload.digest;
    return payload;
}

function checkManifest(manifest) {
    fact(manifest?.kind === 'Deployment' && manifest.apiVersion === 'apps/v1' && object(manifest.spec), 'Candidate requires an exact apps/v1 Deployment');
    fact(string(manifest.metadata?.name) && string(manifest.metadata?.namespace), 'Candidate manifest namespace/name required');
    fact(Number.isInteger(manifest.spec.replicas) && manifest.spec.replicas >= 1, 'Replica count must be a positive integer');
    const containers = manifest.spec.template?.spec?.containers;
    fact(Array.isArray(containers) && containers.length > 0, 'Candidate manifest containers required');
    const cpu = value => {
        const match = /^(\d+(?:\.\d+)?)(m)?$/.exec(String(value));
        fact(match, 'CPU request/limit is not a supported quantity');
        return Number(match[1]) * (match[2] ? 1 : 1000);
    };
    for (const container of containers) {
        const request = cpu(container.resources?.requests?.cpu);
        const limit = cpu(container.resources?.limits?.cpu);
        fact(request > 0 && limit >= request, 'CPU request must be positive and no greater than CPU limit');
    }
    const strategy = manifest.spec.strategy;
    if (strategy?.type === 'RollingUpdate' || strategy?.rollingUpdate) {
        const value = x => typeof x === 'string' && /^\d+%$/.test(x) ? Number(x.slice(0, -1)) : x;
        const surge = value(strategy.rollingUpdate?.maxSurge ?? '25%');
        const unavailable = value(strategy.rollingUpdate?.maxUnavailable ?? '25%');
        fact(finite(surge) && surge >= 0 && finite(unavailable) && unavailable >= 0 && surge + unavailable > 0,
            'Rolling update must permit progress with supported nonnegative bounds');
    }
}

function validate(type, record) {
    fact(Object.hasOwn(SCHEMAS, type), 'Unknown domain entity type');
    fact(object(record) && record.kind === SCHEMAS[type] && record.entityType === type && record.schemaVersion === 1, 'Unsupported entity schema; use an explicit migration');
    fact(string(record.id) && record.id.length <= 500, 'Entity identity is required');
    assertNoSecrets(record);
    fact(object(record.provenance) && ['archive', 'import', 'connected', 'fixture', 'unavailable'].includes(record.provenance.mode)
        && Array.isArray(record.provenance.sourceRefs), 'Versioned provenance required');
    if (record.environmentId !== undefined) fact(string(record.environmentId), 'Invalid environment identity');
    for (const ref of record.provenance.sourceRefs) {
        fact(object(ref), 'Invalid source reference');
        if (ref.sha256 !== undefined) fact(SHA.test(ref.sha256), 'Invalid source checksum');
        if (ref.observedAt !== undefined) fact(timestamp(ref.observedAt), 'Invalid source timestamp');
    }
    if (type === 'InfrastructureSnapshot') {
        fact(string(record.environmentId) && timestamp(record.observedAt), 'Snapshot environment and observation time required');
        fact(Array.isArray(record.nodes) && Array.isArray(record.workloads), 'Snapshot node/workload lists required');
        fact(new Set(record.nodes.map(node => node.id)).size === record.nodes.length, 'Duplicate node identities');
        fact(new Set(record.workloads.map(workload => workload.id)).size === record.workloads.length, 'Duplicate workload identities');
        for (const workload of record.workloads) {
            fact(string(workload.id) && string(workload.name) && string(workload.namespace), 'Workload identity is incomplete');
            if (workload.replicas !== undefined) fact(Number.isInteger(workload.replicas) && workload.replicas >= 0, 'Invalid observed replica count');
        }
        if (record.collectionSkewMs !== undefined && record.collectionSkewMs !== null) fact(finite(record.collectionSkewMs) && record.collectionSkewMs >= 0, 'Invalid collection skew');
    }
    if (type === 'OptimizationCandidate') {
        fact(string(record.environmentId) && string(record.workloadId), 'Candidate environment/workload required');
        fact(Array.isArray(record.changes), 'Candidate must declare its allowed manifest changes');
        checkManifest(record.manifest);
        const resources = record.resources;
        fact(object(resources) && finite(resources.cpuRequestM) && finite(resources.cpuLimitM)
            && resources.cpuRequestM > 0 && resources.cpuLimitM >= resources.cpuRequestM, 'Candidate request/limit resource accounting is invalid');
        fact(Number.isInteger(resources.replicas) && resources.replicas >= 1 && resources.replicas === record.manifest.spec.replicas, 'Candidate replica count differs from its manifest');
        if (resources.memoryRequestBytes !== undefined && resources.memoryRequestBytes !== null) fact(finite(resources.memoryRequestBytes) && resources.memoryRequestBytes >= 0, 'Invalid candidate memory request');
        if (resources.memoryLimitBytes !== undefined && resources.memoryLimitBytes !== null) fact(finite(resources.memoryLimitBytes)
            && resources.memoryLimitBytes >= (resources.memoryRequestBytes || 0), 'Candidate memory limit is below its request');
        const cpuM = value => String(value).endsWith('m') ? Number(String(value).slice(0, -1)) : Number(value) * 1000;
        const containers = record.manifest.spec.template.spec.containers;
        fact(Math.abs(containers.reduce((sum, c) => sum + cpuM(c.resources.requests.cpu), 0) - resources.cpuRequestM) < 1e-7,
            'Candidate CPU request differs from exact manifest');
        fact(Math.abs(containers.reduce((sum, c) => sum + cpuM(c.resources.limits.cpu), 0) - resources.cpuLimitM) < 1e-7,
            'Candidate CPU limit differs from exact manifest');
        const memory = value => {
            const match = /^(\d+(?:\.\d+)?)(Ki|Mi|Gi|Ti|K|M|G|T)?$/.exec(String(value));
            fact(match, 'Candidate manifest memory quantity is unsupported');
            return Number(match[1]) * ({ Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4,
                K: 1000, M: 1000 ** 2, G: 1000 ** 3, T: 1000 ** 4 }[match[2]] || 1);
        };
        if (resources.memoryRequestBytes !== undefined && resources.memoryRequestBytes !== null) fact(
            containers.reduce((sum, c) => sum + memory(c.resources.requests.memory), 0) === resources.memoryRequestBytes,
            'Candidate memory request differs from exact manifest');
        if (resources.memoryLimitBytes !== undefined && resources.memoryLimitBytes !== null) fact(
            containers.reduce((sum, c) => sum + memory(c.resources.limits.memory), 0) === resources.memoryLimitBytes,
            'Candidate memory limit differs from exact manifest');
        if (record.manifestDigest !== undefined) fact(record.manifestDigest === digest(record.manifest), 'Candidate manifest digest differs');
        if (record.baseSnapshotDigest !== undefined) fact(SHA.test(record.baseSnapshotDigest), 'Candidate base snapshot digest is invalid');
    }
    if (type === 'DependencyGraph') {
        fact(Array.isArray(record.nodes) && Array.isArray(record.edges), 'Graph nodes and edges required');
        const ids = new Set(record.nodes.map(node => node.id));
        fact(ids.size === record.nodes.length && [...ids].every(string), 'Graph node IDs must be unique');
        for (const edge of record.edges) {
            fact(ids.has(edge.from) && ids.has(edge.to), 'Graph edge references a missing node');
            fact(string(edge.relation || edge.type || edge.kind), 'Graph relation type required');
            fact(edge.source || edge.provenance || Array.isArray(edge.sourceRefs), 'Graph edge source must be explicit');
            if (edge.confidence !== undefined && edge.confidence !== null) fact(finite(edge.confidence) && edge.confidence >= 0 && edge.confidence <= 1, 'Invalid graph confidence');
        }
    }
    if (type === 'VerificationProbe') {
        fact(string(record.probeType || record.type) && Array.isArray(record.preconditions), 'Probe type and preconditions required');
        const selected = record.selectedAt || record.startAt || record.startedAt;
        const receipt = record.receiptAt || record.receivedAt;
        const reveal = record.revealAt || record.revealedAt;
        if (selected !== undefined) fact(timestamp(selected), 'Invalid probe selection time');
        if (receipt !== undefined) fact(timestamp(receipt) && selected && Date.parse(receipt) >= Date.parse(selected), 'Probe receipt precedes selection');
        if (reveal !== undefined) fact(timestamp(reveal) && receipt && Date.parse(reveal) >= Date.parse(receipt), 'Probe reveal precedes receipt');
        if (record.measuredElapsedSeconds !== undefined && record.measuredElapsedSeconds !== null) fact(finite(record.measuredElapsedSeconds) && record.measuredElapsedSeconds >= 0, 'Invalid measured probe elapsed time');
    }
    if (type === 'VerificationDecision') {
        fact(string(record.candidateId) || object(record.candidate), 'Decision candidate identity required');
        fact(ADVICE.includes(record.overall || record.status), 'Unknown scoped advice classification');
        fact(object(record.verdicts), 'Independent objective verdicts required');
        for (const verdict of Object.values(record.verdicts)) fact(VERDICTS.includes(typeof verdict === 'string' ? verdict : verdict?.status), 'Invalid objective verdict');
        fact(Array.isArray(record.missingEvidence), 'Decision missing-evidence list required');
        fact(record.productionApproval !== true && record.automaticSync !== true, 'Product decisions cannot authorize deployment');
    }
    if (type === 'DeploymentOutcome') {
        fact(string(record.decisionId || record.originalDecisionId), 'Outcome requires an original decision identity');
        if (record.appliedRevision !== undefined && record.appliedRevision !== null) fact(/^[a-f0-9]{40}$/.test(record.appliedRevision), 'Applied revision must be a full recorded Git SHA');
        fact(Array.isArray(record.missingEvidence), 'Outcome missing-evidence list required');
    }
    fact(SHA.test(record.contentDigest || ''), 'Entity content digest required');
    fact(record.contentDigest === digest(payloadOf(record)), 'Entity digest mismatch');
    if (type === 'InfrastructureSnapshot') fact(record.digest === record.contentDigest, 'Snapshot digest alias mismatch');
    return record;
}

function seal(type, payload) {
    fact(Object.hasOwn(SCHEMAS, type) && object(payload), 'Unknown domain type or invalid payload');
    const result = clone(payload);
    delete result.contentDigest;
    if (type === 'InfrastructureSnapshot') delete result.digest;
    Object.assign(result, { kind: SCHEMAS[type], schemaVersion: 1, entityType: type });
    if (!result.provenance) result.provenance = provenance('unavailable', [], ['Source provenance was not supplied.']);
    if (!result.id) result.id = `${SCHEMAS[type]}:${digest(result).slice(0, 24)}`;
    result.contentDigest = digest(payloadOf(result));
    if (type === 'InfrastructureSnapshot') result.digest = result.contentDigest;
    return validate(type, result);
}

function verify(record) {
    try { validate(record?.entityType, record); return true; } catch { return false; }
}

function migrate(record, options = {}) {
    fact(object(record), 'Historical artifact must be an object');
    if (Object.values(SCHEMAS).includes(record.kind)) return clone(validate(record.entityType, record));
    if (record.kind === 'cloudproof.fleet-snapshot' && record.schemaVersion === 1 && (!options.type || options.type === 'InfrastructureSnapshot')) {
        const value = clone(record);
        const sourceMode = value.source?.kind === 'historical-study' ? 'archive'
            : value.source?.kind === 'live-kubernetes' ? 'connected' : 'import';
        const oldDigest = value.digest;
        delete value.digest;
        value.environmentId = value.environmentId || value.clusters?.[0]?.id;
        value.provenance = provenance(sourceMode, value.source?.path && value.source?.fileSha256
            ? [{ path: value.source.path, sha256: value.source.fileSha256, observedAt: value.observedAt }] : [],
        ['Non-destructive shape migration; origin trust is unchanged from the imported artifact.']);
        value.migration = { fromKind: record.kind, fromSchemaVersion: 1, sourceDigest: digest(record), originalDigest: oldDigest || null };
        return seal('InfrastructureSnapshot', value);
    }
    invalid('No registered non-destructive migration exists for this artifact', 'unsupported-schema');
}

module.exports = { SCHEMAS, VERDICTS, ADVICE, seal, validate, verify, migrate, digest, assertNoSecrets, checkManifest };
