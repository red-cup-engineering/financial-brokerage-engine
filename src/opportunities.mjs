import {opportunity} from './event-study.mjs';
import {exitsFor} from './release-study.mjs';
import {conditionScreens,exposureId} from './conditions.mjs';
import {diagnosis,minimum,sample} from './edge.mjs';
import {digest,unit} from './experiment.mjs';
import {pairedEvidence} from './validation.mjs';
import {allocate} from './allocation.mjs';
export {sectorCandidates,sectorScreen,chooseSector,sectorObservation,quoteFrame} from './sector-response.mjs';

const words=text=>new Set((text.toLowerCase().match(/[a-z]{3,}/gu)??[])
  .map(w=>w.replace(/ies$/u,'y').replace(/([^as])s$/u,'$1')).filter(w=>!['the','and','for','with'].includes(w)));
const average=xs=>xs.reduce((a,b)=>a+b,0)/xs.length;

// Join full city names and, for property disclosures, their state. A
// weather observation is a proxy. Only the contract's settlement rule pays.
export function stationLinks(sites,candidates,locations) {
  const byCity=new Map();
  for(const site of sites) {
    const list=byCity.get(site.city)??[];
    list.push(site);
    byCity.set(site.city,list);
  }
  const selected=new Map();
  for(const c of candidates) {
    for(const place of c.city?[{city:c.city}]:locations.get(c.cik)??[]) {
      const same=(byCity.get(place.city)??[]).filter(s=>!place.state || place.state===s.state);
      if(!same.length || new Set(same.map(s=>s.state)).size!==1) continue;
      const site=same.sort((a,b)=>a.rank-b.rank || a.id.localeCompare(b.id))[0];
      const entry=selected.get(site.id)??{site,candidates:[]};
      if(entry.candidates.some(x=>x.key===c.key)) continue;
      const mechanism=c.city?'Local temperature updates the possible daily extreme':
        'Severe local conditions could interrupt '+place.kind;
      entry.candidates.push({...c,mechanism,place});
      selected.set(site.id,entry);
    }
  }
  return [...selected.values()].sort((a,b)=>a.site.id.localeCompare(b.site.id)).slice(0,24);
}

// Match only airports whose operational status changed. Location is a
// hypothesis about exposure, never a substitute for a settlement reading.
export function airportLinks(traffic,sites,candidates,places) {
  const affected=sites.filter(s=>traffic.changed.includes(s.id.slice(1)));
  const links=stationLinks(affected,candidates,places);
  const bySymbol=new Map(links.flatMap(({site,candidates})=>candidates.map(c=>[c.symbol,{...c,
    mechanism:'Airport disruption near '+site.city+' could reflect local weather or interrupt operations',
    airport:site.id,registry:site.registry}])));
  return candidates.map(c=>bySymbol.get(c.symbol)??c);
}

// Keep short, attributable operational passages. A generic word such as
// "disruption" or a reference to corporate jet expenses is insufficient.
const aviationChannel=/\b(?:air (?:freight|cargo|passenger|transportation|travel demand)|passenger (?:revenue|traffic)|commercial airlines?|flight (?:schedules?|routings?|delays?|cancellations?)|airline operations)\b/iu;
const regionalPower=/\b(?:ERCOT|Texas)\b[^.!?]{0,100}\b(?:electricity|power|generation|grid|megawatts?)\b|\b(?:electricity|power|generation|grid|megawatts?)\b[^.!?]{0,100}\b(?:Texas|ERCOT)\b/iu;

export function operatingChannels(text) {
  const list=[];
  for(const [asset,pattern] of [['Airports',aviationChannel],['Dispatch',regionalPower]]) {
    const match=pattern.exec(text);
    if(!match) continue;
    const excerpt=text.slice(Math.max(0,match.index-85),match.index+match[0].length+85);
    if(!/\b(?:divested|discontinued|formerly|no longer)\b/iu.test(excerpt)) list.push({asset,text:excerpt});
  }
  return list;
}

export function operatingLinks(source,candidates,documents) {
  const byIssuer=new Map();
  for(const doc of documents) for(const passage of doc.channels)
    if(passage.asset===source.asset) byIssuer.set(doc.cik,passage);
  return candidates.map(c=>{
    const witness=byIssuer.get(c.cik);
    return witness?{...c,passages:[witness,...c.passages??[]]}:c;
  });
}

