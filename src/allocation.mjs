import { allocateMandatePortfolio } from '@red-cup-engineering/mandate-portfolio-allocation-service';
import { jointKellyForScenarioReturns, continuousKellyFraction, kellyFraction, recordKellyFraction } from '@red-cup-engineering/position-sizing-service';
import { unit } from './experiment.mjs';

// Use index keys. Symbols, event names and broker IDs are external data.
// Cash stays unassigned after sizing, capacity limits or rounding.
export function allocate(scores, uncertainty, id, maximumWeight=1) {
  const indexed = values => Object.fromEntries(values.map((v,i)=>[String(i),v]));
  return allocateMandatePortfolio({ scores:indexed(scores), uncertainty:indexed(uncertainty),
    mandate:{type:'PortfolioAllocationMandate',id,maximumWeight,grossLimit:1,leverageLimit:1,shorting:false} });
}

// A settlement probability and a one-hour return have different units.
// Use the reduced edge after the mandate's error allowance. A return
// forecast's completed-stage RMSE is a risk proxy over that horizon.
function riskLimit(f,margin) {
  if (!(margin>0)) return 0;
  if (f.horizon==='binary') {
    const paid=(f.limit+f.fee)/unit;
    if (paid>=1 || paid+f.edge>1+1e-12) return 0;
    return kellyFraction({winProbability:Math.min(1,paid+margin),payoffRatio:(1-paid)/paid});
  }
  if (f.horizon==='contracts' && (f.limit+f.fee)*(1+margin)>unit) return 0;
  return continuousKellyFraction({drift:margin,volatility:Math.max(f.uncertainty,1e-6)});
}

export function sizeTargets(rows,grant,capital,budget) {
  const allocation=allocate(rows.map(r=>Math.max(0,r.rate)),rows.map(r=>r.risk),grant.id);
  const scale=grant.goal==='conservative' ? 0.25 : 0.5;
  return rows.map(({forecast:f,margin,cost},i)=>{
    const weight=allocation.weights[i];
    const fraction=Math.max(0,Math.min(1,riskLimit(f,margin)))*scale;
    const allowance=Math.min(budget,Math.floor(capital*Math.min(weight,fraction)));
    const quantity=Math.min(grant.units,f.capacity,Math.floor(allowance/cost));
    return {trial:f.trial,symbol:f.symbol,margin,weight,fraction,allowance,quantity};
  });
}

// For a simulated portfolio, size against the discovery returns including
// losing groups. The upstream estimator includes an additional loss tail.
export function discoveryAllocation(slots,returns,id) {
  const {fraction}=recordKellyFraction({returns,floor:Math.min(-1,...returns)});
  const plan=allocate(slots.map(s=>s.invest ? s.value-s.hurdle : 0),
    slots.map(s=>s.hurdle),id,1/Math.max(1,slots.length));
  const weights=slots.map((_,i)=>plan.weights[i]*fraction*0.5);
  return {fraction,weights,cash:1-weights.reduce((a,b)=>a+b,0)};
}

// Scenario rows preserve simultaneous moves rather than assuming that
// separate forecasts diversify. With sparse overlap stress every leg in
// the same direction. Add a synchronized wipeout and individual failures.
// These are policy stress weights, not calibrated probabilities.
export function basketRisk(rows,grant,capital,budget,limits) {
  const chosen=[];
  const eligible=rows.map((r,i)=>({...r,i})).filter(r=>limits[r.i].quantity>0)
    .sort((a,b)=>b.rate-a.rate || a.forecast.symbol.localeCompare(b.forecast.symbol));
  for (const item of eligible) {
    const f=item.forecast;
    if(chosen.some(({forecast:q})=>q.symbol===f.symbol || q.group===f.group)) continue;
    chosen.push(item);
    if(chosen.length>=grant.positions) break;
  }
  const n=chosen.length;
  if (!n) return {targets:[],risk:{reason:'No affordable positive edge'}};
  const histories=chosen.map(({forecast:f})=>new Map((f.history ?? []).filter(([at,y])=>
    Number.isSafeInteger(at) && at<f.at && Number.isFinite(y)).slice(-24)));
  const dates=[...histories[0].keys()].filter(t=>histories.every(h=>h.has(t)));
  const aligned=dates.length>=8;
  const means=histories.map(h=>aligned ? dates.reduce((s,t)=>s+h.get(t),0)/dates.length : 0);
  const nominal=chosen.map(r=>Math.min(1,r.rate));
  const residuals=aligned ? dates.map(t=>histories.map((h,i)=>h.get(t)-means[i])) :
    [-1,1].map(sign=>chosen.map(r=>sign*Math.max(0.05,r.risk)));
  const scenarios=residuals.map(v=>({probability:0.98/residuals.length,
    returns:v.map((x,i)=>Math.max(-1,Math.min(1,nominal[i]+x)))}));
  scenarios.push({probability:0.01,returns:nominal.map(()=>-1)});
  for (let i=0;i<n;i++) scenarios.push({probability:0.01/n,returns:nominal.map((r,j)=>i===j ? -1 : r)});
  const risk={aligned:dates.length,method:aligned?'Synchronous returns':'Common shock',scenarios:scenarios.length};
  const constraints=chosen.map(({i},j)=>({coefficients:chosen.map((_,k)=>Number(k===j)),
    cap:Math.min(limits[i].allowance/capital,0.5*budget/capital)}));
  if (!budget || !capital) return {targets:[],risk:{...risk,reason:'No remaining capital'}};
  let fit;
  try {
    fit=jointKellyForScenarioReturns({scenarios,budget:budget/capital,constraints,maxIterations:500,tolerance:1e-8});
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
  }
  if (!fit?.converged || !fit.fractions.every(Number.isFinite))
    return {targets:[],risk:{...risk,reason:'No stable allocation'}};
  const targets=[];
  let cash=budget,units=grant.units;
  // Divide the total unit budget as well as capital. No rounding residue
  // can cross an individual limit or the account's aggregate loss limit.
  for (const [j,{i,cost,rate,forecast}] of chosen.entries()) {
    const allowance=Math.min(cash,limits[i].allowance,Math.floor(budget/2),Math.floor(capital*fit.fractions[j]));
    const quantity=Math.min(Math.ceil(units/(n-j)),limits[i].quantity,Math.floor(allowance/cost));
    if (!(quantity>0)) continue;
    cash-=quantity*cost;
    units-=quantity;
    targets.push({forecast,quantity,cost:quantity*cost,value:rate*quantity*cost});
  }
  risk.maximumLoss=budget-cash;
  risk.unused=cash;
  risk.shockLoss=Math.ceil(Math.max(0,...residuals.map(shocks=>-chosen.reduce((sum,r,i)=>
    sum+(targets.find(t=>t.forecast===r.forecast)?.cost ?? 0)*Math.max(-1,shocks[i]),0))));
  return {targets,risk};
}