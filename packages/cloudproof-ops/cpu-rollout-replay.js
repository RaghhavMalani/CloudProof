'use strict';

// A deliberately narrow CPU-request model for the Step 1 gated rollout lab.
// No filesystem access, Kubernetes calls, timing inference, or GPU semantics.
const KIND = 'cloudproof.cpu-rollout-replay';
const GATE = 'cloudproof.io/controlled-interleaving';
const LABEL = 'controlled CPU interleavings on real Kubernetes';
const SCOPE = 'CPU fixture replay only. GPU behavior, production race frequency, and live GitOps promotion validation remain separate experiments.';

class ReplayError extends Error {
    constructor(code, message) { super(message); this.code = code; }
}
function requireFact(ok, message, code = 'unsupported-input') {
    if (!ok) throw new ReplayError(code, message);
}
function equal(a, b) {
    const stable = (v) => Array.isArray(v) ? v.map(stable) : v && typeof v === 'object'
        ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable(v[k])])) : v;
    return JSON.stringify(stable(a)) === JSON.stringify(stable(b));
}
function cpuM(value) {
    const match = /^(\d+(?:\.\d+)?)(m|u|n)?$/.exec(String(value));
    requireFact(match, `Unsupported CPU quantity: ${value}`);
    const result = Number(match[1]) * ({ m: 1, u: 0.001, n: 0.000001 }[match[2]] ?? 1000);
    requireFact(Number.isSafeInteger(result) && result >= 0, `CPU must resolve to whole, safe mCPU: ${value}`);
    return result;
}
function podCpu(spec) {
    requireFact(spec && Array.isArray(spec.containers) && spec.containers.length > 0, 'Missing pod containers');
    requireFact(!spec.initContainers?.length && !spec.overhead && !spec.resources, 'Init containers, overhead and pod-level resources are outside this fixture');
    let total = 0;
    for (const container of spec.containers) {
        const resources = container.resources || {};
        requireFact(Object.keys({ ...resources.requests, ...resources.limits }).every((k) => ['cpu', 'memory'].includes(k)), 'Extended resources/GPU are outside this CPU fixture');
        total += cpuM(resources.requests?.cpu ?? '0');
    }
    requireFact(Number.isSafeInteger(total), 'CPU request total overflow');
    return total;
}
function isReady(pod) {
    return pod.status?.conditions?.some((c) => c.type === 'Ready' && c.status === 'True') === true;
}
function active(pod) { return !['Succeeded', 'Failed'].includes(pod.status?.phase); }
function owns(object, uid, kind) {
    return object.metadata?.ownerReferences?.some((r) => r.uid === uid && r.kind === kind && r.controller === true);
}
function list(snapshot, name) {
    requireFact(Array.isArray(snapshot?.[name]?.items), `Missing ${name} List`, 'missing-evidence');
    return snapshot[name].items;
}
function deployment(snapshot) {
    const items = list(snapshot, 'deployments');
    requireFact(items.length === 1 && items[0].metadata?.name === 'api', 'Expected exactly one api Deployment');
    return items[0];
}
function strategy(dep) {
    requireFact(dep.kind === 'Deployment' && dep.spec?.replicas === 4 && dep.spec.strategy?.type === 'RollingUpdate'
        && equal(dep.spec.strategy.rollingUpdate, { maxSurge: 0, maxUnavailable: 1 }), 'CPU fixture requires four replicas, maxSurge=0, maxUnavailable=1');
}
function workload(spec, gated, requestCpuM = 600) {
    requireFact(podCpu(spec) === requestCpuM && spec.containers.length === 1 && spec.containers[0].name === 'pause', `Workload must be the single-container ${requestCpuM} mCPU pause fixture`);
    requireFact(equal(spec.nodeSelector, { 'cloudproof.io/rollout-slot': 'eligible' }), 'Expected the single eligible-worker selector');
    requireFact(!spec.nodeName && !spec.affinity && !spec.topologySpreadConstraints?.length
        && !spec.priorityClassName && (spec.priority ?? 0) === 0
        && (!spec.schedulerName || spec.schedulerName === 'default-scheduler'), 'Additional placement/priority constraints are outside this fixture');
    requireFact(gated ? equal(spec.schedulingGates, [{ name: GATE }]) : !spec.schedulingGates?.length, 'Unexpected scheduling gate configuration');
}
function capacity(snapshot, selector) {
    const nodes = list(snapshot, 'nodes').filter((n) => Object.entries(selector).every(([k, v]) => n.metadata?.labels?.[k] === v));
    requireFact(nodes.length === 1 && !('node-role.kubernetes.io/control-plane' in nodes[0].metadata.labels), 'Expected exactly one eligible worker');
    const worker = nodes[0].metadata.name;
    const pods = list(snapshot, 'allPods').filter((p) => p.spec?.nodeName === worker && active(p));
    requireFact(new Set(pods.map((p) => p.metadata.uid)).size === pods.length, 'Duplicate Pod UID in all-pod evidence', 'evidence-mismatch');
    const allocatableCpuM = cpuM(nodes[0].status?.allocatable?.cpu);
    const requestedCpuM = pods.reduce((sum, p) => sum + podCpu(p.spec), 0);
    requireFact(Number.isSafeInteger(requestedCpuM) && requestedCpuM <= allocatableCpuM, 'Invalid requested CPU accounting', 'evidence-mismatch');
    return { worker, allocatableCpuM, requestedCpuM, freeCpuM: allocatableCpuM - requestedCpuM };
}
function deriveFixture(baseline, candidate, competitor) {
    const dep = deployment(baseline);
    strategy(dep); strategy(candidate);
    workload(dep.spec.template.spec, false);
    workload(candidate.spec.template.spec, true);
    workload(competitor.spec, true);
    requireFact(competitor.kind === 'Pod' && competitor.metadata?.name === 'competitor', 'Expected competitor Pod manifest');
    requireFact(candidate.metadata?.name === dep.metadata.name
        && equal(candidate.spec.selector, dep.spec.selector)
        && candidate.spec.template.metadata?.labels?.revision === 'new'
        && dep.spec.template.metadata?.labels?.revision === 'old', 'Candidate must update the baseline api revision');
    requireFact(candidate.spec.template.spec.containers[0].image === dep.spec.template.spec.containers[0].image
        && competitor.spec.containers[0].image === dep.spec.template.spec.containers[0].image, 'Only the existing pause image is supported');
    for (const manifest of [candidate, competitor]) requireFact(!manifest.metadata.namespace || manifest.metadata.namespace === dep.metadata.namespace, 'Manifest namespace differs from baseline');
    const oldSets = list(baseline, 'replicasets').filter((r) => owns(r, dep.metadata.uid, 'Deployment'));
    requireFact(oldSets.length === 1 && oldSets[0].spec.replicas === 4, 'Expected baseline ReplicaSet with four desired replicas', 'evidence-mismatch');
    const oldPods = list(baseline, 'pods').filter((p) => owns(p, oldSets[0].metadata.uid, 'ReplicaSet'));
    const cap = capacity(baseline, candidate.spec.template.spec.nodeSelector);
    requireFact(oldPods.length === 4 && oldPods.every((p) => isReady(p) && p.spec.nodeName === cap.worker && podCpu(p.spec) === 600)
        && dep.status?.availableReplicas === 4 && dep.status?.updatedReplicas === 4, 'Baseline must contain four ready, available old replicas on the worker', 'evidence-mismatch');
    requireFact(oldPods.every((p) => list(baseline, 'allPods').some((q) => q.metadata.uid === p.metadata.uid && q.spec.nodeName === cap.worker && podCpu(q.spec) === 600)), 'Baseline pod and all-pod Lists disagree', 'evidence-mismatch');
    requireFact(cap.freeCpuM === 450, 'This prototype requires the recorded 450 mCPU baseline', 'evidence-mismatch');
    return { ...cap, replicas: 4, requestCpuM: 600, oldCpuM: 600, competitorCpuM: 600,
        deploymentUid: dep.metadata.uid, namespace: dep.metadata.namespace,
        oldReplicaSetUid: oldSets[0].metadata.uid, oldPodUids: oldPods.map((p) => p.metadata.uid),
        selector: candidate.spec.template.spec.nodeSelector };
}

