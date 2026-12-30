import { createInvestmentResearchCommittee, INVESTMENT_RESEARCH_ROLES } from '@red-cup-engineering/investment-research-work-lot-service';
import { createBeliefRecord, reviseBeliefRecord } from '@red-cup-engineering/trading-belief-service';
import { createRecursiveStrategyProgramImprovement } from '@red-cup-engineering/recursive-strategy-program-improvement-service';
import { synthesizeRegressionProgram } from '@red-cup-engineering/strategy-program-synthesis-work-lot-service/regression-program';
import { assayStrategyProgram } from '@red-cup-engineering/strategy-program-synthesis-work-lot-service/strategy-program-candidate-assay';
import { makeNiUri } from '@red-cup-engineering/semiotic-content-address-system';
import { features, simulate, shortlist } from './strategy-search.mjs';
import { evidenceSplit } from './discovery-lineage.mjs';

const ni=value=>makeNiUri(Buffer.from(JSON.stringify(value)));
const iso=t=>new Date(t).toISOString();
const mean=xs=>xs.reduce((s,x)=>s+x,0)/xs.length;
const falsifier='Reject after three complete later baskets if mean stressed return fails to beat both cash and the equal-weight panel, or all slots stay in cash.';
const tests=[falsifier,'Retire an incomplete comparison without assigning a return.'];

// Each observation is a within-group contrast. A large cross section
// cannot outvote a smaller day. Ties at the median stay on the low side.
function contrasts(groups,names,asOf) {
  const facts=[];
  for (const group of groups) {
    if (group.at>asOf) throw Error('future-research-group');
    const sourceEvidenceId=ni(group);
    for (const [index,metric] of names.entries()) {
      const values=group.rows.map(([x])=>x[index+1]).sort((a,b)=>a-b);
      const median=values[Math.floor((values.length-1)/2)];
      const sides=[[],[]];
      for (const [x,y] of group.rows) sides[Number(x[index+1]>median)].push(y);
      if (sides.some(v=>v.length<2)) continue;
      facts.push({id:sourceEvidenceId+'/'+index,metric,value:mean(sides[1])-mean(sides[0]),
        sourceEvidenceId,availableAt:iso(asOf)});
    }
  }
  return facts;
}

// Two local statistical providers sharing observations. Neither supplies
// independent market data. The second stresses the first provider's sign.
function provider(lot) {
  const {role,universe,horizonDays,evidenceFacts}=JSON.parse(lot.context);
  const risk=role==='adversarial-risk';
  const values=evidenceFacts.map(f=>f.value);
  const sign=mean(values)>=0 ? 1 : -1;
  const returns=values.map(x=>sign*x);
  const expectedExcessReturn=risk ? Math.min(...returns) : mean(returns);
  const thesis=(risk?'Weakest observed spread for ':'Mean observed spread for ')+
    (sign>0?'higher ':'lower ')+evidenceFacts[0].metric+' versus the other half of the panel';
  const sections=[{symbol:universe[0],horizonDays,expectedExcessReturn,thesis,
    confidence:returns.filter(v=>v>0).length/returns.length,
    evidenceReferences:evidenceFacts.map(f=>f.sourceEvidenceId),basisFactIds:evidenceFacts.map(f=>f.id)}];
  const candidate={role,sections,assumptions:['The contrast persists across time groups.'],
    falsifiers:tests,nonClaims:['Conditional spreads are descriptive. No execution or calibrated probability.']};
  return {provider:risk?'urn:local:worst-period':'urn:local:paired-mean',candidate,resultNi:ni([lot.workLotId,candidate])};
}
const committee=createInvestmentResearchCommittee({roles:INVESTMENT_RESEARCH_ROLES.filter(
  r=>['quantitative-structure','adversarial-risk'].includes(r.id)),contractInference:provider});

function generate(request,columns,depth,generation,failures) {
  const {stream,names,fit,parent}=request;
  const program=synthesizeRegressionProgram({subject:stream,features:columns.map(i=>names[i-1]),
    groups:fit.map(g=>({at:g.at,rows:g.rows.map(([x,y])=>({x:columns.map(i=>x[i]),y}))})),
    failures,incumbent:parent,generation,tests,depth});
  if (!program) return;
  const terms=columns.map(i=>[i]);
  return {rule:{form:'tree',name:names[columns[program.tree.feature]-1]},program:{...program,terms}};
}

