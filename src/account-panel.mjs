import { journal, saveBlob, readBlob } from '@red-cup-engineering/semiotic-eavt-engineering-services-section/journal';
import { digest } from './experiment.mjs';
import { observe,portfolioReport } from './portfolio.mjs';

const check = value => { if (!value) throw Error('account-panel-mismatch'); };

// Raw licensed quotes, derived state and model outputs stay with one owner.
// The same reducer consumes recorded inputs during publication and replay.
function advance(state,input,adapter,scope) {
  const { at,status,source } = input;
  const previous = state?.portfolio ?? null;
  if (!input.evidence) return { at,status,source,portfolio:previous,forecasts:[] };
  const { quotes,enter } = adapter.decode(input);
  const portfolio = observe(previous,quotes,at,enter,{ version:5,stream:'stocks',previous:source });
  const forecasts = portfolio.forecasts.map(f=>({ ...f,audience:scope }));
  return { at,status:portfolio.available ? portfolio.reason : 'No fresh two-sided IEX quotes',source,portfolio,forecasts };
}
export function accountPanel({ file,scope,codec,adapter }) {
  const log = journal(file,'account-panel',scope);
  function read(row) {
    const record = JSON.parse(codec.open(readBlob(file,row.body).toString(),'panel/'+row.seq));
    check(record.scope === scope && record.seq === row.seq && record.previous === row.previous &&
      [1,2,3,4].includes(record.version) && record.id === digest(record.state));
    return record;
  }
  const last = pointer => pointer.seq ? read(log.newest(pointer,1).next().value).state : null;
  function report() {
    const state = last(log.current());
    if (!state) return { status:'Waiting for private IEX check' };
    const p = portfolioReport(state.portfolio);
    return { at:state.at,status:state.status,source:state.source,available:p?.at === state.at ? p.available : 0,
      groups:p?.cohorts,gaps:p?.gaps,phase:p?.research?.active?.phase,next:p?.research?.action,
      pnl:p?.pnl,positions:p?.positions,eligible:state.forecasts.length };
  }
  async function run({ current,clock,secret,universe,fetchImpl }) {
    await current();
    const head = log.current(), state = last(head), start = clock();
    if (state && start-state.at < 240000) return [];
    let result;
    try {
      result = await adapter.capture({ current,clock,secret,universe,fetchImpl,start,
        pending:state?.portfolio?.pending?.rows });
    } catch { result = { status:'IEX feed unavailable · retry on next tick' }; }
    await current();
    const at = clock();
    check(at >= start);
    const input = { ...result,at,source:digest([scope,start,result]) };
    const next = advance(state,input,adapter,scope);
    const seq = head.seq+1;
    const record = { version:4,scope,seq,previous:head.id,input,state:next,id:digest(next) };
    const bytes = Buffer.from(codec.seal(JSON.stringify(record),'panel/'+seq));
    log.append(head,{ body:saveBlob(file,bytes) });
    return next.forecasts;
  }
  function verify() {
    let state,seq=0,version=1;
    for (const row of log.chronological()) {
      const record = read(row);
      check(record.seq === ++seq);
      check(record.version>=version);
      version=record.version;
      // Earlier sealed states are checkpoints under the old search protocol.
      state = version<4 ? record.state : advance(state,record.input,adapter,scope);
      check(digest(state) === record.id);
    }
    return seq;
  }
  return { report,run,verify };
}