// These are explicit supplied hypotheses, not orderings selected from a case
// name, observed outcome, final snapshot, or scheduler event.
function controlledOrderings() {
    const replacementFirst = [];
    for (let replica = 1; replica <= 4; replica += 1) replacementFirst.push(
        { type: 'release-old', replica }, { type: 'release-gate', actor: 'replacement', replica },
        { type: 'schedule', actor: 'replacement', replica }, { type: 'ready', replica });
    replacementFirst.push({ type: 'release-gate', actor: 'competitor' }, { type: 'schedule', actor: 'competitor' });
    return [
        { id: 'replacement-first', events: replacementFirst },
        { id: 'competitor-first', events: [{ type: 'release-old', replica: 1 },
            { type: 'release-gate', actor: 'competitor' }, { type: 'schedule', actor: 'competitor' },
            { type: 'release-gate', actor: 'replacement', replica: 1 }, { type: 'schedule', actor: 'replacement', replica: 1 }] },
    ];
}
function replayOrdering(fixture, ordering) {
    requireFact(typeof ordering?.id === 'string' && ordering.id.length > 0 && Array.isArray(ordering.events) && ordering.events.length > 0, 'Supply an ordering id and nonempty event array', 'invalid-ordering');
    let freeCpuM = fixture.freeCpuM;
    let oldReplicas = 4;
    let availableReplicas = 4;
    let firstSlotOccupant = fixture.competitorAlreadyBound ? 'competitor' : null;
    const replacements = [];
    const competitor = { gated: fixture.competitorGated ?? true, bound: fixture.competitorAlreadyBound ?? false, attempted: false };
    const trace = [];
    for (const event of ordering.events) {
        const bad = (ok, why) => requireFact(ok, `Ordering ${ordering.id}: ${why}`, 'invalid-ordering');
        bad(event && typeof event === 'object', 'event must be an object');
        if (event.type === 'release-old') {
            bad(event.replica === replacements.length + 1 && event.replica <= 4 && availableReplicas === 4, 'controller cannot release another old replica below its availability floor');
            oldReplicas -= 1; availableReplicas -= 1; freeCpuM += fixture.oldCpuM;
            replacements.push({ gated: fixture.replacementGated ?? true, bound: false, ready: false, attempted: false });
        } else if (event.type === 'release-gate' || event.type === 'schedule') {
            bad(['replacement', 'competitor'].includes(event.actor), 'unknown actor');
            const actor = event.actor === 'competitor' ? competitor : replacements[event.replica - 1];
            bad(actor && (event.actor === 'competitor' || Number.isInteger(event.replica)), 'replacement does not exist');
            if (event.type === 'release-gate') { bad(actor.gated, 'gate already removed'); actor.gated = false; }
            else {
                bad(!actor.gated && !actor.bound, 'actor must be ungated and unbound');
                actor.attempted = true;
                const cpu = event.actor === 'competitor' ? fixture.competitorCpuM : fixture.requestCpuM;
                if (freeCpuM >= cpu) {
                    actor.bound = true; freeCpuM -= cpu;
                    firstSlotOccupant ||= event.actor;
                }
            }
        } else if (event.type === 'ready') {
            const actor = replacements[event.replica - 1];
            bad(Number.isInteger(event.replica) && actor?.bound && !actor.ready, 'ready requires a bound replacement');
            actor.ready = true; availableReplicas += 1;
        } else bad(false, `unknown event ${event.type}`);
        trace.push({ event: { ...event }, freeCpuM, availableReplicas, oldReplicas,
            updatedReplicas: replacements.length, firstSlotOccupant });
    }
    const complete = replacements.length === 4 && replacements.every((p) => p.ready);
    const blocked = replacements.some((p) => p.attempted && !p.bound) && freeCpuM < fixture.requestCpuM;
    return { orderingId: ordering.id, outcome: complete ? 'complete' : blocked ? 'blocked' : 'partial',
        firstSlotOccupant, trace, final: { freeCpuM, availableReplicas, oldReplicas,
            updatedReplicas: replacements.length, replacementPhase: complete ? 'Running' : 'Pending',
            reason: blocked ? 'Insufficient cpu' : null },
        assumptions: ['Only supplied gate releases, schedule attempts and readiness events occur.',
            'No other CPU reservations, preemption, node changes or failures occur. Readiness is supplied, not predicted.'] };
}

