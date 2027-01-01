import { synthesizeRegressionProgram } from '@red-cup-engineering/strategy-program-synthesis-work-lot-service/regression-program';
import { predictRegressionTree } from '@red-cup-engineering/computer-inference-engine/regression-tree';
import { unit,digest } from './experiment.mjs';

const minimum=8;
const mean=values=>values.reduce((s,x)=>s+x,0)/values.length;
const tests=['Earn positive returns at twice the cost reserve on later quotes',
  'Beat buying and exposure matching on the same later opportunities'];
const directions=p=>p.binary?['buy','no']:['buy'];

// All features are available at the first corroborated book. A YES/NO
// pair describes two alternatives for one opportunity, never two dates.
function inputs(p,side) {
  const {bid,ask}=p.entry,sign=side==='buy'?1:-1;
  const scale=10000/p.capital,mid=(bid+ask)/2;
  const forecasts=Object.values(p.fair);
  const consensus=mean(forecasts);
  const edge=name=>sign*scale*((p.fair[p.family+' / '+name]??consensus)-mid);
  return {
    'spread':scale*(ask-bid),'price':scale*(side==='buy'?ask:unit-bid),
    'consensus':sign*scale*(consensus-mid),'dispersion':scale*(Math.max(...forecasts)-Math.min(...forecasts)),
    'matched':edge('matched'),'linked residual':edge('linked')-edge('matched'),
    'local':edge('local'),'common':edge('common'),'placebo':edge('placebo'),
    'volatility':p.volatility?.p90??0,'named':Number(p.family==='Named')
  };
}
const vector=(p,side,features)=>{
  const x=inputs(p,side);
  return features.map(key=>x[key]);
};

export function challengeSide(p) {
  const {tree,features}=p.challenge;
  let best='cash',score=0;
  for(const side of directions(p)) {
    const value=predictRegressionTree(tree,vector(p,side,features));
    if(value>score) {score=value;best=side;}
  }
  return best;
}

function diagnostic(rows,name) {
  const net=[],stress=[],excess=[],matched=[];
  let trades=0;
  for(const p of rows) {
    const arms=name?[p.rows[name]]:Object.keys(p.fair).map(k=>p.rows[k]);
    const scale=10000/p.capital;
    const value=mean(arms.map(r=>r.net));
    net.push(scale*value);
    stress.push(scale*mean(arms.map(r=>r.stress)));
    excess.push(scale*(value-p.rows.benchmark.net));
    matched.push(scale*(value-p.rows[p.family+' / matched'].net));
    trades+=Number(arms.some(r=>r.side!=='cash'));
  }
  return {trades,n:rows.length,net:mean(net),stress:mean(stress),aboveBuy:mean(excess),aboveMatched:mean(matched)};
}

// Synthesis is a discovery expense. A frozen program starts with zero
// observations. Only the existing forward selector can promote it.
export function investigate(log,at,payoff) {
  const study=log.discovery??={version:1,generation:0,failed:[],status:'Collecting later books'};
  const history=log.recent.filter(p=>p.horizon==='30 min' && p.done<at && p.rows && !p.incomplete &&
    p.rows[p.family+' / matched']).sort((a,b)=>a.done-b.done);
  const active=study.active;
  const fresh=history.filter(p=>active?p.challenge?.id===active.id:p.done>(study.through??0));
  if(fresh.length<minimum || study.checked===fresh.at(-1).id) return;
  study.checked=fresh.at(-1).id;
  const sample=fresh.slice(-minimum);
  const diagnosis=diagnostic(sample,active?.name);
  study.diagnosis=diagnosis;
  if(Math.min(diagnosis.stress,diagnosis.net,diagnosis.aboveBuy,diagnosis.aboveMatched)>0) {
    study.status='Continue forward comparison';
    return;
  }
  const reason=!diagnosis.trades?'Abstained throughout':diagnosis.net<=0?'Lost after costs':
    diagnosis.stress<=0?'Failed doubled costs':'Failed relative comparison';
  const failure={name:active?.name??'Original methods',reason,diagnosis,evidence:sample.map(p=>p.id)};
  study.failed=[...study.failed,failure].slice(-8);
  delete study.active;
  study.through=history.at(-1).done;
  // Switch the explanatory variables after a failed revision. Depth,
  // thresholds, split order and leaf forecasts are fitted to sealed data.
  const generation=++study.generation;
  const features=generation%2 ? ['spread','price','consensus','dispersion','volatility','linked residual']:
    ['matched','local','common','placebo','named','linked residual','spread'];
  const groups=history.map(p=>({at:p.done,rows:directions(p).map(side=>({
    x:vector(p,side,features),y:10000*payoff(p,p.exit,false,side).stress/p.capital
  }))}));
  const program=synthesizeRegressionProgram({subject:'method-returns',features,groups,failures:study.failed,
    incumbent:active?.program??null,generation,tests,depth:history.length<24?1:2});
  if(!program) {study.status='No varying fit · collect later observations';return;}
  const id=digest([features,program.tree]);
  if(study.tried?.includes(id)) {study.status='Repeated fit · collect later observations';return;}
  study.tried=[...(study.tried??[]),id].slice(-32);
  study.active={id,at,through:study.through,name:'Revision '+generation,features,tree:program.tree,
    program:program.program,call:program.call,context:program.context,training:history.map(p=>p.id)};
  study.status='Testing on later books';
}

export function discoveryReport(log) {
  const d=log.discovery;
  if(!d) return;
  const a=d.active;
  return {status:d.status,generation:d.generation,reason:d.failed.at(-1)?.reason,
    parent:d.failed.at(-1)?.name,diagnosis:d.failed.at(-1)?.diagnosis,
    active:a && {name:a.name,at:a.at,through:a.through,trained:a.training.length,
      split:a.features[a.tree.feature],tested:log.recent.filter(p=>p.horizon==='30 min' &&
        p.challenge?.id===a.id && p.rows).length}};
}