// Station-specific evidence, reported transmission channels and measured
// responses compete. A word like "weather" cannot link two distant markets.
function transmission(source,c,terms,hit) {
  if(c.mechanism) return c.mechanism;
  if(source.traffic) {
    if(c.cik && /\b(?:air ?lines?|airways)\b/iu.test(c.subject)) return 'Airline traffic proxy from issuer name';
    if(c.cik && hit && aviationChannel.test(hit.text)) return 'Disclosed air traffic or freight channel';
    if(!c.cik && /\b(?:airports?|airlines?|flights?|air passengers?)\b/iu.test(c.subject)) return 'Air traffic named in contract';
    return;
  }
  if(source.asset==='Dispatch' && c.cik) {
    if(hit && regionalPower.test(hit.text)) return 'Disclosed regional power exposure';
    if(c.sector==='Utilities' && /\b(?:electric|power|energy)\b/iu.test(c.subject))
      return 'Utility industry proxy only, Texas exposure unverified';
    return;
  }
  if(source.grid) {
    if(source.asset==='Dispatch' && c.region==='TX' && c.city)
      return 'Texas wind and solar output could signal local weather';
    if(c.city && source.asset==='NewYork' && c.city==='New York') return 'Temperature drives local cooling and heating demand';
    if(c.city && source.asset==='Texas' && c.region==='TX') return 'Regional electricity demand responds to temperature';
    if(hit && /\b(?:power|electricity|utility|generation)\b/iu.test(hit.text) &&
      (['Texas','Dispatch'].includes(source.asset)?/\b(?:Texas|ERCOT)\b/iu:/\b(?:New York|NYISO)\b/iu).test(hit.text))
      return 'Disclosed regional power exposure';
    return;
  }
  if(!terms.length) return;
  if(c.cik) return hit?.channel || (hit?'Issuer disclosure':undefined);
  return terms.some(w=>!['price','new','consumer','rate','city','weather','labor'].includes(w))?
    'Measurement named in contract':undefined;
}

// Count distinct UTC dates. Nearby decisions may share a single move.
// Assess the deployed selection procedure against cash at twice fees and
// against delayed entry, using the same preselected side and horizon.
export function replication(rows,tests=1,archive) {
  const days=new Map();
  for(const r of rows) if(r.side && Number.isFinite(r.received)) {
    const q=r.sides[r.side],day=Math.floor(r.received/86400000);
    const group=days.get(day)??[];
    group.push(q);
    days.set(day,group);
  }
  if(archive) {
    days.clear();
    for(const d of archive) days.set(d.date,[{filled:!d.failed,net:d.net/d.n,
      stress:d.stress/d.n,wait:(d.net-d.lead)/d.n}]);
  }
  const n=days.size;
  const pending={days:n,tests,passed:false};
  if(n<16) return pending;
  const dates=[...days].sort(([a],[b])=>a-b).map(([,g])=>g);
  if(dates.some(g=>g.some(q=>!q.filled || q.reason))) return pending;
  const check=fn=>pairedEvidence(dates.map(g=>average(g.map(fn))),2);
  const stress=check(q=>q.stress),lead=check(q=>q.net-q.wait);
  const lower=Math.min(stress.bootstrap.lower,lead.bootstrap.lower);
  const adjusted=Math.min(1,Math.max(stress.signTail,lead.signTail)*tests);
  return {...pending,lower,adjusted,passed:lower>0 && adjusted<=.05};
}

// This is a research budget, never an account weight. Score one prospective
// payoff per observation and arm. Do not pick a profitable exit after the fact.
export function track(rows,tests=1,archive,conditions) {
  const chosen=rows.filter(r=>r.side);
  const returns=chosen.map(r=>r.sides[r.side]);
  const costs=rows.map(r=>r.sides[r.side??(r.sides.buy?'buy':'yes')]);
  const net=returns.length?average(returns.map(x=>x.net)):null;
  const stress=returns.length?average(returns.map(x=>x.stress)):null;
  const lead=returns.length?average(returns.map(x=>x.net-x.wait)):null;
  const miss=costs.filter(x=>!x.filled || x.reason).length;
  const screen=replication(rows,tests,archive);
  const gain=conditions?.passed && chosen.length>=4 && !returns.some(x=>x.reason)?
    Math.max(0,Math.min(stress,lead,conditions.floor))*chosen.length/(rows.length+8):0;
  return {trials:rows.length,chosen:chosen.length,net,stress,lead,miss,gain,screen,conditions};
}

