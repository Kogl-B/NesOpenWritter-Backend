import test from 'node:test';import assert from 'node:assert/strict';
import {publicBookReport} from './bookReportProjection.js';
test('historical reports get the same mention projection without mutating raw evidence',async()=>{
 let alerts=0;const reporter:any=async()=>{alerts++;return 'error'};
 const source='Собака заменит покойного Ивана.';
 const job={id:'healthy-projection',projectId:'book',request:{context:source},result:{qualityVersion:4,extraction:{characters:[{name:'Иван',identityKey:'ivan',sourceId:'s1',state:{value:'dead',sourceId:'s1'}}],events:[{name:'Объявление',description:source,sourceId:'s1',participants:[{name:'Иван',sourceId:'s1'}]}],materials:[],tables:[]}}};
 const before=JSON.stringify(job),r=await publicBookReport(job,'qa',reporter);assert.deepEqual(r.extraction.events[0].characters,[]);assert.equal(r.extraction.events[0].mentions[0].name,'Иван');assert.equal(JSON.stringify(job),before);assert.equal(alerts,0);
 const bad={...job,id:'broken-projection',result:{...job.result,extraction:{...job.result.extraction,characters:[{name:'Иван',sourceId:'s99'}]}}};
 assert((await publicBookReport(bad,'qa',reporter)).validationError);assert((await publicBookReport(bad,'qa',reporter)).validationError);assert.equal(alerts,1);
});
