import { investigateSource } from './source-research.mjs';
import { digest } from './experiment.mjs';
import { createTypedMark,defineSchemaType,referenceOf } from '@red-cup-engineering/typed-content';
import { createSignGraph,querySignGraph } from '@red-cup-engineering/signgraph/semantic-graph';

const type=defineSchemaType({$id:'https://schemas.561.group/financial/EconomicEntity.json',
  type:'string',title:'Economic entity',description:'Scoped identifier in an issuer investigation'});
const relations=['reportsSupplyTo','owesDeliveryTo','issues','reports','tests','competes','mentions','quotes','settles','investigates','exposed','measures','challenges'].map(id=>({
  id,subjectTypes:[type.id],objectTypes:[type.id],witnessTypes:[type.id]}));

// Keep the edges with their witnesses, so a later investigation can
// traverse from a publisher to a driver without parsing descriptions.
export function relationships(q,extension=[]) {
  const links=[],cells=new Map();
  function mark(id) {
    if(!cells.has(id)) {
      const r=createTypedMark(type,id);
      if(!r.ok) throw Error('invalid-relationship');
      cells.set(id,r.value);
    }
    return referenceOf(cells.get(id));
  }
  const issuer='CIK/'+q.cik,market='Instrument/'+q.asset;
  links.push([issuer,'issues','Filing/'+q.filing,q.source],[market,'quotes',issuer,q.market.source]);
  for(const host of q.settlement??[]) links.push(['Publisher/'+host,'settles',market,q.directory]);
  for(const h of q.rivals) {
    const id='Model/'+h.id;
    links.push([issuer,'reports','Concept/'+h.tag,q.source],[id,'tests','Concept/'+h.tag,q.source]);
    if(h.partner) links.push([id,'tests','Concept/'+h.partner,q.source]);
    for(const lead of h.leads) {
      links.push(['Publisher/'+lead.host,'mentions',id,lead.source]);
      if(lead.topic) links.push([id,'investigates','Topic/'+lead.topic,lead.source]);
    }
  }
  links.push(['Model/'+q.rivals[0].id,'competes','Model/'+q.rivals[1].id,q.source]);
  links.push(...extension);
  const unique=[...new Map(links.map(row=>[JSON.stringify(row),row])).values()];
  const edges=unique.map(([s,predicate,o,w])=>({subject:mark(s),predicate,object:mark(o),witness:mark('Receipt/'+w)}));
  const graph=createSignGraph({relations,edges,cells:[...cells.values()]});
  if(!graph.ok || !querySignGraph(graph.value,mark(issuer),'reports').length) throw Error('invalid-economic-graph');
  return {id:graph.value.id,links:unique};
}

// Use a shared suffix of the fiscal history. Fit both single drivers and
// joint transmissions. No test outcome or headline ranks the equations.
export function contest(s,evidence) {
  const {measures,latest,received,base}=evidence;
  const seen=new Set();
  const pool=measures.filter(m=>m.rows.length>=17)
    .sort((a,b)=>b.rows.length-a.rows.length || a.tag.length-b.tag.length || a.tag.localeCompare(b.tag))
    .filter(m=>!seen.has(m.name) && seen.add(m.name)).slice(0,6);
  if(pool.length<2) return;
  const n=Math.min(...pool.map(m=>m.rows.length));
  const candidates=[];
  for(const [i,m] of pool.entries()){
    const part=m.rows.slice(-n);
    for(const other of [null,...pool.slice(i+1)]) {
      const rows=other?part.map((r,j)=>{
        const row=other.rows.at(j-n);
        if(row.source!==r.source) throw Error('unaligned-accessions');
        return {...r,driver:r.driver*row.driver};
      }):part;
      const name=m.name+(other?' × '+other.name:'');
      const key=m.tag+(other?' × '+other.tag:'');
      const study=investigateSource(s,key,rows,received);
      if(!study) continue;
      const memory=s.methods.find(v=>v.name===name);
      const prior=memory?memory.sum/(memory.n+10):0;
      const rank=study.skill+0.2*prior;
      candidates.push({study,m,other,name,rank,prior});
    }
  }
  candidates.sort((a,b)=>b.rank-a.rank||a.name.localeCompare(b.name));
  const best=candidates[0];
  if(!best) return;
  const independent=candidates.filter(c=>c.m.name!==best.m.name && c.m.name!==best.other?.name &&
    c.other?.name!==best.m.name && (!c.other||c.other.name!==best.other?.name));
  // Challenge the winner with a different channel that disagreed on
  // the selection dates. The last impulse can fall inside the reserved block.
  const disagreement=c=>c.study.residuals.reduce((sum,v,i)=>sum+(v-best.study.residuals[i])**2,0);
  const rival=independent.sort((a,b)=>disagreement(b)-disagreement(a))[0]??
    candidates.find(c=>c!==best && !c.other);
  if(!rival) return;
  const rivals=[best,rival].map(({m,other,study,name,prior})=>{
    const sales=base*(1+latest.growth+study.forecast);
    const channel=m.reason+(other?' together with '+other.reason:'');
    const direction=study.forecast>=0?'accelerate':'slow';
    const claim=study.key+' may reflect '+channel+'. Sales growth would '+direction+' by '+
      (Math.abs(study.forecast)*100).toFixed(2)+' percentage points.';
    return {id:digest([evidence.source,study.vintage,study.model]),name,tag:m.tag,partner:other?.tag,
      query:m.query,claim,model:study.model,lineage:study.lineage,prior,skill:study.skill,
      audit:study.holdout,forecast:study.forecast,sales,residuals:study.residuals,
      falsifier:'Larger squared forecast error than unchanged growth on the next original filing.'};
  });
  if(rivals.some(r=>!(r.sales>0))) return;
  return {rivals,screened:candidates.length};
}
