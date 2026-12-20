'use strict';
// Explicit offline software acceptance data. No values are live measurements.
function fixture(at = '2026-12-01T07:00:00.000Z') {
    const time = Date.parse(at), namespace = 'cp-lab', environmentId = 'offline-acceptance';
    const stamp = delta => new Date(time + delta).toISOString();
    const container = { name: 'api', image: 'example.invalid/cp-api@sha256:' + 'a'.repeat(64), resources: { requests: { cpu: '600m', memory: '128Mi' }, limits: { cpu: '1500m', memory: '256Mi' } } };
    const deployment = { apiVersion: 'apps/v1', kind: 'Deployment', metadata: { name: 'payments', namespace, uid: 'deployment-payments', resourceVersion: '12', generation: 2 },
        spec: { replicas: 2, selector: { matchLabels: { app: 'payments' } }, strategy: { type: 'RollingUpdate', rollingUpdate: { maxSurge: 1, maxUnavailable: 0 } },
            template: { metadata: { labels: { app: 'payments' } }, spec: { nodeSelector: { pool: 'lab' }, tolerations: [{ key: 'dedicated', operator: 'Equal', value: 'lab', effect: 'NoSchedule' }], containers: [container] } } },
        status: { observedGeneration: 2, readyReplicas: 2, availableReplicas: 2, updatedReplicas: 2 } };
    const pods = [1, 2].map(i => ({ metadata: { name: 'payments-' + i, namespace, uid: 'pod-' + i, labels: { app: 'payments' }, ownerReferences: [{ kind: 'ReplicaSet', uid: 'rs-payments', controller: true }] },
        spec: { nodeName: 'lab-' + i, containers: [container] }, status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }], containerStatuses: [{ name: 'api', restartCount: 0, ready: true }] } }));
    const objects = { nodes: { items: [1, 2].map(i => ({ metadata: { name: 'lab-' + i, uid: 'node-' + i, labels: { pool: 'lab' } },
            spec: { taints: [{ key: 'dedicated', value: 'lab', effect: 'NoSchedule' }] }, status: { allocatable: { cpu: '4', memory: '8Gi', pods: '50' }, conditions: [{ type: 'Ready', status: 'True' }] } })) },
        deployments: { items: [deployment] }, allPods: { items: pods }, replicaSets: { items: [{ metadata: { name: 'payments-rs', namespace, uid: 'rs-payments', ownerReferences: [{ kind: 'Deployment', uid: 'deployment-payments', controller: true }] } }] },
        resourceQuotas: { items: [] }, events: { items: [{ metadata: { name: 'scheduled-1', namespace, uid: 'event-1', creationTimestamp: stamp(0) }, reason: 'Scheduled', reportingComponent: 'default-scheduler', involvedObject: { uid: 'pod-1' } }] } };
    const inventory = { kind: 'cloudproof.kubernetes-inventory', schemaVersion: 1, sourceMode: 'fixture', observedAt: stamp(0),
        scope: { namespaces: [namespace], globalPodAccounting: true, assertion: 'Illustrative complete reservation inventory; not a live collector claim.' },
        objects, receipts: Object.fromEntries(Object.keys(objects).map(key => [key, { requested: stamp(-1000), received: stamp(0) }])) };
    const metric = (name, unit, base, query) => ({ metric: name, unit, query, data: { status: 'success', data: { resultType: 'matrix', result: pods.map((pod, i) => ({
        metric: { namespace, deployment: 'payments', pod: pod.metadata.name, uid: pod.metadata.uid, container: 'api' },
        values: Array.from({ length: 13 }, (_, j) => [(time - (12-j) * 60000) / 1000, String(base + (j % 3) * base * .05 + i * base * .02)]) })) } } });
    const telemetry = { kind: 'cloudproof.telemetry-package', schemaVersion: 1, sourceMode: 'fixture', environmentId, workloadUid: 'deployment-payments', containerName: 'api', metrics: [
        metric('cpu-usage-cores', 'cores', .18, 'rate(container_cpu_usage_seconds_total{namespace="cp-lab",container="api"}[2m]) joined to Deployment'),
        metric('cpu-throttled-period-ratio', 'ratio', .01, 'rate(throttled_periods_total[2m]) / rate(periods_total[2m])'),
        metric('memory-working-set-bytes', 'bytes', 64 * 1024 ** 2, 'container_memory_working_set_bytes{namespace="cp-lab",container="api"}'),
        metric('container-restarts-total', 'count', 0, 'kube_pod_container_status_restarts_total{namespace="cp-lab",container="api"}') ] };
    return { schema: 'cloudproof.offline-acceptance.v1', disclaimer: 'Synthetic software fixtures; no real workload or performance experiment was executed.', environmentId, inventory, telemetry };
}
module.exports = { fixture };
