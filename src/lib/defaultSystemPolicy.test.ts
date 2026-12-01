import {test} from 'node:test';import assert from 'node:assert/strict';
import {defaultSystemDocument,assertUserSystemWrite,DEFAULT_SYSTEM_ID} from './defaultSystemPolicy.js';
test('canonical system cannot be mutated through returned definitions',()=>{const before=defaultSystemDocument(),copy=defaultSystemDocument();copy.modules[0]!.params[0].base=999;copy.pages[0]!.name='Changed';assert.deepEqual(defaultSystemDocument(),before);});
test('all write envelopes reject reserved system identities, editable copies remain permitted',()=>{
 for(const body of [{document:defaultSystemDocument(),mode:'update'},{systemModules:defaultSystemDocument().modules},{settings:{systemPages:[{id:DEFAULT_SYSTEM_ID}]}},{data:{details:{data:{systemPages:[{id:DEFAULT_SYSTEM_ID}]}}}},{templateId:DEFAULT_SYSTEM_ID}])assert.throws(()=>assertUserSystemWrite(body),{code:'DEFAULT_SYSTEM_READ_ONLY'});
 assert.doesNotThrow(()=>assertUserSystemWrite({settings:{systemModules:[{id:'import:ab12:default:health',params:[{key:'hp_123'}]}]}}));
 assert.doesNotThrow(()=>assertUserSystemWrite({settings:{systemView:{selectedPages:{p:DEFAULT_SYSTEM_ID}}},description:DEFAULT_SYSTEM_ID}));
});
