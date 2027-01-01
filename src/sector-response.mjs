import {fitDeterministicRidge,predictDeterministicRidge} from '@red-cup-engineering/deterministic-ridge-fit-service';
import {digest} from './experiment.mjs';

const interval=300000;
const mean=xs=>xs.reduce((a,b)=>a+b,0)/xs.length;
const fields=['breadth','move','activity'];
const identity=c=>c.group??c.cik??c.rule;
const digital=/\b(?:crypto\w*|bitcoin|ethereum|btc|eth|solana|dogecoin|tokens?)\b/iu;

// Group only identified stocks or contracts with a current sector. A set of
// strikes on one outcome gets the same vote as one independent instrument.
export function sectorCandidates(universe) {
  const seen=new Set();
  return universe.filter(c=>{
    const key=identity(c);
    if(!c.sector || !c.rule || !key || seen.has(key) ||
      digital.test(c.subject+' '+c.sector) || /^KX(?:BTC|ETH|SOLANA|DOGE|CRYPTO)/u.test(c.family??'')) return false;
    seen.add(key);
    return true;
  });
}

function add(map,key,at,start,bp) {
  const g=map.get(key)??{n:0,start,at,breadth:0,move:0,activity:0};
  g.start=Math.min(g.start,start);
  g.at=Math.max(g.at,at);
  g.n++;
  g.breadth+=Math.sign(bp);
  g.move+=Math.max(-500,Math.min(500,bp));
  g.activity+=Number(bp!==0);
  map.set(key,g);
}

function summarize(groups) {
  for(const [key,g] of groups) {
    if(g.n<3) {groups.delete(key);continue;}
    for(const f of fields) g[f]/=g.n;
  }
  return groups;
}

// Compare the source with the other sectors, excluding the destination.
// Subtract the same broad baseline from the outcome in its own period.
function contrast(groups,source,target) {
  const a=groups.get(source);
  const rest=[...groups].filter(([k])=>k!==source && k!==target).map(([,v])=>v);
  if(!a || rest.length<2) return;
  return Object.fromEntries(fields.map(k=>[k,a[k]-mean(rest.map(r=>r[k]))]));
}

function testLink(rows,source,target) {
  const cut=Math.floor(rows.length*2/3);
  const held=rows.slice(cut);
  if(held.length<5) return;
  const train=rows.slice(0,cut).filter(r=>r.end<held[0].start);
  if(train.length<9) return;
  let winner;
  for(const field of fields) {
    if(new Set(train.map(r=>r.x[field])).size<3) continue;
    const model=fitDeterministicRidge({samples:train.map(r=>({features:[r.x[field]||0],target:r.y||0}))});
    const predict=r=>predictDeterministicRidge(model,[r.x[field]||0]);
    const loss=mean(train.map(r=>(r.y-predict(r))**2));
    if(!winner || loss<winner.loss) winner={field,model,predict,loss};
  }
  if(!winner) return;
  const {field,model,predict}=winner;
  const reference=mean(train.map(r=>r.y));
  const flat=mean(held.map(r=>r.y**2));
  const baseline=Math.min(flat,mean(held.map(r=>(r.y-reference)**2)));
  if(!(baseline>0)) return;
  const improvement=1-mean(held.map(r=>(r.y-predict(r))**2))/baseline;
  return {key:source+' → '+target,source,target,field,model,reference,improvement,train:train.length,
    held:held.length,through:held.at(-1).end};
}

/** A discovery screen on the current universe, never historical P&L.
 * Each direction is tested on later market-relative moves. Omit the last
 * two intervals from fitting so a current release cannot pick itself. */
