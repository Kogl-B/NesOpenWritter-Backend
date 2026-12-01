import{test}from'node:test';import assert from'node:assert/strict';import{worldCanvasSnapshot,encodeWorldSnapshot,decodeWorldSnapshot}from'./worldCanvasHistory.js';
test('world history restores only canvas keys and keeps unrelated project settings out',()=>{const snapshot=worldCanvasSnapshot({worldNotes:'Текст',worldTables:[{id:'table'}],catalog:{price:50},privateKey:'private'}),encoded=encodeWorldSnapshot(snapshot);assert.deepEqual(decodeWorldSnapshot(encoded.data,encoded.hash),snapshot);assert.equal('catalog' in snapshot,false);assert.equal('privateKey' in snapshot,false);assert(encoded.data.length<1000)});
test('damaged history is rejected with a stable incident code instead of a false restore',()=>{const encoded=encodeWorldSnapshot(worldCanvasSnapshot({}));assert.throws(()=>decodeWorldSnapshot(encoded.data,'broken'),(e:unknown)=>e instanceof Error&&(e as Error&{incidentCode?:string}).incidentCode==='WORLD_HISTORY_CORRUPT')});

import{paidWorldHistory}from'./worldCanvasHistory.js';
for (const [kind, until, expected] of [['service-plan',Date.now()+86400000,true],['service-plan',Date.now()-86400000,false],['author-subscription',Date.now()+86400000,false],['none',0,false]] as const) {
 test(`paid canvas history requires an unexpired service receipt: ${kind}, expected ${expected}`,async()=>{
  const db={boostyDiscordConfig:{findUnique:async()=>null},boostyDiscordLink:{findUnique:async()=>null},walletOperation:{findMany:async(args:{where:{kind:string;expiresAt:{gt:Date}}})=>{assert.equal(args.where.kind,'service-plan');return kind===args.where.kind&&until>args.where.expiresAt.gt.getTime()?[{plan:'hobby',expiresAt:new Date(until)}]:[]}}};
  assert.equal(await paidWorldHistory(db as unknown as Parameters<typeof paidWorldHistory>[0],'qa'),expected);
 });
}