export function budget(logs,now,streams=Object.keys(logs).length) {
  const sources=Object.entries(logs).map(([asset,log])=>{
    const screens=conditionScreens(log.days,now,streams);
    const trials=Map.groupBy(log.history.filter(r=>r.link),r=>exposureId(r.feed,r.link.key));
    const records=[...trials].map(([id,rows])=>track(rows,streams,undefined,screens.get(id)));
    return {asset,...(records.sort((a,b)=>b.gain-a.gain)[0]??track([]))};
  });
  const weights=sources.some(r=>r.gain>0)?
    allocate(sources.map(r=>r.gain),sources.map(r=>1/Math.sqrt(1+r.chosen)),'public-release-research').weights:[];
  // Two standing inquiries per arrival. Award one extra measurement to
  // the strongest surviving source. Retain a challenger after failure.
  const highest=Math.max(0,...sources.map((r,i)=>weights[i]??0));
  return Object.fromEntries(sources.map((r,i)=>[r.asset,{...r,weight:weights[i]??0,
    slots:highest>0 && weights[i]===highest?3:2}]));
}

// Look for market-adjusted responses without any text or industry match.
// Use the first full price interval that starts after each receipt. One
// interval contributes at most once per instrument and release series.
// These are proposals only. The future depth experiment scores them.
export function responses(observations,blocks,cutoff=Infinity) {
  const receipts=observations.slice(-32).sort((a,b)=>a.observed-b.observed);
  if(receipts.length<8) return new Map();
  // Ignore intervals without a prior eligible measurement before
  // materializing a cross section. Match equities on exact bar boundaries.
  const frames=new Map();
  for(const block of blocks) for(const [key,end,delay,bps] of block.rows) {
    if(end>=cutoff || end-delay<receipts[0].observed || !receipts.some(r=>r.observed<=end-delay && r.expiry>end-delay)) continue;
    const bin=delay===300000?end:Math.round(end/60000)*60000;
    const frame=frames.get(bin)??new Map();
    frame.set(key,{start:end-delay,end,bps});
    frames.set(bin,frame);
  }
  const pairs=new Map(),seen=new Set();
  for(const [,frame] of [...frames].sort(([a],[b])=>a-b)) {
    if(frame.size<4) continue;
    const market=[...frame.values()].map(q=>q.bps).sort((a,b)=>a-b)[Math.floor(frame.size/2)];
    for(const [key,q] of frame) {
      const event=receipts.findLast(r=>r.observed<=q.start && r.expiry>q.start);
      if(!event || seen.has(key+'/'+event.accession)) continue;
      seen.add(key+'/'+event.accession);
      const series=pairs.get(key)??[];
      series.push({values:event.values,y:q.bps-market,at:q.end});
      pairs.set(key,series);
    }
  }
  const out=new Map();
  for(const [key,series] of pairs) {
    // Choose one measurement using only the earlier prefix. Test that
    // frozen line on the suffix against the training-period mean return.
    // Never switch to a runner-up when the winner fails on later data.
    if(series.length<8) continue;
    const cut=Math.floor(2*series.length/3);
    const train=series.slice(0,cut),later=series.slice(cut);
    let best;
    for(const field of new Set(train.flatMap(x=>Object.keys(x.values)))) {
      const data=train.filter(x=>Number.isFinite(x.values[field]));
      if(data.length<5 || data.filter(r=>r.y!==0).length<3) continue;
      const x=average(data.map(r=>r.values[field])),y=average(data.map(r=>r.y));
      let xx=0,xy=0,yy=0;
      for(const r of data) {
        const a=r.values[field]-x,b=r.y-y;
        xx+=a*a;xy+=a*b;yy+=b*b;
      }
      if(!(xx>0 && yy>0)) continue;
      const corr=xy/Math.sqrt(xx*yy);
      const strength=Math.abs(corr)*data.length/(data.length+12);
      if(strength>(best?.strength??0)) best={field,corr,strength,x,y,slope:xy/xx,n:data.length};
    }
    if(!best) continue;
    const {field,corr,strength,x,y,slope,n}=best;
    const test=later.filter(r=>Number.isFinite(r.values[field]));
    const benchmark=test.reduce((s,r)=>s+(r.y-y)**2,0);
    const loss=test.reduce((s,r)=>s+(r.y-y-slope*(r.values[field]-x))**2,0);
    if(test.length>=3 && loss<benchmark) out.set(key,{field,corr,strength,n:n+test.length,
      held:test.length,improvement:1-loss/benchmark,through:test.at(-1).at,
      slope,center:x,intercept:y,residualBp:Math.sqrt(loss/test.length)});
  }
  return out;
}

