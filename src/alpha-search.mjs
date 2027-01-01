import { createRecursiveStrategyProgramImprovement } from '@red-cup-engineering/recursive-strategy-program-improvement-service';
import { assayStrategyProgram } from '@red-cup-engineering/strategy-program-synthesis-work-lot-service/strategy-program-candidate-assay';
import { makeNiUri } from '@red-cup-engineering/semiotic-content-address-system';
import { measureHitRateAndExpectancy } from '@red-cup-engineering/transaction-cost-replay-service';
import { seededStream } from '@red-cup-engineering/signcraft/randomization/stream';
import { pairedEvidence } from './validation.mjs';
import { digest,unit } from './experiment.mjs';

const minute=60000,lookback=8,limit=252;
const ni=value=>makeNiUri(Buffer.from(JSON.stringify(value)));
const mean=xs=>xs.reduce((s,x)=>s+x,0)/xs.length;
const mid=q=>(q.ask+q.bid)/2;
const date=t=>new Date(t).toISOString().slice(0,10);
const names=['move','drift','acceleration','range position','peer move','peer gap','peer reversal',
  'market residual','volatility','depth pressure','depth change','spread change','depth recovery'];
const hypotheses=['Beat cash and the lowest friction alternative at double reserves on later observations.',
  'Withdraw the experiment on a missing leg or after four weak forward comparisons.'];

// Prices and fee reserves in millionths of a dollar per venue lot.
// Each frame is a point-in-time universe. No later membership test.
export function marketFrame(at,quotes,stockBars=false) {
  const seen=new Set(),rows=[];
  for(const q of quotes) {
    if(!q.rule || !q.symbol || !q.group || !q.source || seen.has(q.group) ||
       ![q.bid,q.ask,q.time,q.fee].every(Number.isSafeInteger) || q.time>at || at-q.time>90000 ||
       q.bid<=0 || q.ask<q.bid || (!stockBars && q.ask===q.bid) || q.fee<0 ||
       !(q.buySize>=1 && q.sellSize>=1 && Number.isFinite(q.buySize+q.sellSize))) continue;
    seen.add(q.group);
    rows.push({rule:q.rule,symbol:q.symbol,bid:q.bid,ask:q.ask,fee:q.fee,time:q.time,source:q.source,
      close:q.close,pressure:(q.buySize-q.sellSize)/(q.buySize+q.sellSize),depth:q.buySize+q.sellSize});
  }
  return {at,rows};
}

function features(frames,i,stream) {
  const now=frames[i],start=frames[i-lookback];
  if(!start || now.at-start.at>lookback*10*minute || (stream==='stocks' && date(now.at)!==date(start.at))) return [];
  const series=[];
  for(const q of now.rows) {
    if(q.close && q.close<=now.at+10*minute) continue;
    const path=frames.slice(i-lookback,i+1).map(f=>f.lookup.get(q.rule));
    if(path.some((v,j)=>!v || v.symbol!==q.symbol || (j && (v.time<=path[j-1].time || v.time-path[j-1].time>12*minute)))) continue;
    const prices=path.map(mid);
    const moves=prices.slice(1).map((p,j)=>(p-prices[j])/(stream==='contracts'?unit:prices[j]));
    series.push({q,path,prices,moves,change:moves.at(-1)});
  }
  if(series.length<4) return [];
  const market=mean(series.map(s=>s.change));
  const panel=[];
  for(const s of series) {
    // Select a comparison instrument from the seven *previous* moves.
    // The newest paired move is the surprise, never a matching feature.
    const {q,path,prices,moves,change}=s;
    let peer,distance=Infinity;
    for(const other of series) {
      if(s===other) continue;
      let loss=0;
      for(let k=0;k<moves.length-1;k++) loss+=(moves[k]-other.moves[k])**2;
      if(loss<distance) {distance=loss;peer=other;}
    }
    const prev=path.at(-2),lo=Math.min(...prices),hi=Math.max(...prices);
    const raw=[change,mean(moves.slice(-4)),change-moves.at(-2),hi===lo?0:(mid(q)-lo)/(hi-lo),
      peer.change,peer.change-change,peer.change-peer.moves.at(-2),change-market,
      mean(moves.map(Math.abs)),q.pressure,q.pressure-prev.pressure,
      (q.ask-q.bid)/mid(q)-(prev.ask-prev.bid)/mid(prev),Math.log(q.depth/prev.depth)];
    const capital=stream==='contracts'?unit:mid(q);
    panel.push({q,peer:peer.q.symbol,raw,x:[],remaining:q.close?(q.close-now.at)/(5*minute):Infinity,range:(hi-lo)/(q.ask-q.bid+2*q.fee || 1),friction:(q.ask-q.bid+2*q.fee)/capital});
  }
  // Cross-sectional ranks handle incompatible units and tied prices.
  for(let j=0;j<names.length;j++) {
    const sorted=[...panel].sort((a,b)=>a.raw[j]-b.raw[j]);
    for(let k=0;k<sorted.length;) {
      let end=k+1;
      while(end<sorted.length && sorted[end].raw[j]===sorted[k].raw[j]) end++;
      const rank=(k+end-sorted.length)/(sorted.length-1);
      while(k<end) sorted[k++].x.push(rank);
    }
  }
  return panel.sort((a,b)=>a.friction-b.friction || a.q.symbol.localeCompare(b.q.symbol));
}

