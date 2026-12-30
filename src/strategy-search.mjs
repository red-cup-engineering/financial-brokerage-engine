import { synthesizeRegressionProgram } from '@red-cup-engineering/strategy-program-synthesis-work-lot-service/regression-program';
import { predictRegressionTree } from '@red-cup-engineering/computer-inference-engine/regression-tree';
import { evidenceSplit } from './discovery-lineage.mjs';
import { pairedEvidence, compareProcedures } from './validation.mjs';
import { successor } from './campaign.mjs';
import { digest, fit, unit } from './experiment.mjs';

// Grammar over adapter-supplied, decision-time facts. The same expression
// is evaluated by the discovery screen and the frozen forward rule.
export const features = {
  us:['volume shock','range','five-bar move','relative move','sixty-bar move','drawdown','volatility','opening gap'],
  issuers: ['SEC margin forecast','absolute daily move','daily move','log price'],
  daily: ['fund weight','absolute daily move','daily move','log price'],
  intraday: ['queue imbalance','relative spread','book move','EUR midpoint'],
  books: ['queue imbalance','relative spread','book move','YES midpoint'],
  contracts: ['queue imbalance','relative spread','price move','contract midpoint'],
  stocks: ['queue imbalance','relative spread','price move','margin forecast'],
  crypto: ['queue imbalance','relative spread','price move'],
  margins: ['sales growth','operating margin','year-over-year change'],
};
const mean = a => a.reduce((s,v) => s + v,0) / a.length;
const terms = ({ i,j,form,columns },x) => {
  if (form==='panel') return columns.map(i=>x[i]);
  const a = x[i], b = x[j];
  if (form === 'linear') return [a];
  if (form === 'curve') return [a,a*a];
  if (form === 'joint') return [a,b];
  return [a,b,a*b];
};
function* grammar(stream) {
  const names = features[stream];
  for (const [n,name] of names.entries()) {
    const i = n + 1;
    yield { i, form:'linear', name };
    yield { i, form:'curve', name:'extremes of ' + name };
    for (let j = i + 1; j <= names.length; j++) {
      yield { i,j, form:'joint', name:name + ' plus ' + names[j-1] };
      yield { i,j, form:'interaction', name:name + ' × ' + names[j-1] };
    }
  }
}
const vector = (model,x) => [1,...terms(model.rule,x).map((v,i) =>
  Math.max(-4,Math.min(4,(v-model.center[i])/model.scale[i])))];
// On later searches allow the tree to partition joint feature space.
function factors(x,terms) {
  if (!terms) return x.slice(1);
  return terms.map(([i,j])=>j ? Math.max(-1e9,Math.min(1e9,x[i]*x[j])) : x[i]);
}
// The second dimension conditions an empirical return distribution on
// a market regime. Estimate cuts and shrink cell means using the fit
// prefix alone. Unobserved combinations predict no edge.
function partition(cuts,x) { return cuts.filter(c=>x>c).length; }
function region(rule,x) {
  return partition(rule.left,x[rule.i])*(rule.right.length+1)+partition(rule.right,x[rule.j]);
}
function regimes(stream,training,trigger) {
  const names=features[stream],rules=[];
  const quantiles=(i,levels)=>{
    const xs=training.map(([x])=>x[i]).sort((a,b)=>a-b);
    const cuts=levels.map(p=>xs[Math.floor((xs.length-1)*p)]);
    return [...new Set(cuts)].filter(x=>x<xs.at(-1));
  };
  for(let i=1;i<=names.length;i++) for(let j=1;j<=names.length;j++) {
    if(i===j || (trigger==='costs' && i!==2 && j!==2)) continue;
    const left=quantiles(i,trigger==='unstable'?[0.5]:[0.25,0.75]),right=quantiles(j,[0.5]);
    if(!left.length || !right.length) continue;
    rules.push({form:'regime',i,j,left,right,name:names[i-1]+' by '+names[j-1]+' regime'});
  }
  return rules;
}
export function estimate(model,x) {
  if (model.members) return mean(model.members.map(m=>estimate(m,x)));
  if (model.rule.form==='regime') return model.returns[region(model.rule,x)];
  if (model.program) return predictRegressionTree(model.program.tree,factors(x,model.program.terms));
  const values = vector(model,x);
  return model.weights.reduce((s,w,i) => s + w * values[i],0);
}
function train(rule,data) {
  if (rule.form==='regime') {
    const cells=Array.from({length:(rule.left.length+1)*(rule.right.length+1)},()=>[]);
    for(const [x,y] of data) cells[region(rule,x)].push(y);
    if (cells.filter(c=>c.length>=4).length<2) return null;
    return {rule,returns:cells.map(c=>c.length<4?0:c.reduce((s,y)=>s+y,0)/(c.length+8))};
  }
  const values = data.map(([x]) => terms(rule,x));
  const center = values[0].map((_,i) => mean(values.map(v => v[i])));
  const scale = center.map((m,i) => Math.sqrt(mean(values.map(v => (v[i]-m)**2))));
  if (scale.some(s => !(s > 1e-9))) return null;
  const model = { rule,center,scale };
  const rows = data.map(([x,target]) => ({ x:vector(model,x), target, prior:0 }));
  model.weights = fit(rows,center.length+1);
  return model;
}