// Discovery uses two adaptive generations on the same screen. The second
// generation sees the first result, so neither score is forward evidence.
// Interpret only the locally generated tree, never execute provider text.
async function evolve(input,request,policy) {
  const {screen,columns,adverse}=input;
  const programs=new Map(),rounds=[];
  let best;
  const improve=createRecursiveStrategyProgramImprovement({
    synthesizePopulation({generation,failureHistory}) {
      const candidates=[],residues=[];
      const refine=failureHistory.at(-1)?.startsWith('requires-forward-observations:');
      const anchor=columns[0],other=columns[1];
      const choices=generation===0 ? [[[anchor],1],[[anchor],adverse?2:3]] :
        refine ? [[[anchor,other],2],[[anchor,other],3]] : [[[other],1],[[other,anchor],adverse?2:3]];
      for(const [indices,depth] of choices) {
        const model=generate(input,indices.filter(Boolean),depth,generation,failureHistory);
        if(!model) { residues.push({disposition:'constant-fit'}); continue; }
        const {source,author}=model.program;
        if(programs.has(source)) { residues.push({disposition:'repeated-source'}); continue; }
        programs.set(source,model);
        candidates.push({index:candidates.length,provider:author,candidate:{strategySource:source}});
      }
      return {candidates,residues};
    },
    assayProgram:assayStrategyProgram,
    replayProgram({source,staticAssay}) {
      const model=programs.get(source);
      if(model.program.program!==staticAssay.source) throw Error('source-binding');
      const run=()=>screen.map(g=>simulate(model,g.rows,policy));
      const results=run();
      if(ni(results)!==ni(run())) throw Error('nonrepeatable-replay');
      return {type:'DeterministicStrategyProgramReplay',results};
    },
    evaluateProgram({replay,assay,authored}) {
      const model=programs.get(authored.candidate.strategySource);
      const xs=replay.results.map(r=>r.excess);
      const result={id:assay.source,terms:model.program.terms,depth:model.program.depth,
        excess:mean(xs),worst:Math.min(...xs),traded:replay.results.filter(r=>r.traded).length};
      if(!best || result.excess>best.excess || (result.excess===best.excess && result.worst>best.worst))
        best={...result,model};
      return result;
    },
    selectTournamentWinner({evaluations}) {
      const winner=evaluations.filter(e=>e.evaluation.traded && e.evaluation.worst>0)
        .sort((a,b)=>b.evaluation.excess-a.evaluation.excess)[0];
      return {type:'GeneratedStrategyTournamentResult',improvementEstablished:Boolean(winner),winnerIndex:winner?.index};
    },
    recordGeneration({generation,evaluations,residues}) {
      const row={generation,results:evaluations.map(e=>e.evaluation),refusals:residues.map(r=>r.disposition)};
      rounds.push(row);
      return ni(row);
    }
  },{discoveryOnly:true});
  const result=await improve(request);
  if(result.effect!=='discovery-only' || result.promotion || result.generations.length!==2) throw Error('incomplete-discovery');
  return {best,rounds,mode:result.effect};
}