// A bounded symbolic grammar. Source is assayed, never evaluated. Operate
// on the numeric representation with the same arithmetic during replay.
function score(rule,x) {
  let y=rule.sign*x[rule.first];
  for(const [op,j] of rule.terms) y=op==='+'?y+x[j]:op==='-'?y-x[j]:y*x[j];
  return y;
}
function expression(rule,labels) {
  let y=(rule.sign<0?'-':'')+labels[rule.first];
  for(const [op,j] of rule.terms) y='('+y+' '+op+' '+labels[j]+')';
  return y;
}
function pick(rule,panel,binary) {
  const control=panel.find(row=>row.remaining>=rule.hold+1);
  if(!control) return;
  let best,top=rule.threshold,tied=false;
  for(const row of panel) {
    if(row.remaining<rule.hold+1 || row.friction>rule.maxCost || row.range<(rule.range??0)) continue;
    const signal=score(rule,row.x),strength=binary?Math.abs(signal):signal;
    // An algebraic zero or unresolved rank tie is an abstention.
    if(Math.abs(strength-top)<1e-9) {tied=true;continue;}
    if(strength>top) {top=strength;tied=false;best={...row,side:signal<0?'NO':'buy'};}
  }
  if(!best || tied) return;
  const leg=r=>({rule:r.q.rule,symbol:r.q.symbol,side:best.side});
  return {trade:leg(best),control:leg(control),peer:best.peer};
}

function match(leg,frame,after) {
  const q=frame.lookup.get(leg.rule);
  if(!q || q.symbol!==leg.symbol || q.time<=after || q.time-after>12*minute) return;
  return {at:q.time,source:q.source,fee:q.fee,ask:leg.side==='NO'?unit-q.bid:q.ask,
    bid:leg.side==='NO'?unit-q.ask:q.bid};
}
function returns(a,b,binary) {
  const fees=a.fee+b.fee,net=b.bid-a.ask-fees,capital=(binary?unit:a.ask)+a.fee;
  return {net,fees,capital,bp:10000*net/capital,stress:10000*(net-fees)/capital};
}
function mark(p,frame,binary) {
  if(frame.at<=p.last) return;
  const previous=p.last;
  p.last=frame.at;
  if(frame.at-previous>12*minute) return 'Missing interval';
  if(p.entry && ++p.elapsed<p.hold) return;
  const trade=match(p.trade,frame,previous),control=match(p.control,frame,previous);
  if(!trade || !control) return 'Missing quote';
  if(!p.entry) {p.entry={trade,control};return;}
  p.exit={trade,control};
  const result=returns(p.entry.trade,trade,binary),base=returns(p.entry.control,control,binary);
  p.result={...result,control:base.bp,excess:result.bp-base.bp,relativeStress:result.stress-base.stress};
  return 'Scored';
}
const start=(choice,at,hold)=>({...choice,at,last:at,hold,elapsed:0});
function replay(rule,frames,panels,from,through,binary) {
  const rows=[],actions=[];
  let missing=0;
  for(let i=from;i+rule.hold+1<through;i++) {
    const choice=pick(rule,panels[i],binary);
    if(!choice) continue;
    const p=start(choice,frames[i].at,rule.hold);
    actions.push([i,p.trade.rule,p.trade.side]);
    for(let j=i+1;j<=i+rule.hold+1;j++) if(mark(p,frames[j],binary)) break;
    if(p.result) rows.push(p.result);
    else missing++;
    i+=rule.hold;
  }
  const avg=k=>rows.length?mean(rows.map(r=>r[k])):0;
  const floor=Math.min(avg('stress'),avg('relativeStress'));
  return {trades:actions.length-missing,missing,net:avg('bp'),stress:avg('stress'),excess:avg('excess'),
    objective:floor,actions:digest([rule.hold,actions])};
}

