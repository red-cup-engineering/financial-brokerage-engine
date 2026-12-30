import { formPurgedWalkForwardFolds } from '@red-cup-engineering/purged-walk-forward-fold-service';
import { selectModelCandidate } from '@red-cup-engineering/model-tournament-service';

const mean=xs=>xs.reduce((a,b)=>a+b,0)/xs.length;

// One observation per closed time group. Cross-sectional names do not
// increase the sample size. Bartlett weights give a Newey-West estimate
// of long-run variance. A normal reference is a diagnostic, not a proof.
export function pairedEvidence(excess,block=4) {
  if (!excess.length || !excess.every(Number.isFinite) || !Number.isInteger(block) || block<1)
    throw Error('invalid-paired-series');
  const n=excess.length,average=mean(excess),residuals=excess.map(v=>v-average);
  const lags=Math.min(n-1,block-1);
  const cov=k=>residuals.slice(k).reduce((sum,v,i)=>sum+v*residuals[i],0)/n;
  let variance=cov(0);
  for (let k=1;k<=lags;k++) variance+=2*(1-k/(lags+1))*cov(k);
  const se=n>1 ? Math.sqrt(Math.max(0,variance)/(n-1)) : null;
  const blocks=Math.floor(n/block);
  let wins=0;
  for(let i=0;i<blocks;i++) if(mean(excess.slice(i*block,(i+1)*block))>0) wins++;
  let mass=2**-blocks,tail=0;
  for(let i=0;i<=blocks;i++) {
    if (i>=wins) tail+=mass;
    mass*= (blocks-i)/(i+1);
  }
  return {n,mean:average,lags,se,lower:n>=8 ? average-1.96*se : null,
    blocks,wins,signTail:tail,worst:Math.min(...excess)};
}

function summary(results) {
  let peak=1,wealth=1,maximumDrawdown=0;
  for(const r of results) {
    wealth*=Math.max(0,1+r.net);
    peak=Math.max(peak,wealth);
    maximumDrawdown=Math.max(maximumDrawdown,1-wealth/peak);
  }
  return {excess:mean(results.map(r=>r.excess))||0,maximumDrawdown,
    invested:results.filter(r=>r.traded).length};
}

// Group i is closed when its time coordinate arrives. Predict the next
// group using data ending one complete group BEFORE the decision. Select
// the learning procedure on early folds. Later folds score the procedure
// with the same expanding fit and without reselecting its parameters.
export function compareProcedures(groups,train,score) {
  if (groups.length<7) return;
  const design=formPurgedWalkForwardFolds({coordinates:groups.map(g=>new Date(g.at).toISOString()),
    warmup:4,horizon:1,trainingWindow:8,validationFraction:0.5});
  const models=['ridge','tree'],results={ridge:[],tree:[]};
  for (const fold of design.folds) {
    const fitted=train(groups.slice(fold.trainStart,fold.trainEnd+1));
    for (const method of models) {
      if (!fitted[method]) return;
      results[method].push(score(fitted[method],groups[fold.outcome].rows));
    }
  }
  const split=design.validation.length;
  const candidates=models.map(id=>({id,authorActor:id==='ridge' ?
    'urn:local:deterministic-ridge':'urn:local:cart-regression-v1',
    validation:summary(results[id].slice(0,split)),holdout:summary(results[id].slice(split))}));
  const choice=selectModelCandidate({candidates,
    policy:{metric:'excess',direction:'maximize',maximumHoldoutDrawdown:0.10}});
  const selected=choice.selectedUsingValidationOnly;
  return {selected,purge:design.purge,validation:split,holdout:design.holdout.length,
    candidates,through:design.validation.at(-1).outcomeAt,
    first:design.folds[0],last:design.folds.at(-1),
    evidence:pairedEvidence(results[selected].slice(split).map(r=>r.excess)),
    drawdownPassed:choice.selectionPolicySatisfied};
}