export function sectorScreen(candidates,blocks,now) {
  const directory=new Map(candidates.map(c=>[c.rule,c.sector]));
  const bins=new Map(),seen=new Map();
  for(const block of blocks) for(const [rule,end,delay,bps] of block.rows) {
    const key=directory.get(rule);
    if(!key || !(end<=now && end>=now-7*86400000 && delay>=240000 && delay<=420000) || !Number.isFinite(bps)) continue;
    const bin=Math.floor(end/interval);
    // Response panel rows are ordered per rule. Avoid two votes when
    // irregular exchange timestamps fall in the same interval.
    if(seen.get(rule)===bin) continue;
    seen.set(rule,bin);
    const groups=bins.get(bin)??new Map();
    add(groups,key,end,end-delay,bps);
    bins.set(bin,groups);
  }
  const frames=[...bins].sort(([a],[b])=>a-b).map(([i,map])=>{
    const groups=summarize(map),all=[...groups.values()];
    return {i,groups,start:Math.min(...all.map(g=>g.start)),end:Math.max(...all.map(g=>g.at))};
  }).filter(f=>f.groups.size>=4);
  const latest=frames.at(-1);
  const sectors=[...new Set(directory.values())].sort();
  // Use the same date boundary for every direction. Rank before looking
  // at any of the final third, including other sectors' outcomes.
  const boundary=frames[Math.floor(frames.length*2/3)]?.start;
  const links=[],reserved=new Map();
  for(const source of sectors) for(const target of sectors) {
    if(source===target) continue;
    const rows=[];
    for(let i=0;i<frames.length-4;i++) {
      const a=frames[i],b=frames[i+2];
      if(b.i-a.i!==2 || b.start<a.end || b.end>=latest.start) continue;
      const x=contrast(a.groups,source,target),out=contrast(b.groups,target,source);
      if(x && out) rows.push({start:a.start,end:b.end,x,y:out.move});
    }
    const result=testLink(rows.filter(r=>r.end<boundary),source,target);
    if(result) {
      links.push(result);
      reserved.set(result.key,rows.filter(r=>r.start>=boundary));
    }
  }
  links.sort((a,b)=>b.improvement-a.improvement || a.key.localeCompare(b.key));
  // Only the preselected shortlist can consume the final observations.
  // Keep its original order, even when the first choice fails.
  for(const link of links.slice(0,5)) {
    if(link.improvement<=0) break;
    const rows=reserved.get(link.key);
    if(rows.length<5) continue;
    const error=predict=>mean(rows.map(r=>(r.y-predict(r))**2));
    const reference=Math.min(error(()=>0),error(()=>link.reference));
    const loss=error(r=>predictDeterministicRidge(link.model,[r.x[link.field]||0]));
    link.check={n:rows.length,gain:reference>0?1-loss/reference:null,passed:loss<reference};
    link.through=rows.at(-1).end;
  }
  return {frames:frames.length,eligible:directory.size,groups:sectors.length,links,latest};
}

// Retain a route while it gathers comparable forward windows. After
// repeated missed books, or a complete unproductive trial, rotate it.
export function chooseSector(screen,history) {
  const groups=Map.groupBy(history,r=>r.link?.key);
  const rank=link=>{
    const rows=groups.get(link.key)??[];
    const n=rows.length,missing=rows.filter(r=>r.missing).length;
    const measured=rows.filter(r=>r.side);
    if(missing>=3 && missing>n/2) return -2;
    if(n>=32 && measured.reduce((net,r)=>net+r.sides[r.side].stress,0)<=0) return -1;
    return n>0 && n<32?3:link.check?.passed?2:Number(link.improvement>0);
  };
  return screen.links.slice().sort((a,b)=>rank(b)-rank(a))[0];
}

export function sectorObservation(link,frame,now,evidence) {
  if(!frame || !link || !(frame.start>link.through && now>=frame.end && now-frame.end<interval)) return;
  if([...frame.groups].some(([key,g])=>key!==link.target && now-g.at>=interval)) return;
  const x=contrast(frame.groups,link.source,link.target);
  if(!x) return;
  const prediction=predictDeterministicRidge(link.model,[x[link.field]||0]);
  const key=digest([link.key,frame.i]);
  return {asset:'Sectors',feed:'Sector response',event:frame.end,observed:now,expiry:frame.end+interval,
    values:{...x,prediction},release:true,accession:key,source:evidence,
    formation:{at:frame.end,groups:[...frame.groups],link}};
}

// Live stock quotes can arrive before the historical five-minute sweep.
// A gap, a new listing, or a repeated timestamp breaks the pair.
export function quoteFrame(candidates,old,quotes,now) {
  const groups=new Map();
  for(const c of candidates) {
    const a=old.get(c.rule),b=quotes.get(c.rule);
    if(!a || !b || a.rule!==c.rule || b.rule!==c.rule ||
      !(b.at<=now && b.at>now-60000 && b.at-a.at>=240000 && b.at-a.at<=360000)) continue;
    const mid=q=>(q.sides.buy.bid+q.sides.buy.ask)/2;
    if(!(mid(a)>0 && mid(b)>0)) continue;
    add(groups,c.sector,b.at,a.at,10000*(mid(b)/mid(a)-1));
  }
  summarize(groups);
  if(groups.size<4) return;
  const values=[...groups.values()];
  return {i:Math.floor(now/interval),groups,start:Math.min(...values.map(g=>g.start)),end:Math.max(...values.map(g=>g.at))};
}