// Learn when a round trip was economically possible before searching
// for direction. Count missed endpoints as failures. All measurements
// end inside the training prefix. The hindsight side never enters a signal.
function opportunityDesigns(frames,panels,cut,binary,cap) {
  const results=[];
  for(const hold of (binary?[1,2,4]:[1,2,4,8,12,24,48])) {
    if(3*(hold+1)>cut-lookback) continue;
    const strata=[0,1,2,4].map(range=>({range,hold,trials:0,possible:0,missing:0,blocks:new Set()}));
    for(let i=lookback;i+hold+1<cut;i++) {
      const f=frames[i],entry=frames[i+1],exit=frames[i+hold+1];
      const continuous=frames.slice(i+1,i+hold+2).every((row,j)=>row.at-frames[i+j].at<=12*minute);
      for(const {q,range,friction,remaining} of panels[i]) {
        if(remaining<hold+1 || friction>cap) continue;
        const a=match(q,entry,f.at),b=match(q,exit,frames[i+hold].at);
        const valid=continuous && a && b;
        const possible=valid && (b.bid-a.ask>a.fee+b.fee || (binary && a.bid-b.ask>a.fee+b.fee));
        for(const cell of strata) {
          if(range<cell.range) break;
          cell.trials++;
          if(!valid) cell.missing++;
          if(possible) {
            cell.possible++;
            cell.blocks.add(Math.floor((i-lookback)/(hold+1)));
          }
        }
      }
    }
    for(const cell of strata) {
      if(cell.trials<12 || cell.blocks.size<2) continue;
      // Penalize small samples and data loss. This is a search priority,
      // never a confidence level or an expected investment return.
      results.push({...cell,blocks:cell.blocks.size,merit:cell.possible/(cell.trials+24)});
    }
  }
  return results.sort((a,b)=>b.merit-a.merit || b.trials-a.trials);
}

