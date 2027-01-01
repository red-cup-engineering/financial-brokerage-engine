import {operatingHistory,conceptURL,confirmConcept} from '@red-cup-engineering/issuer-research-media-service/filing-history';
import {inferRegressionTree,predictRegressionTree} from '@red-cup-engineering/computer-inference-engine/regression-tree';
import {unit} from './experiment.mjs';
import {nextHold,mark} from './issuer-learning.mjs';

const mean=xs=>xs.reduce((a,b)=>a+b,0)/xs.length;
const quantile=(xs,p)=>xs.toSorted((a,b)=>a-b)[Math.floor((xs.length-1)*p)];
const median=xs=>quantile(xs,.5);
const day=86400000;

// At quarter i predict sales i+1 as last year's corresponding sales
// times a change in the operating input and a change in its yield.
// For inventory, yield means turnover. For physical output it is unit price.
// Both changes are estimates. Never treat the input as next quarter's fact.
function equation(field,rows,i,repair) {
  const d=field.values;
  const scale=j=>d[j]/d[j-4];
  const yieldChange=j=>(1+rows[j].growth)/scale(j);
  const driver=scale(i);
  let yieldRatio=1;
  if(repair==='seasonal yield') yieldRatio=yieldChange(i-3);
  if(repair==='recent yield') yieldRatio=median([yieldChange(i-2),yieldChange(i-1),yieldChange(i)]);
  if(repair==='lagged input') return scale(i-1)-1;
  return driver*yieldRatio-1;
}

function train(field,rows,q,repair) {
  const data=[];
  const context=i=>[rows[i].growth,rows[i].growth-rows[i-1].growth];
  // The final four targets never enter the choice of field or equation.
  for(let i=7;i<rows.length-5;i++) {
    const prediction=equation(field,rows,i,repair);
    if(!(prediction>-.95 && prediction<3)) return;
    const actual=rows[i+1].growth;
    data.push({x:context(i),y:Math.abs(rows[i].growth-actual)-Math.abs(prediction-actual)});
  }
  if(data.length<6) return;
  const call=inferRegressionTree({request:field.tag,subject:q.asset,rows:data,depth:1,minimum:3,
    observedAt:new Date(q.at).toISOString()});
  const tree=JSON.parse(call.message.content).tree;
  // Route by the regime at the split. Reading today's sales here would
  // let a reserved outcome change which model gets tested.
  const gain=mean(data.map(x=>x.y));
  const expected=predictRegressionTree(tree,context(rows.length-5));
  return {field,repair,gain,expected,score:(gain+expected)/2,inference:call.id,tree};
}

export function acquisition(q,data,previous) {
  const panel=operatingHistory({data,at:q.at},q);
  if(!panel) return;
  const {rows,fields}=panel;
  const choices=[];
  for(const field of fields) {
    const initial=train(field,rows,q,'stable yield');
    if(!initial) continue;
    const failed=previous?.failed && previous.tag===field.tag;
    if(!failed || previous.repair!==initial.repair) choices.push(initial);
    if(failed || initial.gain<=0 || initial.expected<=0) {
      for(const repair of ['seasonal yield','recent yield','lagged input']) {
        if(failed && repair===previous.repair) continue;
        const variant=train(field,rows,q,repair);
        if(variant) choices.push({...variant,parent:initial.gain});
      }
    }
  }
  choices.sort((a,b)=>b.score-a.score || a.field.tag.localeCompare(b.field.tag));
  if(!choices.length) return;
  const {field,...plan}=choices[0];
  const {tag,unit,stock}=field;
  return {panel,field,plan:{...plan,tag,unit,stock,alternatives:choices.length,
    rejected:previous?.failed?previous:undefined,url:conceptURL(q.cik,tag)}};
}

