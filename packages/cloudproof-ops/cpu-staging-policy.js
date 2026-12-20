'use strict';
// Frozen, filesystem-free policies. Unselected staging results are not inputs.
function candidates(initial) {
    if(!Array.isArray(initial.candidates)||!initial.candidates.length) throw Error('Missing candidates');
    const ordered=[...initial.candidates].sort((a,b)=>a.cpuLimitM-b.cpuLimitM);
    if(new Set(ordered.map(c=>c.id)).size!==ordered.length) throw Error('Duplicate candidate');
    return ordered;
}
function nextTest(policy,initial,visible) {
    const all=candidates(initial),known=new Map(visible.map(r=>[r.candidateId,r]));
    if(known.size!==visible.length||visible.some(r=>!all.some(c=>c.id===r.candidateId)||typeof r.acceptable!=='boolean')) throw Error('Invalid visible result');
    const remaining=all.filter(c=>!known.has(c.id));
    const passing=all.filter(c=>known.get(c.id)?.acceptable);
    if(!remaining.length) return null;
    if(policy==='exhaustive') return remaining[0].id;
    if(policy==='fixed-order') return passing.length?null:remaining[0].id;
    if(policy!=='decision-guided') throw Error('Unknown policy');
    if(passing.length) {
        // Refine toward lower configured CPU cost. Failed tests influence order
        // but never license an inferred pass/fail for an untested candidate.
        return remaining.filter(c=>c.cpuLimitM<passing[0].cpuLimitM).at(-1)?.id||null;
    }
    if(!visible.length) {
        if(!(Number.isFinite(initial.baselineMeanCpuM)&&initial.baselineMeanCpuM>0)) throw Error('Missing CPU history');
        return (remaining.find(c=>c.cpuLimitM>=1.25*initial.baselineMeanCpuM)||remaining.at(-1)).id;
    }
    const highest=Math.max(...visible.map(r=>all.find(c=>c.id===r.candidateId).cpuLimitM));
    return (remaining.find(c=>c.cpuLimitM>highest)||remaining.at(-1)).id;
}
function conclude(initial,visible,budget) {
    const all=candidates(initial),known=new Map(visible.map(r=>[r.candidateId,r]));
    const passed=all.filter(c=>known.get(c.id)?.acceptable);
    if(passed.length) {
        const selected=passed[0],cheaperUntested=all.filter(c=>c.cpuLimitM<selected.cpuLimitM&&!known.has(c.id)).map(c=>c.id);
        return {status:'Recommended',candidateId:selected.id,cpuLimitM:selected.cpuLimitM,optimalityCertified:cheaperUntested.length===0,
            cheaperUntested,claim:'Directly tested acceptable in both recorded windows. Minimum CPU cost is unproven while cheaper candidates remain untested.'};
    }
    if(known.size===all.length) return {status:'NoAcceptableCandidate',candidateId:null,optimalityCertified:true,claim:'Every candidate was directly tested and failed.'};
    return {status:'Inconclusive',candidateId:null,optimalityCertified:false,reason:'Budget exhausted or no supported passing recommendation; untested candidates remain.',
        budget,untested:all.filter(c=>!known.has(c.id)).map(c=>c.id)};
}
module.exports={nextTest,conclude,candidates};