// Only the early prefix is visible to the search. The final third is
// evaluated once after selecting a formula, with no position crossing it.
async function breed(s,frames,panels,at) {
  const binary=s.stream==='contracts',width=s.stream==='stocks'?9:names.length;
  const cut=Math.floor(frames.length*2/3);
  const prefix=frames.slice(0,cut).map(f=>[f.at,f.rows]);
  const context=ni(prefix),random=seededStream('search-v1',context,s.round);
  const choose=xs=>xs[random.int(0,xs.length-1)];
  const costs=binary?[.08,.10,.14]:s.stream==='stocks'?[.006,.008,.012]:[.007,.012,.02];
  const designs=opportunityDesigns(frames,panels,cut,binary,costs.at(-1));
  const basis={at,context,through:frames[cut-1].at,screenStart:frames[cut].at,screenEnd:frames.at(-1).at};
  if(!designs.length) {
    s.search={...basis,history:[],examined:0,distinct:0,designs:[]};
    return;
  }
  const programs=designs.slice(0,4);
  const design=()=>{const {hold,range}=choose(programs);return {hold,range};};
  const thresholds=[.05,.5,.9,1.25];
  const feature=()=>random.int(0,width-1);
  const term=()=>[choose(['+','-','*']),feature()];
  const pool=new Map(),signatures=new Set(),seen=new Set(s.retired.map(r=>r.id));
  for(const {rule} of s.retired) if(rule)
    signatures.add(replay(rule,frames,panels,lookback,cut,binary).actions);
  const leaders=[],history=[];
  const labels=names.map((_,i)=>'input.x['+i+']');
  const better=(a,b)=>b.fit.objective-a.fit.objective || b.fit.trades-a.fit.trades;
  const improve=createRecursiveStrategyProgramImprovement({
    synthesizePopulation({generation}) {
      const candidates=[];
      for(let i=0;i<80 && candidates.length<16;i++) {
        const failed=s.retired.at(-1);
        const parents=leaders.length?leaders.slice(0,4):failed?.rule?[failed]:[];
        const parent=parents.length && i%4!==3?choose(parents):null;
        const rule=parent?structuredClone(parent.rule):{first:feature(),sign:binary?1:choose([1,-1]),
          terms:[term()],threshold:choose(thresholds),...design(),maxCost:choose(costs)};
        if(parent) {
          // Change the experiment itself after a failure. Recombine
          // partial formulas, replace an input or change exit timing.
          const mutation=i%6;
          if(!mutation) Object.assign(rule,design());
          else if(mutation===5) rule.threshold=choose(thresholds);
          else if(mutation===1) rule.maxCost=choose(costs);
          else if(mutation===2) rule.first=feature();
          else if(rule.terms.length<4) {
            const other=choose(parents);
            rule.terms.push([choose(['+','-','*']),other.rule.first]);
          } else rule.terms[random.int(0,rule.terms.length-1)]=term();
        }
        if(!programs.some(d=>d.hold===rule.hold && d.range===rule.range)) Object.assign(rule,design());
        if(!generation && failed?.reason==='Costs') rule.maxCost=costs[0];
        if(!generation && failed?.reason==='Lost to control' && parent) rule.first=feature();
        const id=digest([s.stream,rule]);
        if(seen.has(id)) continue;
        seen.add(id);
        const source='export function decide(input){return {score:'+expression(rule,labels)+
          ',range:'+rule.range+',threshold:'+rule.threshold+',hold:'+rule.hold+',maxCost:'+rule.maxCost+'}}';
        pool.set(source,{rule,id,parent:parent?.id??null});
        candidates.push({index:candidates.length,provider:'urn:local:market-formulas',candidate:{strategySource:source}});
      }
      return {candidates};
    },
    assayProgram:assayStrategyProgram,
    replayProgram({source}) {
      const fit=replay(pool.get(source).rule,frames,panels,lookback,cut,binary);
      return {type:'DeterministicStrategyProgramReplay',fit};
    },
    evaluateProgram({authored,replay,assay}) {
      return {...pool.get(authored.candidate.strategySource),program:assay.source,fit:replay.fit};
    },
    selectTournamentWinner({evaluations}) {
      for(const {evaluation:c} of evaluations) {
        if(c.fit.missing || c.fit.trades<3 || signatures.has(c.fit.actions)) continue;
        signatures.add(c.fit.actions);
        leaders.push(c);
      }
      leaders.sort(better);
      const winner=evaluations.find(e=>e.evaluation.id===leaders[0]?.id && e.evaluation.fit.objective>0);
      return {type:'GeneratedStrategyTournamentResult',improvementEstablished:!!winner,winnerIndex:winner?.index};
    },
    recordGeneration({generation,evaluations,residues}) {
      history.push({generation,evaluated:evaluations.length,distinct:leaders.length,leading:leaders[0]?.id});
      return ni([generation,evaluations.length,residues.length,leaders[0]?.id??null]);
    }
  },{discoveryOnly:true});
  const result=await improve({customerActor:'urn:research:'+s.stream,contextProduct:context,
    incumbent:{id:ni(s.retired.at(-1)??'cash')},originalWork:ni([context,s.round]),
    acceptanceSuite:ni(hypotheses),maximumGenerations:3,populationSize:16,maxTokensPerCandidate:512,
    evidenceFacts:[{context}],allowedFeatureDependencies:names.slice(0,width),
    failureHistory:s.retired.slice(-4).map(r=>r.reason)});
  if(result.promotion || result.generations.length!==3) throw Error('invalid-symbolic-search');
  s.search={...basis,history,designs:programs,
    examined:pool.size,distinct:leaders.length};
  s.round++;
  if(!leaders.length) return;
  const best=leaders[0];
  s.active={...best,at,formula:expression(best.rule,names),completed:[],idle:0,
    screen:replay(best.rule,frames,panels,cut,frames.length,binary)};
}

