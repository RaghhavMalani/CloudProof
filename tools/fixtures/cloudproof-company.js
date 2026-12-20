'use strict';

// Synthetic raw List responses plus a range query for offline software acceptance.
// Keep private-* markers here so both test paths exercise the projection boundary.
const {fixture}=require('./cloudproof-infrastructure');

function companyFiles(now,withNodes=false) {
    const {inventory,telemetry,environmentId}=fixture(new Date(now).toISOString());
    const scope={environmentId,namespace:'cp-lab',workloadUid:telemetry.workloadUid,containerName:telemetry.containerName,
        query:telemetry.metrics[0].query,receipts:{}};
    const files={scope,cpu:telemetry.metrics[0].data};
    const maps=[['deployments','deployments','Deployment','apps/v1'],['pods','allPods','Pod','v1'],
        ['replicasets','replicaSets','ReplicaSet','apps/v1']];
    if (withNodes) maps.push(['nodes','nodes','Node','v1'],['quotas','resourceQuotas','ResourceQuota','v1']);
    for(const [file,key,kind,apiVersion] of maps) {
        scope.receipts[file]={...inventory.receipts[key]};
        files[file]={apiVersion:'v1',kind:'List',items:inventory.objects[key].items.map(object=>{
            object.metadata.resourceVersion='112';
            return {...object,kind,apiVersion};
        })};
    }
    files.deployments.items[0].metadata.annotations={'internal':'private-annotation'};
    files.deployments.items[0].spec.template.spec.containers[0].env=[{name:'SETTING',value:'private-env'}];
    files.deployments.items[0].spec.template.spec.containers[0].args=['private-arg'];
    files.cpu.data.result[0].metric.instance='private-prometheus-address';
    return files;
}

module.exports={companyFiles};
