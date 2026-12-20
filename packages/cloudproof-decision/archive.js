'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { seal, migrate, digest } = require('./contracts');
const { invalid, clone, hashBytes, safeRelativePath, sourceRef, provenance, assertNoSecrets } = require('./provenance');
const fleet = require('../cloudproof-product/fleet');
const demo = require('../cloudproof-ops/cpu-demo');

const RUN_ID = '20261122T114148Z-20e723';
const MANIFEST_SHA256 = '3adde53b88cf6bd2e32ba7672b3d3a5e21a19c940b5683dc0137a1b1681a3b04';
const PROTOCOL_SHA256 = '1e5fc108107a931e59f3be53b4d387fd24a5571185adf8cfacbee74e9e8d6c8b';
const ENVIRONMENT_ID = `archive:${RUN_ID}:cpu-stage`;
const SERVING_ENVIRONMENT_ID = `archive:${RUN_ID}:cpu-demo`;
const fact = (condition, message) => { if (!condition) invalid(message, 'archive-integrity'); };
const prefix = `cpu-demo-evidence/${RUN_ID}/`;

function jsonChanges(before, after, pointer = '') {
    if (JSON.stringify(before) === JSON.stringify(after)) return [];
    if (before && after && typeof before === 'object' && typeof after === 'object' && Array.isArray(before) === Array.isArray(after)) {
        return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort().flatMap(key => jsonChanges(before[key], after[key],
            `${pointer}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`));
    }
    return [{ path: pointer || '/', before: before === undefined ? null : clone(before), after: after === undefined ? null : clone(after) }];
}

