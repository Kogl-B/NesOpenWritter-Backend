import {createHash} from 'node:crypto';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {rootHasBook} from './universeLifecycle.js';
import {archiveCoverageMissing,archivePathValid,remapArchiveValue} from './universeArchive.js';
import {assertDeletionProof} from './projectDeletionSecurity.js';
import {encodeWorldSnapshot,decodeWorldSnapshot} from './worldCanvasHistory.js';
test('new universe is empty while legacy manuscripts remain books',()=>{assert.equal(rootHasBook({universeOnly:true},0),false);assert.equal(rootHasBook({},0),false);assert.equal(rootHasBook({},1),true);assert.equal(rootHasBook({universeOnly:true},1),true);assert.equal(rootHasBook({catalog:{annotation:'existing book'}},0),true);});
test('coverage detector catches newly added project material',()=>{assert.deepEqual(archiveCoverageMissing(),[]);assert.deepEqual(archiveCoverageMissing(['Character','FutureWorldSection']),['FutureWorldSection']);});
test('archive references remap throughout JSON, formatted text and historical snapshots',()=>{const old='old-character-123456789',next='new-character-123456789',ids=new Map([[old,next]]),assets=new Map([['https://old/image.png','https://new/image.png']]);const snapshot={worldNotes:`<a data-id="${old}">https://old/image.png</a>`,worldTables:[{[old]:old}]};const before=encodeWorldSnapshot(snapshot),after=encodeWorldSnapshot(remapArchiveValue(decodeWorldSnapshot(before.data,before.hash),ids,assets));assert.deepEqual(decodeWorldSnapshot(after.data,after.hash).worldTables,[{[next]:next}]);assert.match(String(decodeWorldSnapshot(after.data,after.hash).worldNotes),/https:\/\/new\/image.png/);assert.notEqual(before.hash,after.hash);});
test('path detector rejects traversal and accepts material names',()=>{for(const path of['../evil','/etc/passwd','files/../../evil','C:/evil','files\\evil','files//evil'])assert.equal(archivePathValid(path),false,path);assert.equal(archivePathValid('tables/Chapter.json'),true);});
test('transaction guard rejects changed security policy without valid proof',()=>{assert.throws(()=>assertDeletionProof({requireProjectDeletion2FA:true},{confirmed:true,twoFactorVerified:false}),/обязательно/);assert.doesNotThrow(()=>assertDeletionProof({requireProjectDeletion2FA:true},{confirmed:true,twoFactorVerified:true}));assert.doesNotThrow(()=>assertDeletionProof({requireProjectDeletion2FA:false},{confirmed:true,twoFactorVerified:false}));});

test('inline images remap without duplicating base64 into manifest',()=>{const image='data:image/png;base64,AAAA';const key='inline-image:'+createHash('sha256').update(image).digest('hex');assert.equal(remapArchiveValue('<img src="'+image+'">',new Map(),new Map([[key,'https://new/image.png']])), '<img src="https://new/image.png">');});

import JSZip from 'jszip';
import {importUniverseArchive} from './universeArchive.js';
test('invalid ZIP is rejected before touching storage or database',async()=>{await assert.rejects(importUniverseArchive('unused',Buffer.from('not a zip'),'unused'),(error:unknown)=>error instanceof Error&&(error as Error&{statusCode?:number}).statusCode===400);});
test('ZIP traversal is rejected even when JSZip normalizes the entry name',async()=>{const zip=new JSZip();zip.file('../evil.txt','bad');await assert.rejects(importUniverseArchive('unused',await zip.generateAsync({type:'nodebuffer'}),'unused'),(error:unknown)=>error instanceof Error&&(error as Error&{statusCode?:number}).statusCode===400);});