// Diagnostic only. Rank return forecasts on later discovery groups, reserving
// the actual delayed fills, absolute costs and cash constraints for forward tests.
function diagnostic(model,rows,forecast) {
  const scores = rows.map(([x,y]) => ({ x,y,p:estimate(model,x) }));
  if (forecast) return mean(scores.map(({ y,p }) => y*y - (y-p)**2));
  const top = scores.sort((a,b) => b.p-a.p).slice(0,Math.ceil(scores.length/5));
  const baseline = Math.max(0,mean(scores.map(r => r.y)));
  return mean(top.map(r => r.y - (model.rule.daily ? 0.002 : r.x[2]))) - baseline;
}
// Rank first, then leave rejected slots in cash. Net forecasts already
// include the original fees. Only use the decision book for the hurdle.
export function shortlist(model,rows,policy) {
  return rows.map(({ x,key,...rest })=>{
    const value=estimate(model,x);
    const hurdle=policy.multiple*policy.stress(x);
    const bound=policy.payout?.(x,policy.multiple);
    return { ...rest,key,value,hurdle,invest:value>hurdle && (bound?.feasible ?? true),
      ...(bound && {ceiling:bound.ceiling}) };
  }).sort((a,b)=>b.value-a.value || a.key.localeCompare(b.key))
    .slice(0,Math.min(policy.limit,Math.ceil(rows.length/5)));
}
export function simulate(model,rows,policy) {
  const panel=rows.map(([x,net,stress],i)=>({ key:String(i).padStart(4,'0'),x,net,stress }));
  const slots=shortlist(model,panel,policy);
  // Old examples lack realized stress. Use the decision estimate
  // for those discovery examples only.
  const value=mean(slots.map(r=>r.invest ? r.net-(r.stress ?? r.hurdle/policy.multiple) : 0));
  return { net:value,excess:value-Math.max(0,mean(panel.map(r=>r.net))), traded:slots.some(r=>r.invest) };
}
// Reserve the last third of discovery groups for comparing rules. Keep
// the learned splits frozen even if the candidate wins that screen.
export function synthesize(stream,groups,recent,trigger,generation) {
  return fitTree(stream,groups.slice(0,Math.floor(groups.length*2/3)),recent,trigger,generation);
}
function fitTree(stream,groups,recent,trigger,generation) {
  if (stream==='margins' || groups.length<4) return null;
  const names=[...features[stream]],terms=names.map((_,i)=>[i+1]);
  const width=names.length;
  for(let i=1;i<=width;i++) for(let j=i+1;j<=width;j++) {
    if (terms.length>=16) break;
    if (trigger==='costs' && i!==2 && j!==2) continue;
    terms.push([i,j]);
    names.push(names[i-1]+' × '+names[j-1]);
  }
  const sample=groups.map(g=>({at:g.at,rows:g.rows.map(([x,y])=>({x:factors(x,terms),y}))}));
  if (sample.reduce((n,g)=>n+g.rows.length,0)<8) return null;
  const depth=trigger==='unstable' ? 1 : trigger==='idle' || trigger==='costs' ? 3 : 2;
  const program=synthesizeRegressionProgram({subject:stream,features:names,groups:sample,
    failures:[{trigger,recent}],incumbent:recent.at(-1) ?? null,generation,depth,
    tests:['Reject a rule that loses after stressed fees','Reject a rule that fails to beat cash and the panel']});
  if (!program) return null;
  return {rule:{form:'tree',name:'Tree on '+names[program.tree.feature]+' · '+program.program.slice(-9),
    i:terms[program.tree.feature][0],...(terms[program.tree.feature][1] && {j:terms[program.tree.feature][1]}),daily:stream==='daily'},program:{...program,terms}};
}

