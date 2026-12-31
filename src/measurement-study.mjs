import { investigateSource } from './source-research.mjs';
import { estimate } from './economic-research.mjs';
import { digest } from './experiment.mjs';

const day=86400000;
const mechanisms={
  'oil prices':['Fuel bills crowd out spending or reduce volumes','Surcharges pass higher fuel costs to customers'],
  'interest rates':['Debt service constrains expansion','Borrowers invest ahead of further rate increases'],
  'exchange rate':['A stronger dollar reduces translated sales','Cheaper imported inputs support higher volumes'],
  'consumer prices':['Price resistance reduces quantities sold','Price increases raise nominal receipts'],
  employment:['Payroll costs limit capacity','Growing household income lifts demand'],
  'retail sales':['Customers substitute away from this issuer','Stronger consumer spending raises orders'],
  'industrial production':['Competitors add excess supply','Utilization reflects stronger orders']
};

// Screen revised vintages for hypotheses only. Compare the same consecutive
// fiscal quarters. A missing month never becomes a zero or an adjacent lag.
function impulse(series,r,lag) {
  const m=new Date(r.at),month=m.getUTCFullYear()*12+m.getUTCMonth()-lag;
  const now=series.points.find(p=>p.month===month),prior=series.points.find(p=>p.month===month-3);
  if(!now||!prior||now.end>r.available||prior.end>=now.end) return;
  return series.unit==='percent'?now.value-prior.value:prior.value>0?now.value/prior.value-1:undefined;
}

function peerImpulse(peer,r) {
  const i=peer.history.findLastIndex(v=>v.available<r.available);
  const p=peer.history[i],prev=peer.history[i-1];
  if(!prev||r.available-p.available>130*day||Math.abs((p.at-prev.at)/day-91)>21||prev.available>=p.available) return;
  return p.growth-prev.growth;
}

// An industry code alone only nominates a control. Require reproducible
// co-movement on the training prefix, or a named lead in the filing,
// before testing an interaction. Never consult selection or audit dates.
function linkage(peer,history,changes) {
  if(peer.passage) return 'Named in filing';
  if(peer.broad) return;
  const n=history.length-2,split=n-Math.max(3,Math.floor(n/5));
  const cut=Math.floor(split*2/3);
  const signs=[];
  for(let i=1;i<=cut;i++) {
    const product=(history[i].growth-history[i-1].growth)*changes[i];
    if(Number.isFinite(product) && product!==0) signs.push(Math.sign(product));
  }
  const aligned=signs.filter(v=>v>0).length;
  if(signs.length>=8 && Math.max(aligned,signs.length-aligned)>=0.75*signs.length)
    return aligned+' of '+signs.length+' training changes moved together';
}

function outcome(q,forecast,residuals) {
  if(q.market.strike==null) return q.baseline+forecast;
  const threshold=q.market.strike/q.base-1-q.baseline;
  return (1+residuals.filter(r=>forecast+r>threshold).length)/(residuals.length+2);
}