/** Build a falsifiable proposal from completed non-holdout groups. */
export async function investigate(s,at,policy) {
  const prior=s.inquiry;
  if(prior?.status==='testing' && prior.hold===s.hold) return;
  if(s.active?.phase==='holdout' || s.training.length<4 || prior?.through===s.training.at(-1).at) return;
  const names=features[s.stream],cut=s.training.length-2;
  const fit=s.training.slice(0,cut),screen=s.training.slice(cut);
  if(screen.at(-1).at>at) throw Error('future-research-screen');
  const lineage=evidenceSplit(s.stream,s.training,cut);
  const facts=contrasts(fit,names,at);
  const candidates=names.map((metric,i)=>{
    const rows=facts.filter(r=>r.metric===metric);
    return {i:i+1,rows,strength:rows.length>=2 ? Math.abs(mean(rows.map(r=>r.value))) : 0};
  }).filter(c=>c.strength>0).sort((a,b)=>Number(a.i===prior?.feature)-Number(b.i===prior?.feature)||b.strength-a.strength);
  if(!candidates.length) return;
  const {i,rows}=candidates[0],customerActor='urn:research:'+s.stream;
  const contextProduct=ni([s.stream,s.hold,at,rows,prior?.belief.id ?? null]);
  const horizonDays=s.stream==='daily'?s.hold:1;
  const review=await committee({customerActor,contextProduct,asOf:iso(at),universe:[s.stream.toUpperCase()],
    horizonDays,maxTokensPerSeat:512,evidenceFacts:rows,evidenceReferences:rows.map(r=>r.sourceEvidenceId)});
  if(!review.committeeComplete || !review.providerDistinct) throw Error('incomplete-committee');
  const [estimateSeat,riskSeat]=review.seats.map(seat=>seat.candidate.sections[0]);
  const adverse=riskSeat.expectedExcessReturn<=0;
  const parent=prior?.belief.id ?? null;
  const {best,rounds,mode}=await evolve({stream:s.stream,screen,fit,names,parent,adverse,columns:candidates.map(c=>c.i)},
    {customerActor,contextProduct,incumbent:{id:ni('cash'),source:'cash'},originalWork:ni([contextProduct,tests]),
      acceptanceSuite:ni(tests),maximumGenerations:2,populationSize:2,maxTokensPerCandidate:1024,
      evidenceFacts:rows,allowedFeatureDependencies:names,failureHistory:[s.trigger,prior?.status ?? 'initial']},policy);
  if(!best) return;
  const {model,...performance}=best;
  const root=model.program.tree;
  const threshold=Number(root.threshold.toPrecision(5));
  const id=ni([contextProduct,lineage.id,best.id,best.terms]);
  const belief=createBeliefRecord({id,proposition:'Splitting '+s.stream+' on '+model.rule.name+' at '+threshold+
    ' and ranking by leaf return can beat cash and equal weights after stress over '+s.hold+(s.hold===1?' holding interval.':' holding intervals.'),
    affectedEntities:[{kind:'panel',identifier:s.stream}],direction:'increase',
    magnitude:Math.abs(estimateSeat.expectedExcessReturn),horizon:{amount:horizonDays,unit:'days'},
    confidence:0,falsifier,heldDate:iso(at),supportingObservations:[],contraryObservations:[],
    dependsOnBeliefIds:parent?[parent]:[]});
  s.inquiry={status:'testing',hold:s.hold,at,through:screen.at(-1).at,feature:i,belief,lineage,review,
    mode,rounds,performance,model,outcomes:[],number:(prior?.number ?? 0)+1,
    ...(prior && {previous:{belief:prior.belief,status:prior.status==='testing'?'horizon changed':prior.status}})};
}

export function freezeBasket(s,policy) {
  const q=s.inquiry,p=s.pending;
  if(!q || q.status!=='testing' || q.hold!==s.hold || s.active?.phase==='holdout' ||
     !p || p.step || p.hypothesis || p.at<q.at || (!p.forward && s.stream!=='us')) return;
  p.hypothesis={id:q.belief.id,slots:shortlist(q.model,p.rows.map(({key,x})=>({key,x})),policy)};
}

export function settleBasket(s,frame,returns,control,gap) {
  const q=s.inquiry,p=s.pending,h=p.hypothesis;
  if(!h || q?.belief.id!==h.id || q.status!=='testing') return;
  const entered=h.slots.filter(r=>r.invest);
  const missing=gap || (s.stream!=='us' && (!p.forward || frame.historical)) || p.entryAt<=q.at || entered.some(r=>!returns.has(r.key));
  const excess=missing ? null : entered.reduce((sum,r)=>sum+returns.get(r.key),0)/h.slots.length-Math.max(0,mean(control));
  q.outcomes.push({historical:Boolean(frame.historical),source:frame.id,at:frame.at,entered:entered.length,excess});
  const valid=q.outcomes.filter(o=>o.excess!==null);
  const wins=valid.filter(o=>o.excess>0);
  if(missing) q.status='incomplete';
  else if(valid.length===3) q.status=valid.every(o=>!o.entered)?'idle':mean(valid.map(o=>o.excess))>0?'replicate':'rejected';
  q.belief=reviseBeliefRecord({...q.belief,supportingObservations:wins.map(o=>o.source),
    contraryObservations:valid.filter(o=>o.excess<=0).map(o=>o.source)},
    {at:iso(frame.received),confidence:wins.length/3,note:q.status});
}