function observeSnapshot(snapshot, fixture) {
    const dep = deployment(snapshot);
    requireFact(dep.metadata.uid === fixture.deploymentUid, 'Deployment UID changed', 'evidence-mismatch');
    strategy(dep);
    const sets = list(snapshot, 'replicasets').filter((r) => owns(r, dep.metadata.uid, 'Deployment'));
    const newSets = sets.filter((r) => r.spec.template.metadata.labels.revision === 'new');
    const newUids = new Set(newSets.map((r) => r.metadata.uid));
    const pods = list(snapshot, 'pods');
    const replacements = pods.filter((p) => p.metadata.ownerReferences?.some((r) => newUids.has(r.uid) && r.kind === 'ReplicaSet' && r.controller));
    const competitor = pods.find((p) => p.metadata.name === 'competitor');
    const allPods = list(snapshot, 'allPods');
    requireFact(pods.every((p) => allPods.some((q) => p.metadata.uid === q.metadata.uid
        && p.spec.nodeName === q.spec.nodeName && podCpu(p.spec) === podCpu(q.spec))),
    'Snapshot pod and all-pod Lists disagree', 'evidence-mismatch');
    const appPods = pods.filter((p) => p.metadata.labels?.app === 'api');
    requireFact(appPods.every((p) => sets.some((r) => owns(p, r.metadata.uid, 'ReplicaSet'))),
        'Application Pod lacks its owning ReplicaSet evidence', 'missing-evidence');
    const events = list(snapshot, 'events').filter((e) => e.source?.component === 'default-scheduler' || e.reportingComponent === 'default-scheduler');
    const summarize = (p) => ({ name: p.metadata.name, uid: p.metadata.uid, cpuM: podCpu(p.spec),
        node: p.spec.nodeName || null, gated: Boolean(p.spec.schedulingGates?.length),
        phase: p.status?.phase || null, ready: isReady(p) });
    const cap = capacity(snapshot, fixture.selector);
    requireFact(cap.worker === fixture.worker, 'Eligible worker changed', 'evidence-mismatch');
    return { ...cap, availableReplicas: dep.status?.availableReplicas ?? 0, updatedReplicas: dep.status?.updatedReplicas ?? 0,
        replacements: replacements.map(summarize), competitor: competitor ? summarize(competitor) : null,
        oldReplicas: pods.filter((p) => owns(p, fixture.oldReplicaSetUid, 'ReplicaSet')).length,
        replicaSets: sets.map((r) => ({ uid: r.metadata.uid, revision: r.spec.template.metadata.labels.revision,
            desired: r.spec.replicas, available: r.status?.availableReplicas || 0 })),
        schedulerEvents: events, replacementFailureObserved: events.some((e) => replacements.some((p) => p.metadata.uid === e.involvedObject?.uid)
            && e.reason === 'FailedScheduling' && e.message?.includes('Insufficient cpu')) };
}
function verification(prediction, observed, view, fixture) {
    if (view.checkpoint.name !== '06-final') return { orderingId: prediction.orderingId, status: 'not-yet-verified',
        reason: 'Full outcome verification is withheld until the final recorded snapshot and applicable stall samples are visible.' };
    const tests = [];
    const check = (name, ok) => tests.push({ name, passed: Boolean(ok) });
    const released = observeSnapshot(view.snapshots.find((s) => s.name === '03-old-slot-released').objects, fixture);
    const won = observeSnapshot(view.snapshots.find((s) => s.name.startsWith('04-')).objects, fixture);
    check('released-slot snapshot has three old replicas, one gated replacement and 1050 mCPU free', released.oldReplicas === 3
        && released.replacements.length === 1 && released.replacements[0].gated && !released.replacements[0].node
        && released.competitor?.gated && !released.competitor.node && released.freeCpuM === 1050 && released.availableReplicas === 3);
    check('contender UIDs remain stable between release and binding snapshots', released.replacements[0]?.uid === won.replacements[0]?.uid
        && released.competitor?.uid === won.competitor?.uid);
    const winner = prediction.firstSlotOccupant === 'competitor' ? won.competitor : won.replacements[0];
    check('supplied first claimant actually binds in the winner checkpoint', winner?.node === fixture.worker && !winner.gated
        && won.freeCpuM === 450 && won.availableReplicas === 3 && won.schedulerEvents.some((e) => e.reason === 'Scheduled'
            && e.involvedObject?.uid === winner.uid && e.message?.endsWith(` to ${fixture.worker}`)));
    const scheduled = (uid) => observed.schedulerEvents.some((e) => e.reason === 'Scheduled' && e.involvedObject?.uid === uid
        && e.message?.endsWith(` to ${fixture.worker}`));
    check('free CPU agrees with replay', observed.freeCpuM === prediction.final.freeCpuM);
    check('availability agrees with replay', observed.availableReplicas === prediction.final.availableReplicas);
    check('ReplicaSet-owned updated count agrees with replay', observed.replacements.length === prediction.final.updatedReplicas);
    check('old replica count agrees with replay', observed.oldReplicas === prediction.final.oldReplicas);
    check('all updated requests remain 600 mCPU', observed.replacements.every((p) => p.cpuM === 600));
    if (prediction.outcome === 'complete') {
        check('four replacements are ungated, ready, assigned by scheduler', observed.replacements.length === 4
            && observed.replacements.every((p) => p.ready && !p.gated && p.node === fixture.worker && scheduled(p.uid)));
        check('updated ReplicaSet available=4 and old ReplicaSet desired=0', observed.replicaSets.some((r) => r.revision === 'new' && r.desired === 4 && r.available === 4)
            && observed.replicaSets.some((r) => r.uid === fixture.oldReplicaSetUid && r.desired === 0));
    } else if (prediction.outcome === 'blocked') {
        const replacement = observed.replacements[0];
        check('competitor bound on eligible worker with scheduler event', observed.competitor?.node === fixture.worker
            && observed.competitor.cpuM === 600 && scheduled(observed.competitor.uid));
        check('replacement ungated, Pending and unbound', replacement && !replacement.gated && !replacement.node && replacement.phase === 'Pending');
        check('matching replacement UID has FailedScheduling Insufficient cpu', observed.replacementFailureObserved);
        check('old/new ReplicaSet desired counts are 3/1', observed.replicaSets.some((r) => r.uid === fixture.oldReplicaSetUid && r.desired === 3 && r.available === 3)
            && observed.replicaSets.some((r) => r.revision === 'new' && r.desired === 1 && r.available === 0));
        check('at least two timestamped stall samples visible', view.stallSamples.length >= 2);
        check('all visible stall samples confirm same UID and availability=3', view.stallSamples.length > 0 && view.stallSamples.every((s) =>
            s.deployment?.metadata?.uid === fixture.deploymentUid && s.deployment.status.availableReplicas === 3
            && s.replacement?.metadata?.uid === replacement?.uid && s.replacement.status?.phase === 'Pending'
            && !s.replacement.spec.nodeName && !s.replacement.spec.schedulingGates?.length && podCpu(s.replacement.spec) === 600));
    } else check('supplied ordering reaches a supported outcome', false);
    return { orderingId: prediction.orderingId, status: tests.every((t) => t.passed) ? 'confirmed' : 'disagrees', checks: tests };
}
function recommend(predictions, observed, fixture) {
    if (observed.competitor?.node === fixture.worker && observed.freeCpuM < fixture.requestCpuM && observed.replacements.some((p) => !p.node)) return {
        status: 'blocked', statement: `Competitor binding is visible. Only ${observed.freeCpuM} mCPU is free for a ${fixture.requestCpuM} mCPU replacement; release the reservation or add capacity, then recheck.`,
        resolvingFact: 'A new eligible-worker observation showing at least 600 mCPU free, plus removal of the replacement scheduling gate.',
        observedFailure: observed.replacementFailureObserved,
        qualification: observed.replacementFailureObserved ? 'FailedScheduling is visible in this checkpoint.' : 'The replacement is still gated here. Insufficient CPU after gate removal is a replay prediction; no FailedScheduling event is yet visible.' };
    if (observed.replacements.length === 4 && observed.replacements.every((p) => p.ready)) return {
        status: 'complete-within-fixture', statement: 'Four updated, available replicas are visible in this replay checkpoint.', resolvingFact: null };
    const boundFirst = observed.competitor?.node === fixture.worker ? 'competitor'
        : observed.replacements.some((p) => p.node === fixture.worker) ? 'replacement' : null;
    const compatible = predictions.filter((p) => !boundFirst || p.firstSlotOccupant === boundFirst);
    if (compatible.length === 0) return { status: 'inconclusive', statement: 'The visible binding contradicts every supplied ordering.',
        resolvingFact: 'Supply an ordering consistent with the observed Pod binding.' };
    const outcomes = new Set(compatible.map((p) => p.outcome));
    if (outcomes.size > 1 || outcomes.has('partial')) return { status: 'conditional',
        statement: 'Both slot orderings remain possible: the supplied replacement-first gate sequence completes; competitor-first blocks the replacement. Do not give an unconditional proceed recommendation.',
        resolvingFact: 'Which Pod UID binds the eligible worker after the old replica releases 600 mCPU; completion also requires keeping the competitor gated through the remaining replacements.' };
    const completes = outcomes.has('complete');
    return { status: completes ? 'proceed-only-under-supplied-order' : 'blocked-under-supplied-order',
        statement: completes ? 'The supplied replacement-first gate and readiness sequence completes in this CPU model; it is conditional on that sequence occurring.'
            : 'The supplied competitor-first sequence leaves only 450 mCPU and blocks the replacement.',
        resolvingFact: 'Observe the supplied binding and gate sequence on the eligible worker; an assumed ordering is not an observed fact.' };
}
function analyzeView(input, view) {
    requireFact(input.kind === KIND && input.schemaVersion === 1, `Expected ${KIND} schemaVersion=1`);
    requireFact(Array.isArray(input.orderings) && input.orderings.length > 0, 'Explicitly supply one or more event orderings', 'missing-evidence');
    requireFact(new Set(input.orderings.map((o) => o.id)).size === input.orderings.length, 'Ordering ids must be unique', 'invalid-ordering');
    const fixture = deriveFixture(view.baseline, view.candidate, view.competitorManifest);
    const predictions = input.orderings.map((o) => replayOrdering(fixture, o));
    const observed = observeSnapshot(view.latest, fixture);
    const verified = predictions.map((p) => verification(p, observed, view, fixture));
    const recommendation = recommend(predictions, observed, fixture);
    if (verified.every((v) => v.status === 'disagrees')) {
        recommendation.status = 'inconclusive';
        recommendation.statement = 'The supplied orderings disagree with the visible final evidence; revise the hypotheses or investigate the discrepancy.';
    }
    return { kind: `${KIND}.result`, schemaVersion: 1, label: LABEL, mode: 'replay checkpoint', scope: SCOPE,
        checkpoint: view.checkpoint, fixture, modeled: predictions, observed, recommendation, verification: verified,
        evidenceUsed: view.sources, visibleEvidence: view };
}