export function forecast(q,{panel,field,plan},page) {
  const {rows,profit,shares}=panel;
  const measurement=confirmConcept(page,q.cik,field,rows);
  const tests=[];
  for(let i=rows.length-5;i<rows.length-1;i++) {
    const predicted=equation(field,rows,i,plan.repair);
    const actual=rows[i+1].growth;
    tests.push({through:rows[i].id,target:rows[i+1].id,known:rows[i].available,end:rows[i].at,
      predicted,actual,carry:rows[i].growth});
  }
  const growth=equation(field,rows,rows.length-1,plan.repair);
  if(![growth,...tests.map(t=>t.predicted)].every(x=>x>-.95 && x<3)) return;
  const errors=tests.map(t=>t.actual-t.predicted);
  const loss=mean(errors.map(Math.abs));
  const carryLoss=mean(tests.map(t=>Math.abs(t.actual-t.carry)));
  const seasonalLoss=mean(tests.map(t=>Math.abs(t.actual)));
  const ttm=mean(rows.slice(-4).map(r=>r.sales))*4;
  const last=profit.slice(-4);
  const margin=last.every(Number.isFinite)?mean(last)*4/ttm:null;
  return {version:1,plan,measurement,tests,errors,loss,carryLoss,seasonalLoss,growth,ttm,margin,shares,
    sales:q.base*(1+growth),verified:page.at,source:page.id,
    passed:plan.gain>0 && plan.expected>0 && loss<Math.min(carryLoss,seasonalLoss)};
}

// A sector discount is a competing explanation. The printed price alone
// does not identify an investor's revenue forecast. Freeze matched
// securities and their multiples on the same reference day.
export function expectations(q,m,cohort,mid=q.mid) {
  const nearby=cohort.filter(x=>x.cik!==q.cik && Math.abs(x.end-q.end)<=46*day &&
    x.model && x.binary===q.binary);
  const group=q.sic && nearby.filter(x=>x.sic?.slice(0,2)===q.sic.slice(0,2));
  const sector=q.sector && nearby.filter(x=>x.sector===q.sector);
  const peers=group?.length>=3?group:!q.binary && sector?.length>=3?sector:nearby;
  const control=peers.length>=3?median(peers.map(p=>p.baseline)):null;
  const match=peers===group?'industry':peers===sector?'sector':'broad';
  // Retrospective placebo on the same four reserved quarters. Require
  // an earlier filing date even when the calendar quarters line up.
  const matchedErrors=m.tests.flatMap(t=>{
    const known=peers.map(p=>p.model.tests.find(r=>r.known<t.known && Math.abs(r.end-t.end)<=46*day))
      .filter(Boolean);
    if(known.length<3) return [];
    return [Math.abs(t.actual-median(known.map(r=>r.carry)))];
  });
  const peerLoss=matchedErrors.length===4?mean(matchedErrors):null;
  const comparison={match,control,peerLoss,peers:peers.map(x=>x.id)};
  if(!(mid>0)) return comparison;
  if(q.binary) {
    if(!(mid<1 && q.strike>0)) return comparison;
    const residuals=m.errors;
    const wins=residuals.filter(x=>m.sales+q.base*x>q.strike).length;
    const value=(wins+1)/(residuals.length+2);
    const implied=q.strike/q.base-1-quantile(residuals,1-mid);
    return {...comparison,implied,value,mid,low:wins/(residuals.length+2),high:(wins+2)/(residuals.length+2)};
  }
  if(!(m.shares>0 && m.margin>.01) || match==='broad') return comparison;
  const matched=peers.filter(x=>x.model.shares>0 && x.asOf===q.asOf && x.mid>0 &&
    x.model.margin>.01 && Math.abs(x.model.margin-m.margin)<.10 &&
    x.model.margin/m.margin>=.5 && x.model.margin/m.margin<=2);
  if(matched.length<3) return comparison;
  // Two firms with similar sales can retain very different amounts.
  // Normalize each P/S to the subject's operating margin before inversion.
  const multiples=matched.map(x=>x.mid*x.model.shares/x.model.ttm*m.margin/x.model.margin);
  const multiple=median(multiples);
  const salesMultiple=median(matched.map(x=>x.mid*x.model.shares/x.model.ttm));
  const implied=mid*m.shares/(multiple*m.ttm)-1;
  const fair=(p,g)=>quantile(multiples,p)*m.ttm*Math.max(0,1+g)/m.shares;
  return {...comparison,matched:matched.map(x=>x.id),asOf:q.asOf,marks:matched.map(x=>[x.id,x.mid,x.priceSource]),
    salesMultiple,multiple,implied,mid,value:fair(.5,m.growth),
    low:fair(.25,m.growth+Math.min(0,...m.errors)),high:fair(.75,m.growth+Math.max(0,...m.errors))};
}

