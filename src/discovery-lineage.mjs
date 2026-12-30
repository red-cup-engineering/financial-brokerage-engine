import { defineSchemaType,createTypedMark,referenceOf } from '@red-cup-engineering/typed-content';
import { createSignGraph,querySignGraph } from '@red-cup-engineering/signgraph/semantic-graph';
import { digest } from './experiment.mjs';

const type=name=>defineSchemaType({$id:'https://schemas.561.group/financial/'+name+'.json',
  type:'string',title:name,description:'Research evidence identity'});
const experiment=type('Experiment'),source=type('Observation'),receipt=type('Evidence');
const relations=['fit','score'].map(id=>({id,subjectTypes:[experiment.id],
  objectTypes:[source.id],witnessTypes:[receipt.id]}));

// One observation may have multiple revisions. Distinguish the exact
// witness from its observation identity and refuse reuse across the cut.
export function evidenceSplit(stream,groups,cut) {
  if (!(cut>0 && cut<groups.length)) throw Error('invalid-screen-split');
  const cells=new Map(),edges=[];
  function intern(type,value) {
    const mark=createTypedMark(type,value);
    if (!mark.ok) throw Error('invalid-evidence');
    cells.set(mark.value.id,mark.value);
    return referenceOf(mark.value);
  }
  const subject=intern(experiment,digest([stream,groups.map(g=>g.at),cut]));
  for (const [i,g] of groups.entries()) {
    if (!Number.isSafeInteger(g.at) || i && groups[i-1].at>=g.at) throw Error('unordered-screen');
    const witness=intern(receipt,digest([g.at,g.rows]));
    for (const id of g.sources ?? [String(g.at)]) {
      edges.push({predicate:i<cut?'fit':'score',subject,object:intern(source,id),witness});
    }
  }
  const graph=createSignGraph({cells:[...cells.values()],relations,edges});
  if (!graph.ok) throw Error('invalid-evidence-graph');
  const members=p=>new Set(querySignGraph(graph.value,subject,p).map(e=>e.edge.object.id));
  const training=members('fit'),later=members('score');
  if (!training.size || !later.size || !training.isDisjointFrom(later)) throw Error('leaked-screen-evidence');
  return {id:graph.value.id,training:training.size,later:later.size};
}