function loadCheckoutArchive(root = path.resolve(__dirname, '../..')) {
    const base = path.join(root, 'cpu-demo-evidence', RUN_ID);
    const manifestBytes = fs.readFileSync(path.join(base, 'sha256-manifest.json'));
    fact(hashBytes(manifestBytes) === MANIFEST_SHA256, 'Pinned checkout archive manifest changed');
    const pinned = JSON.parse(manifestBytes);
    const refs = new Map();
    const read = relative => {
        safeRelativePath(relative);
        const bytes = fs.readFileSync(path.join(base, ...relative.split('/')));
        fact(pinned[relative] && hashBytes(bytes) === pinned[relative], `Checkout evidence changed: ${relative}`);
        refs.set(relative, sourceRef(prefix + relative, bytes));
        return JSON.parse(bytes);
    };
    const ref = (relative, observedAt) => {
        if (!refs.has(relative)) read(relative);
        return { ...refs.get(relative), ...(observedAt ? { observedAt } : {}) };
    };
    const protocol = read('protocol.json');
    fact(pinned['protocol.json'] === PROTOCOL_SHA256, 'Checkout protocol identity changed');
    const results = read('results.json');
    fact(results.success === true && results.selectedCandidate === 'limit-500m', 'Original checkout experiment is not a completed supported run');
    const baselineManifest = read('manifests/cpu-stage-api-baseline.json');
    const proposalInput = read('decisions/01-history-proposal.input.json');
    const proposal = read('decisions/01-history-proposal.json');
    const recomputed = demo.propose(proposalInput);
    fact(digest(recomputed) === digest(proposal), 'Original history proposal does not reproduce');
    const stageInput = read('decisions/after-limit-500m.input.json');
    const finalInput = read('decisions/final-before-sync.input.json');
    const servingDecisionInput = finalInput.decisionInput;
    const rawSnapshot = read('cpu-stage/history-3/snapshot.json');
    fact(digest(proposalInput.protocol) === digest(stageInput.protocol)
        && Object.entries(proposalInput.protocol).every(([key, value]) => digest(value) === digest(protocol[key])),
    'Effective protocol changed between retained decisions');

    function measurement(windowId) {
        const recordPath = `measurements/${windowId}/record.json`;
        const record = read(recordPath);
        fact(record.path === `measurements/${windowId}/raw.json`, 'Measurement record points to a different window');
        const raw = read(record.path);
        fact(record.sha256 === pinned[record.path] && digest(raw) === digest(record.measurement), 'Measurement receipt/raw content mismatch');
        demo.verifyMeasurement(record, protocol);
        fact(record.experimentFingerprint === proposal.experimentFingerprint, 'Measurement belongs to a different code/load experiment');
        const captured = read(record.snapshotPath);
        const api = captured.objects.deployments.items.find(item => item.metadata.name === 'api' && item.metadata.namespace === record.namespace);
        fact(api, 'Measurement workload identity is missing');
        const cpuLimitM = fleet.cpuM(record.resources.api.limits.cpu);
        const quota = raw.services.api.before.cpuMax.split(' ').map(Number);
        fact(quota[0] / quota[1] * 1000 === cpuLimitM && raw.services.api.before.cpuMax === raw.services.api.after.cpuMax,
            'Measurement CPU quota does not match the declared resource');
        return {
            id: windowId, windowId, candidateId: record.candidateId, environmentId: record.namespace === 'cpu-demo' ? SERVING_ENVIRONMENT_ID : ENVIRONMENT_ID,
            workloadId: 'checkout', namespace: record.namespace, workloadUid: api.metadata.uid,
            p99Ms: raw.p99Ms, errors: raw.errors, requestCount: raw.requests.length, successes: raw.successes,
            meanCpuM: raw.services.api.meanCpuM, throttledPeriodFraction: raw.services.api.throttledPeriodFraction,
            cpuLimitM, requestCpuM: fleet.cpuM(record.resources.api.requests.cpu),
            receivedAt: record.received.utc, received: clone(record.received),
            path: prefix + record.path, sha256: record.sha256, recordPath: prefix + recordPath,
            sourceVerified: true, experimentFingerprint: record.experimentFingerprint,
            manifestSpecDigest: record.candidateSpecDigest, candidateSpecDigest: record.candidateSpecDigest,
            load: clone(raw.load), services: clone(raw.services), resources: clone(record.resources),
            sourceRefs: [ref(recordPath, record.received.utc), ref(record.path, record.received.utc), ref(record.snapshotPath, captured.sealed.utc)],
            applicability: 'recorded-code-load-quota-and-host-only',
            uncertainty: { method: 'Recorded finite scheduled-arrival window; no calibrated future-production confidence.',
                samplingContractEstablished: false, populationSloVerified: false, nearBoundary: Math.abs(raw.p99Ms - protocol.latencyTargetMs) <= protocol.latencyTargetMs * .25 },
        };
    }

    const historyEvidence = ['history-1', 'history-2', 'history-3'].map(measurement);
    const measurements = ['limit-100m', 'limit-500m'].map(measurement);
    const postSync = measurement('post-sync-selected');
    const stageFleet = fleet.normalizeSnapshot(rawSnapshot, {
        clusterId: `checkout-demo-${RUN_ID}`, clusterName: 'Checkout CPU demo · retained Kubernetes observations',
        source: { kind: 'historical-study', label: 'Archived controlled checkout experiment · 22 Nov 2026', runId: RUN_ID,
            path: prefix + 'cpu-stage/history-3/snapshot.json', fileSha256: pinned['cpu-stage/history-3/snapshot.json'] }, originVerified: true,
    });
    const times = Object.values(rawSnapshot.receipts).flatMap(receipt => [Date.parse(receipt.requested.utc), Date.parse(receipt.received.utc)]);
    const workloads = stageFleet.workloads.map(workload => ({ ...workload, environmentId: ENVIRONMENT_ID,
        current: { cpuRequestM: workload.resources.requestCpuM, cpuLimitM: workload.resources.limitCpuM,
            memoryRequestBytes: workload.resources.requestMemoryBytes, memoryLimitBytes: workload.resources.limitMemoryBytes,
            replicas: workload.replicas, rollout: clone(workload.manifest.spec.strategy || {}) },
        telemetryState: workload.id === 'checkout' ? 'archived-measured-windows' : 'archived-service-counters',
    }));
    const legacySnapshot = migrate(stageFleet);
    const snapshot = seal('InfrastructureSnapshot', { ...legacySnapshot, environmentId: ENVIRONMENT_ID, workloads,
        collectionSkewMs: Math.max(...times) - Math.min(...times),
        pods: rawSnapshot.objects.allPods.items.map(pod => ({ id: pod.metadata.uid, name: pod.metadata.name,
            namespace: pod.metadata.namespace, nodeName: pod.spec.nodeName || null,
            ownerReferences: clone(pod.metadata.ownerReferences || []), phase: pod.status.phase || 'Unknown' })),
        provenance: provenance('archive', [ref('cpu-stage/history-3/snapshot.json', rawSnapshot.sealed.utc), ref('protocol.json', protocol.declaredAt.utc)],
            ['This disposable cluster was cleaned up; observations are historical, not a live connection.',
                'Current placement, long-term demand, production traffic and future statistical SLO safety are unverified.']),
        supportedObservations: ['archived-inventory', 'measured-cgroup-cpu', 'scheduled-arrival-latency', 'joined-request-trace'],
        unsupportedObservations: ['current-cluster-state', 'long-term-memory-demand', 'production-slo-guarantee', 'billing-savings'],
    });
    const workload = snapshot.workloads.find(item => item.id === 'checkout');
    fact(workload, 'Archived checkout workload mapping failed');
    const candidates = proposal.candidates.map(proposed => {
        const relative = `manifests/staging-${proposed.id}.json`;
        const manifest = read(relative);
        const observed = measurements.find(item => item.candidateId === proposed.id);
        fact(observed && digest(manifest.spec) === observed.manifestSpecDigest, 'Candidate differs from its measured manifest specification');
        const container = manifest.spec.template.spec.containers[0];
        const resources = { cpuRequestM: fleet.cpuM(container.resources.requests.cpu), cpuLimitM: fleet.cpuM(container.resources.limits.cpu),
            memoryRequestBytes: fleet.memoryBytes(container.resources.requests.memory), memoryLimitBytes: fleet.memoryBytes(container.resources.limits.memory),
            replicas: manifest.spec.replicas };
        fact(resources.cpuRequestM === 100 && resources.cpuLimitM === proposed.limitCpuM, 'Original CPU candidate resource identity changed');
        return seal('OptimizationCandidate', {
            id: proposed.id, environmentId: ENVIRONMENT_ID, workloadId: 'checkout', baseSnapshotDigest: snapshot.contentDigest,
            baselineManifest: clone(baselineManifest), manifest, manifestDigest: digest(manifest), manifestSha256: digest(manifest),
            candidateSpecDigest: digest(manifest.spec), changes: jsonChanges(baselineManifest, manifest), resources,
            requestCpuM: resources.cpuRequestM, cpuLimitM: resources.cpuLimitM, limitCpuM: resources.cpuLimitM,
            baselineLimitCpuM: 1000, replicas: resources.replicas, rollout: clone(manifest.spec.strategy),
            resourceEffects: { requestedCpuDeltaM: 0, limitCpuDeltaM: resources.cpuLimitM - 1000,
                schedulingReservationDeltaM: 0, billableCostDelta: null,
                statement: 'Only CPU limit changes. Requests and scheduler reservations stay unchanged; no billing saving is established.' },
            generation: { method: 'original-transparent-cpu-history-v1', baselineMeanCpuM: proposal.observedApiMeanCpuM,
                rule: proposed.id === 'limit-100m' ? proposal.rules.aggressive : proposal.rules.headroom,
                reason: proposed.reason },
            applicability: { mode: 'archive', scope: 'recorded-code-load-quota-and-host-only', experimentFingerprint: proposal.experimentFingerprint,
                codeHash: protocol.codeHash, image: protocol.image, rateRps: protocol.rateRps, workCpuMs: protocol.workCpuMs },
            sourceRefs: [ref(relative), ...historyEvidence.flatMap(item => item.sourceRefs)],
            provenance: provenance('archive', [ref(relative), ref('decisions/01-history-proposal.json', proposal.evaluation.utc)],
                ['Candidate generation is a hypothesis; measured latency, placement and rollout evidence are separate.']),
        });
    });

    const originalDecisions = results.decisions.map(({ name }) => {
        const inputPath = `decisions/${name}.input.json`;
        const advicePath = `decisions/${name}.json`;
        const receiptPath = `decisions/${name}.receipt.json`;
        const input = read(inputPath), advice = read(advicePath), receipt = read(receiptPath);
        fact(receipt.sha256 === pinned[advicePath] && receipt.inputSha256 === pinned[inputPath], 'Original decision receipt digest mismatch');
        const evaluation = input.evaluation || input.decisionInput?.evaluation;
        if (evaluation) fact(BigInt(evaluation.monotonicNs) <= BigInt(receipt.persisted.monotonicNs), 'Original decision persisted before its evaluation');
        const effectiveInput = input.decisionInput || input;
        for (const visible of [...(effectiveInput.history || []), ...(effectiveInput.results || [])]) {
            fact(evaluation && BigInt(visible.received.monotonicNs) <= BigInt(evaluation.monotonicNs), 'Future measurement entered a historical decision');
        }
        const actual = input.mode === 'propose' ? demo.propose(input) : input.mode === 'revise' ? demo.revise(input)
            : input.mode === 'bind' ? demo.bindDemo(input) : null;
        fact(actual && digest(actual) === digest(advice), `Original advice does not reproduce: ${name}`);
        return { id: `archive:${RUN_ID}:${name}`, name, input, advice, receipt,
            timestamp: receipt.persisted.utc, sourceRefs: [ref(inputPath), ref(advicePath, receipt.persisted.utc), ref(receiptPath, receipt.persisted.utc)] };
    });
    const rawOutcome = read('promotion/outcome.json');
    const completion = read('promotion/actual-completion.json');
    const servingSnapshot = read(rawOutcome.snapshotPath);
    const deployment = servingSnapshot.objects.deployments.items.find(item => item.metadata.name === 'api' && item.metadata.namespace === 'cpu-demo');
    fact(deployment && postSync.cpuLimitM === 500 && postSync.errors === 0, 'Original serving outcome identity differs');
    fact(rawOutcome.gitSha === finalInput.expected.revision && rawOutcome.manifestDigest === finalInput.expected.manifestDigest,
        'Applied revision/rendered intent differs from the original advisory decision');
    fact(digest(servingDecisionInput.candidate.spec) === candidates.find(item => item.id === 'limit-500m').candidateSpecDigest,
        'Historical stage/serving specification mapping is not identical');
    const outcomeRefs = [ref('promotion/outcome.json', rawOutcome.completionReceived.utc), ref('promotion/actual-completion.json', completion.received.utc),
        ref(rawOutcome.snapshotPath, servingSnapshot.sealed.utc), ...postSync.sourceRefs];
    const mapping = { fromEnvironmentId: ENVIRONMENT_ID, toEnvironmentId: SERVING_ENVIRONMENT_ID,
        experimentFingerprint: proposal.experimentFingerprint, candidateSpecDigest: digest(servingDecisionInput.candidate.spec),
        sourceRefs: [ref('decisions/final-before-sync.input.json'), ...outcomeRefs], sourceVerified: true,
        applicability: 'Explicit original staged-to-serving experiment only; not permission to reuse evidence in another environment.' };
    const outcome = seal('DeploymentOutcome', {
        id: `archive:${RUN_ID}:deployment-outcome`, environmentId: SERVING_ENVIRONMENT_ID, workloadId: 'checkout',
        decisionId: `archive:${RUN_ID}:final-before-sync`, originalDecisionId: `archive:${RUN_ID}:final-before-sync`,
        candidateId: 'limit-500m', appliedRevision: rawOutcome.gitSha, gitSha: rawOutcome.gitSha,
        manifestDigest: rawOutcome.manifestDigest, candidateSpecDigest: mapping.candidateSpecDigest,
        observedAt: rawOutcome.completionReceived.utc, snapshot: servingSnapshot, postSync, historicalMapping: mapping,
        availability: { desiredReplicas: deployment.spec.replicas, readyReplicas: deployment.status.readyReplicas || 0,
            updatedReplicas: deployment.status.updatedReplicas || 0, availableReplicas: deployment.status.availableReplicas || 0 },
        sync: { requestedAt: rawOutcome.syncRequested.utc, completionReceivedAt: rawOutcome.completionReceived.utc,
            deadlineAt: rawOutcome.deadline.utc, status: rawOutcome.application.status.operationState.phase,
            health: rawOutcome.application.status.health.status },
        resourceAllocation: { requestCpuM: 100, baselineLimitCpuM: 1000, appliedLimitCpuM: 500,
            requestDeltaCpuM: 0, measuredCpuDemandM: postSync.meanCpuM, billingDelta: null },
        sourceRefs: outcomeRefs, missingEvidence: ['Longer-term production behavior is not observed.', 'Cloud billing effects are not measured.'],
        provenance: provenance('archive', outcomeRefs, ['Recorded operator-controlled local Argo deployment; no new deployment was executed.']),
        automaticSync: false, productionApproval: false,
    });
    const graph = read('change-graph.json');
    fact(digest(graph) === digest(proposal.changeGraph), 'Graph differs from the original trace-backed proposal');
    const timeline = read('timeline.json');
    const archive = {
        kind: 'cloudproof.checkout-archive', schemaVersion: 1, id: `archive:${RUN_ID}`, runId: RUN_ID,
        environmentId: ENVIRONMENT_ID, servingEnvironmentId: SERVING_ENVIRONMENT_ID, snapshot, workloadId: 'checkout', workload,
        baselineManifest, history: { baselineMeanCpuM: proposal.observedApiMeanCpuM, baselineLimitCpuM: 1000, requestCpuM: 100,
            historyEvidence, records: clone(proposalInput.history), scope: 'Three original eight-second baseline windows; no long-term demand distribution.' },
        candidates, measurements, graph, originalDecisions, outcome, timeline, protocol,
        rawSnapshot, placementInput: stageInput, servingDecisionInput, historicalMapping: mapping,
        sourceRefs: [...refs.values()],
        provenance: provenance('archive', [...refs.values()], ['Retained controlled Kubernetes experiment, not live production.',
            'The 500m selection reproduces the original single-window advisory rule; it does not establish general future SLO safety.']),
        integrity: { pinnedManifestSha256: MANIFEST_SHA256, protocolSha256: PROTOCOL_SHA256,
            verifiedConsumedFiles: refs.size, originalDecisionsUnchanged: true, sourceVerified: true },
    };
    assertNoSecrets(archive);
    archive.contentDigest = digest(archive);
    return archive;
}

module.exports = { RUN_ID, MANIFEST_SHA256, PROTOCOL_SHA256, ENVIRONMENT_ID, SERVING_ENVIRONMENT_ID, loadCheckoutArchive, jsonChanges };
