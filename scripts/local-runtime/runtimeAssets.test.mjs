import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { auditRuntimeAssets, stageRuntimeAssets } from './runtimeAssets.mjs';

test('release includes actual PDF fonts and all FB2 schemas; missing or changed resources trip the detector', () => {
  const root = mkdtempSync(join(tmpdir(), 'openwritter-assets-'));
  try {
    assert.equal(auditRuntimeAssets(root)[0].code, 'LOCAL_RUNTIME_ASSETS_INVALID');
    stageRuntimeAssets(fileURLToPath(new URL('../..', import.meta.url)), root);
    assert.deepEqual(auditRuntimeAssets(root), []);
    const font = join(root, 'assets/fonts/DejaVuSans.ttf');
    const originalFont = readFileSync(font);
    writeFileSync(font, 'corrupted');
    assert(auditRuntimeAssets(root)[0].files.includes('assets/fonts/DejaVuSans.ttf'));
    writeFileSync(font, originalFont);
    const schema = join(root, 'assets/fb2/FictionBookGenres.xsd');
    const originalSchema = readFileSync(schema);
    unlinkSync(schema);
    assert(auditRuntimeAssets(root)[0].files.includes('assets/fb2/FictionBookGenres.xsd'));
    writeFileSync(schema, originalSchema);
    assert.deepEqual(auditRuntimeAssets(root), []);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