// When even perfect timing would have failed, ask whether the price
// response is slower. Freeze a separate relationship identity, so the
// short series cannot count toward either learning or proving the long one.
function extend(source,prior,key) {
  const exits=exitsFor(source.asset);
  if(exits.at(-1)!==210000) return;
  const id=JSON.stringify(['slow',key]);
  const existing=prior.get(id)?.at(-1)?.link.extension;
  if(existing) return existing;
  const group=prior.get(key);
  if(!group || group.length<12) return;
  const rows=sample(group,{feed:source.feed,received:Infinity},exits)
    .filter(r=>r.id && !r.missing && r.horizons.every(h=>h.later)).slice(-12);
  if(rows.length!==12 || !rows.every(r=>{
    const best=opportunity(r);
    return best!==null && best<=0;
  })) return;
  return {key:id,original:key,windows:rows.length,through:rows.at(-1).received,
    observations:digest(rows.map(r=>r.id))};
}

export function shortlist(source,candidates,history,number,slots=2,signals=new Map(),days={},screens=new Map()) {
  const vocabulary=words(source.topic+' '+source.feed);
  const prior=new Map();
  for(const r of history) if(r.link && r.feed===source.feed) {
    const set=prior.get(r.link.key)??[];
    set.push(r);
    prior.set(r.link.key,set);
  }
  const epoch=Math.floor((number-1)/10);
  const frequencies=new Map();
  const ranked=candidates.map(candidate=>{
    const {sector,subject,passages=[]}=candidate;
    const extension=extend(source,prior,candidate.key);
    const key=extension?.key??candidate.key;
    const match=text=>[...words(text)].filter(w=>vocabulary.has(w));
    const direct=match(candidate.cik?sector:subject+' '+sector);
    const response=signals.get(candidate.rule);
    const evidence=source.traffic?passages.filter(p=>aviationChannel.test(p.text)):
      source.asset==='Dispatch'?passages.filter(p=>regionalPower.test(p.text)):passages;
    const hits=evidence.map(p=>({...p,terms:match(p.text)})).filter(p=>p.terms.length || p.asset===source.asset)
      .sort((a,b)=>b.terms.length-a.terms.length);
    const hit=hits.find(p=>p.asset===source.asset)??hits[0],terms=[...new Set([...direct,...(hit?.terms??[])])];
    for(const term of terms) frequencies.set(term,(frequencies.get(term)??0)+1);
    const support=(hit?.asset && hit.asset===source.asset?6:hit?2:0)+(response?.strength??0)*12;
    const mechanism=transmission(source,candidate,terms,hit);
    const record=track(prior.get(key)??[],Math.max(1,prior.size),days[JSON.stringify(['exposure',source.feed,key])],screens.get(exposureId(source.feed,key)));
    const reason=diagnosis(prior.get(key)??[]);
    // Keep one viable question in the rotation through a full split
    // and eight subsequent decisions. The other slot keeps exploring.
    const group=prior.get(key)??[],last=group.at(-1);
    const exits=last?.horizons?.map(h=>h.hold);
    const windows=exits?.length?sample(group,{feed:source.feed,received:Infinity},exits).length:0;
    const replicating=windows>0 && windows<minimum+8 && record.miss<=record.trials/2;
    const failed=(windows>=minimum+8 || record.trials>=6 && record.miss>record.trials/2) && !record.gain;
    const priority=record.gain>0?1000+record.gain:failed?-record.trials:
      support+(replicating?32+windows:extension?32:0)+Number(record.trials>0)/4-record.miss/(record.trials+1);
    const link={key,sector,subject,terms,response,mechanism,reason,...(extension && {extension}),
      ...(candidate.airport && {airport:candidate.airport,registry:candidate.registry}),
      exposure:candidate.place?.code?candidate.place:undefined,witness:candidate.place?.source??hit?.source,
      excerpt:candidate.place?.excerpt??hit?.text.slice(0,240),
      tested:record.trials,windows,chosen:record.chosen,net:record.net,score:record.gain};
    const penalty=reason==='Unreliable depth'?8:reason==='No repricing'?5:reason==='Costs dominate'?2:0;
    return {candidate,link,priority:priority+(mechanism?10:0)-penalty,tie:digest([source.feed,epoch,key])};
  }).filter(r=>r.link.mechanism || r.link.response);
  for(const r of ranked) if(r.priority>=0 && !r.link.score) {
    // Weight a rare shared term above generic words such as "price".
    for(const term of r.link.terms)
      r.priority+=Math.log1p(candidates.length/frequencies.get(term))/2;
  }
  const order=(a,b)=>b.priority-a.priority || a.tie.localeCompare(b.tie);
  ranked.sort(order);
  const result=[];
  function pick(pool,method) {
    for(const item of pool) {
      if(result.some(r=>r.candidate.symbol===item.candidate.symbol || r.link.key===item.link.key)) continue;
      result.push({candidate:item.candidate,link:{...item.link,method}});
      break;
    }
  }
  if(!ranked.length) return {size:candidates.length,responses:signals.size,matches:0,result};
  pick(ranked,ranked[0].link.score>0?'Forward winner':ranked[0].link.mechanism?'Evidence search':'Measured response');
  // A different sector can win even when no words match. Keep it in
  // place long enough to estimate a response, then rotate by release.
  const other=ranked.filter(r=>r.link.sector!==result[0]?.link.sector);
  const pool=other.some(r=>r.link.key!==result[0]?.link.key)?other:[...ranked];
  const measured=ranked.filter(r=>r.link.response && r.link.key!==result[0]?.link.key && r.priority>=0);
  if(measured.length && number%3!==0)
    pick(measured.sort((a,b)=>b.link.response.strength-a.link.response.strength),'Measured response');
  else pick(pool.sort((a,b)=>a.tie.localeCompare(b.tie)),'Alternative exposure');
  if(slots>2) pick(ranked,'Replication');
  return {size:candidates.length,responses:signals.size,matches:ranked.filter(x=>x.link.terms.length).length,result};
}

