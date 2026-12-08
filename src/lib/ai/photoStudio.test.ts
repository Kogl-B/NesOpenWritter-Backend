import { test } from 'node:test';
import assert from 'node:assert/strict';
import { personalStorageMatches, personalImageAllowed, studioRequest, validateStudioReference, validateStudioGeneration } from './photoStudio.js';
test('personal file generation needs no project; row photos and covers retain binding',()=>{
 assert(personalImageAllowed({galleryArea:'personal',deliver:{type:'file'}},''));
 assert(!personalImageAllowed({galleryArea:'personal',deliver:{type:'row-photo'}},''));
 assert(!personalImageAllowed({deliver:{type:'file'}},''));
 assert(!personalImageAllowed({galleryArea:'personal',projectId:'foreign',deliver:{type:'file'}},''));
});
test('references cannot cross accounts or arbitrary network destinations',()=>{
 validateStudioReference('https://files.test/users/u/photos/photo.png','u','https://files.test');
 validateStudioReference('data:image/png;base64,AAAA','u','https://files.test');
 for(const value of ['https://files.test/users/other/photos/a.png','https://internal.test/users/u/photo.png','file:///etc/passwd','https://files.test/users/u/photos/a.png?url=evil'])assert.throws(()=>validateStudioReference(value,'u','https://files.test'));
});
test('invalid settings fail before submitting a paid generation',()=>{
 assert.throws(()=>validateStudioGeneration('gpt-image-2.5-flare',{size:'1024x1024',quality:'low',background:'transparent',output_format:'jpeg'}));
 assert.equal(validateStudioGeneration('gpt-image-2.5-flare',{size:'1024x1536',quality:'high',background:'auto',output_format:'png'})?.size,'1024x1536');
 assert(!studioRequest.safeParse({requestId:'bad',prompt:'hello'}).success);
 assert(!studioRequest.safeParse({requestId:crypto.randomUUID(),prompt:'hello',projectId:'hidden'}).success);
});

test('storage guard detects project paths, foreign owners and malformed keys',()=>{
 assert(personalStorageMatches('u','users/u/photos/a.png',null));
 assert(!personalStorageMatches('u','users/u/projects/book/other/a.png',null));
 assert(!personalStorageMatches('u','users/other/photos/a.png',null));
 assert(!personalStorageMatches('u','users/u/photos/../a.png',null));
 assert(!personalStorageMatches('u','users/u/photos/a.png','book'));
});
