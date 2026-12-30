import { allocateMandatePortfolio } from '@red-cup-engineering/mandate-portfolio-allocation-service';
import { continuousKellyFraction, kellyFraction, recordKellyFraction } from '@red-cup-engineering/position-sizing-service';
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
