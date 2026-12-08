import test from 'node:test';
import assert from 'node:assert/strict';
import {completeDeepSeek} from './deepseek.js';
test('structured reports request JSON output, including provider thinking fallback',async()=>{
 const bodies:any[]=[];const previous=globalThis.fetch;
 globalThis.fetch=(async(_url:any,options:any)=>{bodies.push(JSON.parse(options.body));if(bodies.length===1)return new Response('thinking is not supported',{status:400});return Response.json({choices:[{message:{content:'{"issues":[]}'}}],usage:{prompt_tokens:2,completion_tokens:2,total_tokens:4}})}) as any;
 try{const r=await completeDeepSeek({baseUrl:'https://example.invalid',apiKey:'qa-not-a-secret',model:'test',messages:[{role:'system',content:'Return JSON'}],maxTokens:100,temperature:0,json:true});assert.equal(r.text,'{"issues":[]}');assert.equal(bodies.length,2);assert(bodies.every(b=>b.response_format.type==='json_object'));assert.equal(bodies[1].thinking,undefined)}finally{globalThis.fetch=previous}
});