// Live advisory mode has a separate input contract. Receipt stamps are supplied
// by one collector clock, never inferred from Kubernetes object/event times.
function adviseCpuPromotion(input) {
    requireFact(input?.kind === 'cloudproof.cpu-promotion-input' && input.schemaVersion === 1, 'Expected CPU promotion input v1');
    const { snapshot, candidate, competitor: competitorPlan, evaluation } = input;
    requireFact(snapshot?.kind === 'cloudproof.cpu-promotion-snapshot' && snapshot.schemaVersion === 1,
        'Missing receipt-timed promotion snapshot', 'missing-evidence');
    requireFact(typeof input.clockDomain === 'string' && input.clockDomain === snapshot.clockDomain, 'Collector clock domain mismatch', 'invalid-evidence');
    const stamp = (value) => {
        requireFact(value && /^\d+$/.test(value.monotonicNs) && /(?:Z|[+-]\d\d:\d\d)$/.test(value.utc)
            && Number.isFinite(Date.parse(value.utc)), 'Missing collector receipt stamp', 'missing-evidence');
        return BigInt(value.monotonicNs);
    };
    const evaluatedAt = stamp(evaluation);
    const sealedAt = stamp(snapshot.sealed);
    requireFact(sealedAt <= evaluatedAt, 'Snapshot was received after advisory evaluation', 'future-evidence');
    for (const key of ['pods', 'deployments', 'replicasets', 'nodes', 'allPods', 'events']) {
        const receipt = snapshot.receipts?.[key];
        requireFact(receipt, `Missing ${key} receipt`, 'missing-evidence');
        requireFact(stamp(receipt.requested) <= stamp(receipt.received) && stamp(receipt.received) <= stamp(receipt.persisted)
            && stamp(receipt.persisted) <= sealedAt, `Future or inconsistent ${key} receipt`, 'future-evidence');
        requireFact(Array.isArray(snapshot.objects?.[key]?.items), `Missing ${key} List`, 'missing-evidence');
    }
    const raw = snapshot.objects;
    const dep = deployment(raw);
    strategy(dep); strategy(candidate);
    workload(dep.spec.template.spec, false, 300);
    workload(candidate.spec.template.spec, false, 600);
    workload(competitorPlan?.spec, false, 1200);
    requireFact(dep.spec.template.metadata.labels.revision === 'old' && candidate.spec.template.metadata.labels.revision === 'new'
        && candidate.metadata.name === dep.metadata.name && equal(candidate.spec.selector, dep.spec.selector), 'Candidate must update the same old Deployment');
    requireFact(competitorPlan.kind === 'Pod' && competitorPlan.metadata.name === 'competitor', 'Expected competitor plan');
    requireFact([candidate, competitorPlan].every((m) => !m.metadata.namespace || m.metadata.namespace === dep.metadata.namespace), 'Manifest namespace mismatch');
    requireFact(candidate.spec.template.spec.containers[0].image === dep.spec.template.spec.containers[0].image
        && competitorPlan.spec.containers[0].image === dep.spec.template.spec.containers[0].image, 'Only the common pause image is supported');
    const cap = capacity(raw, candidate.spec.template.spec.nodeSelector);
    const sets = list(raw, 'replicasets').filter((r) => owns(r, dep.metadata.uid, 'Deployment'));
    requireFact(sets.length === 1 && sets[0].spec.replicas === 4 && sets[0].spec.template.metadata.labels.revision === 'old', 'Advisory requires an unchanged four-replica baseline', 'evidence-mismatch');
    const pods = list(raw, 'pods');
    const old = pods.filter((p) => owns(p, sets[0].metadata.uid, 'ReplicaSet'));
    requireFact(old.length === 4 && dep.status?.availableReplicas === 4 && dep.status?.updatedReplicas === 4
        && old.every((p) => isReady(p) && p.spec.nodeName === cap.worker && podCpu(p.spec) === 300), 'All four old replicas must still be available before apply', 'evidence-mismatch');
    requireFact(pods.every((p) => list(raw, 'allPods').some((q) => q.metadata.uid === p.metadata.uid
        && q.spec.nodeName === p.spec.nodeName && podCpu(q.spec) === podCpu(p.spec))), 'Pod Lists disagree', 'evidence-mismatch');
    const competitor = pods.find((p) => p.metadata.name === 'competitor' && active(p));
    if (competitor) {
        workload({ ...competitor.spec, nodeName: undefined }, false, 1200);
        requireFact(!competitor.spec.nodeName || competitor.spec.nodeName === cap.worker, 'Competitor bound elsewhere', 'evidence-mismatch');
    }
    const alreadyBound = competitor?.spec.nodeName === cap.worker;
    const fixture = { ...cap, replicas: 4, requestCpuM: 600, oldCpuM: 300, competitorCpuM: 1200,
        replacementGated: false, competitorGated: false, competitorAlreadyBound: alreadyBound };
    const complete = [];
    for (let replica = 1; replica <= 4; replica += 1) complete.push({ type: 'release-old', replica },
        { type: 'schedule', actor: 'replacement', replica }, { type: 'ready', replica });
    const stall = [{ type: 'release-old', replica: 1 }, { type: 'schedule', actor: 'replacement', replica: 1 }];
    const predictions = alreadyBound ? [replayOrdering(fixture, { id: 'competitor-already-bound', events: stall })] : [
        replayOrdering(fixture, { id: 'no-additional-binding', events: complete }),
        replayOrdering(fixture, { id: 'competitor-binds-before-apply', events: [{ type: 'schedule', actor: 'competitor' }, ...stall] }),
    ];
    requireFact(alreadyBound ? cap.freeCpuM === 150 : cap.freeCpuM === 1350, 'Expected lab free CPU is 1350 mCPU, or 150 after competitor binding', 'evidence-mismatch');
    return { kind: 'cloudproof.cpu-promotion-advice', schemaVersion: 1, advisoryOnly: true,
        mode: 'live pre-apply CPU advisory', scope: 'Ungated CPU lab only; no enforcement, GPU claims, race-frequency estimate, or Argo CD integration.',
        clockDomain: input.clockDomain, asOf: snapshot.sealed, evaluation,
        receiptSources: snapshot.receipts, fixture,
        observed: { availableReplicas: dep.status.availableReplicas, deploymentUid: dep.metadata.uid,
            deploymentGeneration: dep.metadata.generation, freeCpuM: cap.freeCpuM,
            competitor: competitor ? { uid: competitor.metadata.uid, node: competitor.spec.nodeName || null, cpuM: 1200 } : null,
            replacementExists: false }, modeled: predictions,
        recommendation: alreadyBound ? { status: 'blocked',
            statement: 'Competitor binding has been received before apply. Free CPU is 150 mCPU; one old replica releases 300, leaving 450 for a 600 mCPU replacement. The rollout is predicted to stall at three available replicas.',
            resolvingFact: 'Receive evidence of at least 600 mCPU free after old-pod deletion, then reevaluate.' } : { status: 'conditional',
            statement: 'All four replacements fit if no additional reservation binds before or during rollout. A 1200 mCPU competitor binding before apply makes the first replacement infeasible.',
            resolvingFact: 'A fresh received worker/pod snapshot showing whether the planned 1200 mCPU competitor has bound before apply; completion also assumes no later competing reservations and successful readiness.' } };
}

module.exports = { KIND, GATE, LABEL, SCOPE, ReplayError, requireFact, cpuM, podCpu, equal,
    deriveFixture, controlledOrderings, replayOrdering, analyzeView, adviseCpuPromotion };
