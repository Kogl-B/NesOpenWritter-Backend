import assert from 'node:assert/strict';
import {registerHooks} from 'node:module';
const fixture=new URL('./publish-prisma-fixture.mjs',import.meta.url).href;
registerHooks({resolve(specifier,context,next){if(context.parentURL?.includes('/lib/publish/')&&/prisma\.(?:js|ts)$/.test(specifier))return {url:fixture,shortCircuit:true};return next(specifier,context);}});
globalThis.__publishTestPrisma={publishAccount:{},publishVault:{findUnique:async()=>null}};
const {sealSecret,openSecret}=await import('../src/lib/ai/secret.ts');
const {checkPublishAccess,markPublishVerified}=await import('../src/lib/publish/accessCheck.ts');
const response=(body,status=200)=>new Response(JSON.stringify(body),{status,headers:{'content-type':'application/json'}});
const realFetch=globalThis.fetch;let alerts=0;globalThis.__publishTestPrisma.appErrorReport={create:async()=>{alerts++;return {id:'qa-alert'};}};
try{
 for(const platform of ['boosty','author_today']){
  let writes=0,refreshes=0;
  const session=platform==='boosty'?{accessToken:'qa-old-access',refreshToken:'qa-old-refresh',deviceId:'qa-device',expiresAt:'1'}:{loginCookie:'qa-cookie-1234567890',token:'qa-old-access',expires:'2000-01-01'};
  let row={id:'qa-'+platform,platform,userId:'regression',secretCipher:sealSecret(JSON.stringify(session)),meta:{},secretHint:'test'};
  globalThis.__publishTestPrisma.publishAccount.findUnique=async()=>row;
  globalThis.__publishTestPrisma.publishAccount.update=async({data})=>{writes++;row={...row,...data};return row;};
  globalThis.fetch=async(input,init)=>{
   const url=String(input);
   if(url==='https://api.boosty.to/oauth/token/'){refreshes++;return response({access_token:'qa-new-access',refresh_token:'qa-new-refresh',expires_in:3600});}
   if(url==='https://api.boosty.to/v1/user/current')return response({name:'QA',blogUrl:'qa'});
   if(url==='https://author.today/account/bearer-token'){refreshes++;return response({token:'qa-new-access',userId:1,expires:'2099-01-01'});}
   if(url.startsWith('https://author.today/api/v2/account/works'))return new Headers(init?.headers).get('authorization')?.includes('qa-new-access')?response({items:[],totalCount:0}):response({},401);
   throw new Error('Unexpected external call blocked by regression test');
  };
  await Promise.all([checkPublishAccess('regression',platform),checkPublishAccess('regression',platform)]);
  assert.equal(refreshes,1);assert.equal(writes,1);
  const next=JSON.parse(openSecret(row.secretCipher));assert.equal(next.accessToken??next.token,'qa-new-access');
  assert.equal(row.meta._publishAccess.state,'valid');
  console.log(platform+': refreshed session persisted; parallel validation coalesced');
 }
 let row={id:'bad',platform:'boosty',userId:'bad',secretCipher:'corrupt',meta:{},secretHint:'test'};
 globalThis.__publishTestPrisma.publishAccount.findUnique=async()=>row;
 globalThis.__publishTestPrisma.publishAccount.update=async({data})=>(row={...row,...data});
 await assert.rejects(checkPublishAccess('bad','boosty'));assert.equal(row.meta._publishAccess.state,'needs_login');
 console.log('corrupt secret: persisted needs_login, never valid');
 assert.equal(alerts,0);
 const current={...row,secretCipher:sealSecret('old-session')};
 globalThis.__publishTestPrisma.publishAccount.update=async()=>current;
 await assert.rejects(markPublishVerified(current,{},'new-session'),/не сохранилась/);
 assert.equal(alerts,1);
 current.secretCipher='invalid-cipher';
 await assert.rejects(markPublishVerified(current,{},'new-session'),/не сохранилась/);
 assert.equal(alerts,2);
 console.log('persistence detector: rejects wrong/corrupt writeback, alerts operator; no false alarms on normal renewal');
}finally{globalThis.fetch=realFetch;}