// Market expectations are prices in the traded unit. Never subtract a
// probability or share price from a physical measurement.
export function priceSignal(row,target,prior,received,before,link) {
  const q=prior.sides.yes??prior.sides.buy;
  const mid=(q.ask+q.bid)/2;
  const values={...row.values,spreadBp:10000*(q.ask-q.bid)/mid,
    hurdleBp:10000*(q.ask-q.bid+q.entryFee+q.exitFee)/(target.binary?unit:mid)};
  if(target.binary) {
    values.impliedYes=mid/unit;
    values.breakEvenYes=(q.ask+q.entryFee)/unit;
  } else if(target.previous>0) values.sinceCloseBp=10000*(mid/target.previous-1);
  values.ageSeconds=(received-row.event)/1000;
  values.stressHurdleBp=10000*(q.ask-q.bid+2*(q.entryFee+q.exitFee))/(target.binary?unit:mid);
  const old=before?.sides.yes??before?.sides.buy;
  const valid=old && before.rule===prior.rule && before.at<row.observed &&
    before.time<=before.at && row.observed-before.time<300000;
  if(valid) values.repricedBp=10000*(mid-(old.bid+old.ask)/2)/(target.binary?unit:mid);
  const effect=translation(link?.exposure,row);
  if(effect) Object.assign(values,effect);
  const response=link?.response;
  if(response && response.through<row.observed && Number.isFinite(values[response.field]))
    values.marketRelativeBp=response.intercept+response.slope*(values[response.field]-response.center);
  return {...row,values,received,...(valid && {before})};
}

// Mechanical change in USD at unchanged local activity. Revenue and
// expense effects have different denominators and cannot be added.
export function translation(exposure,row) {
  if(!exposure || exposure.code!==row.code || !(row.raw?.perUSD>0)) return;
  const previous=row.expectations?.estimates.find(x=>x.field==='perUSD' && x.method==='last');
  if(!(previous?.expected>0)) return;
  const translationBp=10000*(previous.expected/row.raw.perUSD-1);
  const values={translationBp};
  for(const k of ['revenue','cost']) if(Number.isFinite(exposure[k])) {
    values[k+'GrossBp']=translationBp*exposure[k];
    if(Number.isFinite(exposure.hedged)) values[k+'ScenarioBp']=values[k+'GrossBp']*(1-exposure.hedged);
  }
  return values;
}

export {acquisition,forecast,expectations,decision,execution,resolveForecast} from './operating-models.mjs';
export {learnProbabilities,calibration,rivalViews,comparison,nextHold,rankHolds,recordRound} from './issuer-learning.mjs';