export function screen(s,q,driver,series,peer,at) {
  const history=q.history.slice(-21);
  const gap=history.findLastIndex((r,i)=>i && (Math.abs((r.at-history[i-1].at)/day-91)>21 ||
    r.available<=history[i-1].available));
  if(gap>0) history.splice(0,gap);
  const result={tested:[],rejected:0,quarters:history.length,term:driver.name,at,
    peer:peer && {cik:peer.cik,name:peer.issuer,reason:peer.reason,passage:peer.passage,source:peer.source},vintage:'exploratory'};
  if(history.length<17 || history.at(-1).id!==q.filing ||
    history.some(r=>r.available>at)) return result;
  const ranked=[];
  function fit(key,x,series,lag,interaction=false) {
    const rows=history.map((r,i)=>{
      const next=history[i+1];
      return {at:r.at,available:r.available,source:r.id,driver:x[i],local:r.growth,
        ...(next && {target:next.growth-r.growth,labelAt:next.available})};
    });
    const study=investigateSource(s,key,rows,at);
    if(!study||!Number.isFinite(study.forecast)||Math.abs(study.forecast)>=1+q.baseline) {result.rejected++;return;}
    const {skill,forecast,holdout,residuals,model,lineage,vintage}=study;
    const prior=s.lab.learning?.find(p=>p.key===key);
    const rank=skill+(prior?.sum??0)/(10+(prior?.n??0));
    const item={key,interaction,source:series?.source??peer.source,label:series?.label??peer.issuer,lag,skill,rank,forecast,audit:holdout,
      prediction:outcome(q,forecast,residuals),equation:model.equation};
    result.tested.push(item);
    if(series) ranked.push({item,series,model,lineage:lineage.id,vintage,residuals,x,input:study.x});
    else result.peer.test=item;
  }
  const peerChanges=peer && history.map(r=>peerImpulse(peer,r));
  if(peer) {
    fit('peer/'+peer.cik,peerChanges);
    result.peer.link=linkage(peer,history,peerChanges);
  }
  for(const z of series) {
    const exposure=q.document.drivers.find(d=>d.name===z.term);
    const foreignOnly=/\b(?:Europe|Asia|China|Brazil|India|Canada|Mexico|Japan|foreign markets)\b/iu.test(exposure?.quote) &&
      !/United States|domestic|U\.S\./iu.test(exposure.quote);
    if((foreignOnly && z.term!=='exchange rate') || !q.document.drivers.some(d=>d.name===z.term)||z.frequency!=='monthly'||z.geography!=='US'||z.at>at||!z.unit||
      z.points.at(-1).end>at||at-z.points.at(-1).end>75*day) {result.rejected++;continue;}
    for(const lag of [1,2,4]) {
      const key=[z.term,z.provider,z.dataset,z.series,lag].join('/');
      const changes=history.map(r=>impulse(z,r,lag));
      fit(key,changes,z,lag);
      if(result.peer?.test && result.peer.link && ranked.at(-1)?.item.key===key) fit(key+'/interaction/'+peer.cik,changes.map((v,i)=>v*peerChanges[i]),z,lag,true);
    }
  }
  const best=ranked.sort((a,b)=>b.item.rank-a.item.rank||a.item.key.localeCompare(b.item.key))[0];
  if(!best) return result;
  const {item,series:z,model,lineage,vintage,residuals,x}=best;
  if(item.interaction) result.withoutPeer=ranked.find(r=>r.item.key===item.key.split('/interaction/')[0]).item;
  // Contrast the fitted path with the same local growth and the opposite
  // sequence of shocks. Recompute interactions, including acceleration.
  const u=best.input;
  const counter=estimate(model,{...u,impulse:-u.impulse,lag:-u.lag,
    divergence:-u.impulse-u.local,acceleration:-u.acceleration});
  const delta=impulse(z,history.at(-1),item.lag),sign=Math.sign(delta*(item.forecast-counter));
  if(!sign || Math.abs(counter)>=1+q.baseline) return result;
  result.term=z.term;
  driver=q.document.drivers.find(d=>d.name===z.term);
  const competing=ranked.find(r=>r.series.term!==z.term);
  if(competing) result.competitor={...competing.item,term:competing.series.term,source:competing.series.source};
  const explanations=mechanisms[driver.name].slice();
  const mitigate=driver.passages?.find(p=>p.role==='offset');
  if(mitigate && /hedg/iu.test(mitigate.quote)) explanations[1]='Hedges offset the pressure on revenue';
  if(mitigate && /fixed.rate/iu.test(mitigate.quote)) explanations[1]='Fixed rates insulate expansion plans from repricing';
  const pressure=driver.passages?.find(p=>p.role==='pressure');
  const offset=driver.passages?.find(p=>p.role==='offset');
  const conditions=item.interaction?' when '+peer.issuer+' sales growth '+(peerChanges.at(-1)>0?'accelerates':'slows'):'';
  const claims=explanations.map((text,i)=>({text:text+conditions,evidence:(i?offset:pressure)?.quote}));
  const opposite=outcome(q,counter,residuals);
  const end=new Date(q.end),month=end.getUTCFullYear()*12+end.getUTCMonth()-item.lag;
  const measured=z.points.filter(p=>p.month===month||p.month===month-3);
  const dates=measured.map(p=>p.date);
  result.best={...item,delta,counter,dates,measured,model,lineage,vintage,sign,claims,opposite,
    question:'Does '+z.label+' at a '+item.lag+'-month lag'+(item.interaction?' combined with '+peer.issuer+' sales growth':'')+
      ' predict the next report better than '+(item.interaction?'the same measure alone':competing?.item.label??'unchanged sales growth')+'?',
    series:{...z,points:z.points.slice(-4)},features:digest([x,history.map(r=>r.id)])};
  return result;
}
