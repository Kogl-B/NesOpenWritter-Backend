import { cpSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const required = ['fonts/DejaVuSans.ttf', 'fonts/DejaVuSans-Bold.ttf',
  'fb2/FictionBook.xsd', 'fb2/FictionBookGenres.xsd', 'fb2/FictionBookLinks.xsd', 'fb2/FictionBookLang.xsd'];
const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

export function auditRuntimeAssets(root) {
  const faults = [];
  for (const file of required) {
    if (!existsSync(join(root, 'assets', file))) faults.push('assets/' + file);
  }
  try {
    const manifest = JSON.parse(readFileSync(join(root, 'runtime-assets.json'), 'utf8'));
    if (manifest.version !== 1 || !Array.isArray(manifest.files) || !manifest.files.length) throw Error('Invalid asset manifest');
    for (const { path, sha256 } of manifest.files) {
      if (typeof path !== 'string' || !path.startsWith('assets/') || path.split('/').includes('..') || !/^[a-f0-9]{64}$/.test(sha256)) throw Error('Invalid asset entry');
      if (!existsSync(join(root, path)) || hash(join(root, path)) !== sha256) faults.push(path);
    }
  } catch { faults.push('runtime-assets.json'); }
  return faults.length ? [{ code: 'LOCAL_RUNTIME_ASSETS_INVALID', taskId: 'tm-raihy',
    detail: 'Ресурсы экспорта отсутствуют или изменены', root, files: [...new Set(faults)] }] : [];
}

export function stageRuntimeAssets(source, destination) {
  cpSync(join(source, 'assets'), join(destination, 'assets'), { recursive: true });
  const files = [];
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.isFile()) files.push({ path: relative(destination, file).split('\\').join('/'), sha256: hash(file) });
      else throw Error('LOCAL_RUNTIME_ASSET_TYPE_INVALID');
    }
  }
  walk(join(destination, 'assets'));
  writeFileSync(join(destination, 'runtime-assets.json'), JSON.stringify({ version: 1, files }, null, 2));
  const faults = auditRuntimeAssets(destination);
  if (faults.length) throw Error(JSON.stringify(faults));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [action, source, destination] = process.argv.slice(2);
    if (action === 'stage' && source && destination) stageRuntimeAssets(source, destination);
    else if (action === 'check' && source) {
      const faults = auditRuntimeAssets(source);
      if (faults.length) throw Error(JSON.stringify(faults));
    } else throw Error('Usage: runtimeAssets.mjs stage source destination | check root');
  } catch (error) {
    console.error(JSON.stringify({ severity: 'critical', code: 'LOCAL_RUNTIME_ASSETS_INVALID', taskId: 'tm-raihy', runId: randomUUID(), error: String(error) }));
    process.exitCode = 1;
  }
}