function pooledRegimes(stream,data,trigger) {
  const members=regimes(stream,data,trigger).map(r=>train(r,data)).filter(Boolean);
  if (members.length<2) return null;
  return {rule:{form:'regimes',name:'Pooled conditional means',daily:stream==='daily'},members};
}

// Ridge, conditional means and a generated tree are distinct learning
// procedures. Refit on each permitted prefix. The comparison never grants
// order authority or replaces the prospective qualification stages.
export function compareSearch(stream,groups,policy) {
  return compareProcedures(groups,earlier=>{
    const data=earlier.flatMap(g=>g.rows);
    const columns=features[stream].map((_,i)=>i+1)
      .filter(i=>data.some(([x])=>x[i]!==data[0][0][i]));
    const ridge=columns.length && train({form:'panel',columns},data);
    return {ridge,regimes:pooledRegimes(stream,data,'initial'),tree:fitTree(stream,earlier,[],'initial',1)};
  },(model,rows)=>simulate(model,rows,policy));
}

export function propose(stream,groups,recent,trigger,policy,generation=1) {
  const forecast = stream === 'margins';
  const cut = Math.floor(groups.length*2/3);
  const training = groups.slice(0,cut).flatMap(g => g.rows);
  const evaluation = groups.slice(cut);
  const board = [];
  const learned=synthesize(stream,groups,recent,trigger,generation);
  const comparison=learned && !forecast && groups.every(g=>g.rows.length) ?
    compareSearch(stream,groups,policy ?? {multiple:1,limit:5,stress:x=>x[2]}) : undefined;
  const lineage=forecast ? null : evidenceSplit(stream,groups,cut);
  const rules=[...grammar(stream)];
  if (!forecast) rules.push(...regimes(stream,training,trigger));
  const pooled=forecast ? null : pooledRegimes(stream,training,trigger);
  if (pooled) rules.push(pooled.rule);
  if (learned) rules.push(learned.rule);
  for (const rule of rules) {
    if (stream==='daily') rule.daily=true;
    const model = rule===learned?.rule ? learned : rule===pooled?.rule ? pooled : train(rule,training);
    if (!model) continue;
    if (policy) {
      for (const multiple of [1,2]) {
        const trials=evaluation.map(g=>simulate(model,g.rows,{...policy,multiple}));
        const scores=trials.map(t=>t.excess);
        board.push({ rule,multiple,score:mean(scores),worst:Math.min(...scores),
          traded:trials.filter(t=>t.traded).length,repeated:recent.includes(rule.name),
          responsive:trigger==='idle' ? ['interaction','curve','tree','regime'].includes(rule.form) : true });
      }
      continue;
    }
    const scores = evaluation.map(g => diagnostic(model,g.rows,forecast));
    const score = mean(scores);
    const worst = Math.min(...scores);
    const repeated = recent.includes(rule.name);
    // Following an unstable result, rank by worst period. After a cost
    // failure prefer models explicitly conditioning on spread.
    const responsive = trigger === 'costs' ? rule.i === 2 || rule.j === 2 :
      trigger === 'idle' ? ['interaction','curve','tree','regime'].includes(rule.form) :
      trigger === 'unstable' ? ['linear','joint','tree','regime'].includes(rule.form) : true;
    board.push({ rule,score,worst,repeated,responsive });
  }
  board.sort((a,b) => Number(a.repeated)-Number(b.repeated) ||
    (policy && trigger==='idle' ? b.traded-a.traded : 0) || Number(b.responsive)-Number(a.responsive) ||
    (trigger === 'unstable' ? b.worst-a.worst : b.score-a.score) || b.score-a.score);
  // Use early fold ranking to break economically tied discovery scores.
  if (comparison && ['tree','regimes'].includes(comparison.selected)) {
    const top=board[0];
    const index=board.findIndex(r=>r.rule.form===comparison.selected && r.score===top.score &&
      r.worst===top.worst && r.responsive===top.responsive && r.repeated===top.repeated && r.traded===top.traded);
    if (index>0) board.unshift(...board.splice(index,1));
  }
  const first = board[0];
  if (!first || first.repeated) return null;
  const selected=first.rule===learned?.rule;
  return { ...(comparison && {comparison}),...(lineage && {lineage}),
    model:selected ? learned : first.rule===pooled?.rule ? pooled : train(first.rule,first.rule.form==='regime'?training:groups.flatMap(g=>g.rows)),board,
    ...(learned && { synthesis:{ ...learned.program,selected,
      score:board.find(row=>row.rule===learned.rule).score } }),
    ...(policy && { multiple:first.multiple }),
    screen:policy ? 'Stressed slot return over cash and equal weight' : stream==='daily' ? 'Top fifth stressed price return vs cash and equal weight' : forecast ? 'Reduction in squared error versus zero' : 'Top fifth net return less spread and positive average return',
    split:groups[cut-1].at, evidence:digest(groups) };
}

