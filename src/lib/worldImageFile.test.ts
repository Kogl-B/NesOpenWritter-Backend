import assert from 'node:assert/strict';
import { test } from 'node:test';
import { worldImageBytes } from './worldImageFile.js';
test('validates raster bytes and refuses disguised script uploads', () => {
  assert.equal(worldImageBytes(Buffer.from('RIFFxxxxWEBPxxxx'), 'image/webp'), true);
  assert.equal(worldImageBytes(Buffer.from('GIF89axxxx'), 'image/gif'), true);
  assert.equal(worldImageBytes(Buffer.from([137,80,78,71,13,10,26,10,0]), 'image/png'), true);
  assert.equal(worldImageBytes(Buffer.from([255,216,255,224]), 'image/jpeg'), true);
  for (const type of ['image/webp','image/png','image/gif','image/jpeg','image/svg+xml']) assert.equal(worldImageBytes(Buffer.from('<svg><script>malicious()</script></svg>'), type), false);
});