function summary(rows) {
  if(!rows.length) return {n:0};
  const net=rows.map(p=>p.result.bp);
  const {expectancy,hitRate}=measureHitRateAndExpectancy(net);
  const stress=mean(rows.map(p=>p.result.stress)),relative=mean(rows.map(p=>p.result.relativeStress));
  const dates=new Map();
  for(const p of rows) {
    const k=date(p.entry.trade.at);
    if(!dates.has(k)) dates.set(k,[]);
    dates.get(k).push(p.result);
  }
  const lower=key=>pairedEvidence([...dates.values()].map(xs=>mean(xs.map(x=>x[key]))),4).bootstrap?.lower;
  const netFloor=lower('stress'),relativeFloor=lower('relativeStress');
  return {n:rows.length,dates:dates.size,expectancy,hitRate,stress,relative,netFloor,relativeFloor,
    diagnostic:netFloor>0 && relativeFloor>0};
}
function retire(s,at,reason) {
  const a=s.active;
  s.retired=[...s.retired,{at,reason,id:a.id,rule:a.rule,formula:a.formula,forward:summary(a.completed)}].slice(-24);
  delete s.active;
}
const indexed=f=>({...f,lookup:new Map(f.rows.map(r=>[r.rule,r]))});

// Caller supplies sealed prior observations only. Only a new frame can
// open or close a simulated position. History never earns a forward fill.
export async function seek(prior,stream,frame,archive) {
  const s=structuredClone(prior??{version:1,stream,round:0,tail:[],retired:[],recent:[],missed:0});
  if(s.stream!==stream) throw Error('wrong-market');
  if(frame.at<=s.at) return s;
  s.at=frame.at;
  const binary=stream==='contracts',current=indexed(frame);
  if(s.pending) {
    const p=s.pending,done=mark(p,current,binary);
    if(done) {
      delete s.pending;
      if(p.result) {
        s.active.completed=[...s.active.completed,p].slice(-128);
        s.recent=[...s.recent,p].slice(-32);
        const last=summary(s.active.completed.slice(-4));
        if(last.n>=4 && (last.stress<=0 || last.relative<=0))
          retire(s,frame.at,last.stress<=0?'Costs':'Lost to control');
      } else {s.missed++;retire(s,frame.at,done);}
    }
  }
  if(s.active && !s.pending && s.active.rule.range===undefined) retire(s,frame.at,'Opportunity study');
  if(!s.active && (!s.retry || frame.at>=s.retry)) {
    const captured=archive?archive():s.tail;
    const frames=captured.filter(f=>f.at<frame.at).slice(-limit).map(indexed);
    s.retry=frame.at+5*minute;
    if(frames.length>=42) {
      const panels=frames.map((_,i)=>features(frames,i,stream));
      await breed(s,frames,panels,frame.at);
      s.retry=frame.at+(s.active?5:30)*minute;
    }
    if(!s.tail.length && stream!=='stocks') s.tail=frames.slice(-lookback).map(({at,rows})=>({at,rows}));
  }
  s.tail=[...s.tail,frame].slice(-(archive?lookback+1:limit));
  if(s.active && !s.pending) {
    const panel=features(s.tail.map(indexed),s.tail.length-1,stream);
    const choice=pick(s.active.rule,panel,binary);
    if(choice) {
      s.active.idle=0;
      s.pending={...start(choice,frame.at,s.active.rule.hold),id:s.active.id};
    } else if(panel.length && ++s.active.idle>=4) retire(s,frame.at,'No opportunities');
  }
  return s;
}

export function searchResults(s) {
  if(!s) return;
  const a=s.active,p=s.pending;
  return {stream:s.stream,round:s.round,examined:s.search?.examined,distinct:s.search?.distinct,
    missed:s.missed,retired:s.retired.length,reason:s.retired.at(-1)?.reason,
    opportunity:a?s.search.designs?.find(d=>d.hold===a.rule.hold && d.range===a.rule.range):s.search?.designs?.[0],
    active:a && {at:a.at,formula:a.formula,threshold:a.rule.threshold,hold:a.rule.hold,maxCost:a.rule.maxCost,
      screen:a.screen,forward:summary(a.completed)},
    pending:p && {symbol:p.trade.symbol,side:p.trade.side,peer:p.peer,stage:p.entry?'Awaiting exit':'Awaiting entry'},
    last:s.recent.at(-1)?.result};
}
