'use strict';

// This is the same bounded inventory projection for ingestion and local render review.
(function expose() {
    const clone = value => JSON.parse(JSON.stringify(value));
    function resourceProjection(container) {
        return { name: container.name, ...(container.image ? { image: container.image } : {}),
            resources: clone(container.resources || {}),
            ...(container.ports ? { ports: container.ports.map(p => ({ containerPort: p.containerPort, ...(p.hostPort ? { hostPort: p.hostPort } : {}), ...(p.protocol ? { protocol: p.protocol } : {}) })) } : {}),
            ...(container.restartPolicy ? { restartPolicy: container.restartPolicy } : {}) };
    }
    function resolvedStrategy(deployment) {
        const strategy = deployment.spec.strategy || { type: 'RollingUpdate' };
        if (strategy.type === 'Recreate') return clone(strategy);
        const replicas = deployment.spec.replicas ?? 1;
        const resolve = (v, round) => typeof v === 'string' && /^\d+%$/.test(v) ? round(replicas * Number(v.slice(0,-1)) / 100) : v;
        return { ...clone(strategy), type: 'RollingUpdate', rollingUpdate: { maxSurge: resolve(strategy.rollingUpdate?.maxSurge ?? '25%', Math.ceil), maxUnavailable: resolve(strategy.rollingUpdate?.maxUnavailable ?? '25%', Math.floor) } };
    }
    function projectManifest(deployment) {
        const spec = deployment.spec.template.spec;
        // A resource projection is never advertised as a complete deployable manifest.
        return { apiVersion: deployment.apiVersion || 'apps/v1', kind: 'Deployment',
            metadata: { name: deployment.metadata.name, namespace: deployment.metadata.namespace },
            spec: { replicas: deployment.spec.replicas ?? 1, selector: clone(deployment.spec.selector || {}),
                strategy: resolvedStrategy(deployment),
                template: { metadata: { labels: clone(deployment.spec.template.metadata?.labels || {}) },
                    spec: { containers: spec.containers.map(resourceProjection),
                        ...(spec.initContainers ? { initContainers: spec.initContainers.map(resourceProjection) } : {}),
                        ...(spec.nodeSelector ? { nodeSelector: clone(spec.nodeSelector) } : {}),
                        ...(spec.tolerations ? { tolerations: clone(spec.tolerations) } : {}),
                        ...(spec.affinity ? { affinity: clone(spec.affinity) } : {}),
                        ...(spec.topologySpreadConstraints ? { topologySpreadConstraints: clone(spec.topologySpreadConstraints) } : {}) } } } };
    }
    if (typeof module !== 'undefined' && module.exports) module.exports = { projectManifest };
    else window.cloudProofProjection = Object.freeze({ projectManifest });
})();
