import test from 'node:test';
import assert from 'node:assert/strict';
import { universePresentation } from './bookSettings.js';

test('keeps project and cycle covers through validation and old presentations remain readable', () => {
 const image = 'data:image/png;base64,AAAA';
 const result = universePresentation.parse({avatar:'',cover:image,cycles:[{id:'one',name:'Цикл',bookIds:['book'],cover:image}]});
 assert.equal((result as Record<string,unknown>).cover,image);
 assert.equal((result.cycles[0] as Record<string,unknown>).cover,image);
 assert.equal(universePresentation.safeParse({avatar:'',cycles:[]}).success,true);
});

import {universeBookPreview} from './universeCovers.js';
import {thumbnailForPortrait} from './portraitThumb.js';
import sharp from 'sharp';
test('book overview contains a versioned thumbnail endpoint and never world notes or original image bytes',()=>{
 const result=universeBookPreview({id:'b',name:'Книга',settings:{cover:'data:image/png;base64,AAAA',worldNotes:'private world',structure:'chapters'}},'u');
 assert.match(result.cover,/^\/api\/projects\/u\/universe-cover\/b\?v=[a-f0-9]{16}$/);
 assert.equal(result.structure,'chapters');
 assert(!JSON.stringify(result).includes('private world'));assert(!JSON.stringify(result).includes('base64'));
 assert.equal(universeBookPreview({id:'b',name:'No art',settings:{}},'u').cover,'');
});
test('book thumbnails preserve aspect ratio and use a separate cache from square portraits',async()=>{
 const bytes=await sharp({create:{width:1200,height:1800,channels:3,background:'#345648'}}).jpeg().toBuffer();
 const url='data:image/jpeg;base64,'+bytes.toString('base64');
 const thumb=await thumbnailForPortrait(url,undefined,{width:240,height:360,fit:'inside'});
 assert(thumb);const meta=await sharp(thumb).metadata();assert.equal(meta.width,240);assert.equal(meta.height,360);assert(thumb.length<15000);
 const square=await thumbnailForPortrait(url);assert(square);assert.equal((await sharp(square).metadata()).height,160);
});