export function decision(q,model,cohort,book) {
  if(book.rule!==q.rule) return;
  const screen=q.binary?book.sides.yes:book.sides.buy;
  const mid=(screen.bid+screen.ask)/(2*unit);
  const view=expectations(q,model,cohort,mid);
  if(!Number.isFinite(view.value)) return;
  const side=q.binary?(view.value>mid?'yes':'no'):'buy';
  const offer=book.sides[side];
  const downside=side==='no'?1-view.high:view.low;
  // Stress a later sale by the current half spread, fee and one tick.
  const reserve=offer.entryFee+offer.exitFee+Math.ceil((offer.ask-offer.bid)/2)+10000;
  const limit=Math.floor(downside*unit)-reserve;
  const specific=view.control!=null && (view.peerLoss==null || model.loss<view.peerLoss) && (model.growth-view.implied)*(model.growth-view.control)>0;
  const reliable=q.binary || view.high/view.low<3 && view.value/mid<2 && Math.abs(model.growth)<.75;
  const buy=model.passed && specific && reliable && offer.worst<=limit;
  return {view,side,limit,reserve,buy,entryFee:offer.entryFee,reason:!model.passed?'Forecast failed controls':
    !specific?'Shared growth or missing peers':!reliable?'Unstable valuation':!buy?'Costs or uncertainty':'Test one unit'};
}

// The decision and both simulated orders precede their response books.
// Compare the selected rule with buying one share or YES unconditionally
// and with cash, on identical quote clocks. All ledger amounts are micro USD.
export function execution(trial,book,at) {
  const {rule,side,limit,buy,binary}=trial;
  const exit=!!trial.entry;
  const minutes=nextHold(trial);
  const due=exit?trial.entry.at+minutes*60000:trial.at+1000;
  if(trial.done || at<due) return trial;
  const deadline=due+(exit?120000:15000);
  if(at>deadline) {
    if(trial.version===2) {
      const marks=exit?[...trial.marks,mark(trial,null,minutes,at)]:
        [5,20,60].map(minutes=>mark(trial,null,minutes,at));
      return {...trial,marks,done:!exit || minutes===60,status:exit?'Missing exit':'Missed entry'};
    }
    return {...trial,done:true,status:exit?'Missing exit':'Missed entry'};
  }
  if(!book || book.rule!==rule || !(book.sent>=due && book.at>=book.sent && book.at<=at &&
      at-book.sent<=4500 && book.time>=book.sent && book.time<=book.at)) return trial;
  const control=binary?'yes':'buy';
  const leg=book.sides[side],base=book.sides[control];
  if(!leg || !base) return trial;
  if(!exit) {
    const accepted=buy && leg.worst<=limit && leg.entryFee<=trial.entryFee;
    return {...trial,entry:{at:book.at,accepted,book,amount:accepted?leg.worst+leg.entryFee:0,
      control:base.worst+base.entryFee},status:accepted?'Simulated entry':buy?'Price moved':'Cash control'};
  }
  if(trial.version===2) {
    const marks=[...trial.marks,mark(trial,book,minutes,at)];
    trial={...trial,marks};
    if(minutes!==60) return trial;
  }
  const net=trial.entry.accepted?leg.bid-leg.exitFee-trial.entry.amount:0;
  return {...trial,done:true,status:'Measured',exit:book,net,control:base.bid-base.exitFee-trial.entry.control};
}

export function resolveForecast(item,outcome) {
  if(!item.model || !outcome || item.result || item.request) return;
  const {model,trial,binary,base,baseline}=item;
  const view=trial?.view;
  if(outcome.invalid || !(outcome.published>Math.max(model.verified,trial?.at??0)) || !outcome.source)
    return {invalid:true};
  const actual=binary?outcome.yes:outcome.sales/base-1;
  if(binary && (!view || ![0,1].includes(actual)) || !Number.isFinite(actual)) return {invalid:true};
  const loss=x=>(actual-x)**2;
  const modelLoss=loss(binary?view.value:model.growth);
  const controlLoss=loss(binary?view.mid:baseline);
  const peerLoss=!binary && view?.control!=null?loss(view.control):undefined;
  // A perfect revenue prediction can still lose at the entry price.
  // Score holding the original contract to its official settlement too.
  const entry=trial?.entry;
  const settle=binary && entry?.at<outcome.published?{
    net:entry.accepted?unit*(trial.side==='yes'?actual:1-actual)-entry.amount:0,
    control:unit*actual-entry.control}:undefined;
  const impliedLoss=!binary && view?loss(view.implied):undefined;
  return {actual,received:outcome.at,source:outcome.source,modelLoss,controlLoss,peerLoss,impliedLoss,settle,
    failed:modelLoss>=Math.min(controlLoss,peerLoss??Infinity,impliedLoss??Infinity) || trial?.net<0 || settle?.net<0};
}