const validation = 24, holdout = 48;
export const design = Object.freeze({ validation, holdout, block:4, budget:4, minGroups:8,
  window:12, minLabels:60, minCoverage:0.6, perGroup:64 });
export function startSearch(stream) {
  if (!['contracts','stocks','crypto'].includes(stream)) throw Error('unknown-research-stream');
  return { stream, total:0, labels:0, attempts:0, screened:0, history:[], groups:[],
    active:null, registryVersion:2, trigger:'initial', action:'Collecting discovery groups' };
}
function learn(search,wave,rows) {
  const { groups } = search;
  const n = Math.min(design.perGroup,rows.length);
  groups.push({ at:wave.at,sources:[digest([search.stream,wave.at])], count:wave.count, missing:wave.missing,
    rows:Array.from({ length:n },(_,i) => rows[Math.floor(i*rows.length/n)]) });
  if (groups.length > design.window) groups.shift();
}
function coverage(w) { return w.count / Math.max(1,w.count+w.missing); }
const rationale = {
  initial:'Rank new rules on the later discovery groups',
  coverage:'Rebuild the sample after a coverage failure',
  idle:'Test nonlinear responses after too few fills',
  costs:'Condition on spread after costs erased the advantage',
  benchmark:'Replace a rule that failed to beat uniform allocation',
  unstable:'Prefer simpler rules with stronger worst-period scores',
  holdout:'Start a new search without fitting to holdout outcomes',
};
export function register(search,at,source) {
  if (search.active || at < search.resumeAt) return;
  const groups = search.groups.filter(g => g.count >= 3 && coverage(g) >= design.minCoverage);
  const labels = groups.reduce((n,g) => n+g.rows.length,0);
  if (groups.length < design.minGroups || labels < design.minLabels) {
    search.action = `Collect fresh discovery evidence · ${groups.length}/8 groups · ${labels} labels (60 minimum)`;
    return;
  }
  const parent = search.history.at(-1);
  const recent = search.history.slice(-Math.max(1,search.attempts % design.budget)).map(h => h.name);
  const proposal = propose(search.stream,groups,recent,search.trigger,undefined,search.attempts+1);
  if (!proposal) {
    search.action = 'Wait for variation in new discovery data';
    return;
  }
  const number = ++search.attempts;
  const alpha = 0.05/(number*(number+1));
  const horizon = Math.max(holdout,design.block*(4+Math.ceil(-Math.log2(alpha))));
  search.screened += proposal.board.length;
  const rule = { stream:search.stream, number, parent:parent?.id ?? null, at, source,
    objective:'One-hour long-only net P&L after stress versus cash and uniform allocation',
    rationale:rationale[search.trigger], alpha, design:{ ...design, holdout:horizon, replication:24, shadow:24, eligible:24 }, ...proposal };
  search.active = { id:digest(rule), ...rule, phase:'validation', validation:[], holdout:[] };
  search.action = 'Test the frozen rule on new quotes';
}
export function summarize(waves) {
  const sum = key => waves.reduce((n,w) => n+w[key],0);
  return { groups:waves.length, traded:waves.filter(w => w.fills).length,
    fills:sum('fills'), missed:sum('missed'), missing:sum('missing'),
    net:sum('net')/unit, stress:sum('stress')/unit, uniform:sum('uniform')/unit };
}
function assess(waves,alpha) {
  const result = summarize(waves);
  if (waves.some(w => w.selectedGap || coverage(w) < design.minCoverage)) return 'coverage';
  if (result.traded < waves.length/2) return 'idle';
  if (result.stress <= 0) return 'costs';
  if (result.stress <= result.uniform) return 'benchmark';
  const evidence=pairedEvidence(waves.map(w=>(w.stress-Math.max(0,w.uniform))/unit),design.block);
  if (alpha ? evidence.signTail>alpha || !(evidence.lower>0) || !(evidence.bootstrap?.lower>0) : evidence.wins<4) return 'unstable';
  return 'pass';
}
export function closeGroup(search,wave,rows,source) {
  const active = search.active;
  search.total++;
  search.labels += wave.count;
  if (!active || active.phase === 'validation') learn(search,wave,rows);
  if (active) {
    if (wave.at <= (active.lastClosed ?? 0)) throw Error('non-forward-observation');
    active.lastClosed = wave.at;
    if (wave.at <= active.at || wave.at <= (active[active.phase].at(-1)?.at ?? active.validation.at(-1)?.at ?? 0))
      throw Error('non-forward-observation');
    const phase = active.phase, sample = active[phase];
    sample.push(wave);
    if (sample.length < active.design[phase] && !wave.selectedGap && coverage(wave) >= design.minCoverage) return;
    const verdict = assess(sample,phase === 'holdout' ? active.alpha : null);
    const next = successor(phase,verdict,active.number,wave.at);
    if (verdict === 'pass') {
      active.completed ??= {};
      active.completed[phase] = { ...summarize(sample),
        excessDollars:pairedEvidence(sample.map(w=>(w.stress-Math.max(0,w.uniform))/unit),design.block) };
      active.phase = next.phase;
      active[active.phase] = [];
      active.design[active.phase] ??= 24;
      active.error = Math.sqrt(mean(sample.map(r => r.mse ?? 0)));
      search.action = next.action;
      return;
    }
    if (next.resumeAt) search.resumeAt = next.resumeAt;
    search.action = next.action;
    const outcome = verdict === 'coverage' ? 'inconclusive' : 'rejected';
    search.history.push({ id:active.id, name:active.model.rule.name, number:active.number,
      registered:active.at, at:wave.at, phase, outcome, verdict, [phase]:summarize(sample),
      validation:summarize(active.validation), holdout:summarize(active.holdout) });
    search.history = search.history.slice(-8);
    search.trigger = outcome === 'inconclusive' ? 'coverage' :
      phase === 'holdout' ? 'holdout' : verdict;
    if (phase !== 'validation' || verdict === 'coverage' || search.attempts % design.budget === 0) search.groups = [];
    search.active = null;
  }
  register(search,wave.at,source);
}
export function searchReport(search) {
  const { active,groups,...report } = search;
  if (!active) return { ...report, discovery:groups.length };
  const { board,validation,holdout,replication,shadow,eligible,...rule } = active;
  return { ...report, active:{ ...rule, alternatives:board.slice(1,5), winner:board[0],
    validation:summarize(validation), holdout:{ groups:holdout.length }, progress:active[active.phase].length, goal:active.design[active.phase] } };
}
