import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdirSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { auditLocalRuntime } from '../../dist/lib/localRuntimeTopology.js';
import { readUnitMemory } from './procStats.mjs';
import { auditRuntimeAssets } from './runtimeAssets.mjs';

const args = process.argv.slice(2);
const argument = (name, fallback) => args.includes(name) ? args[args.indexOf(name) + 1] : fallback;
const statePath = argument('--state', join(homedir(), '.local/state/openwritter/unified/guard-state.json'));
const fixture = argument('--fixture', null);
const runId = randomUUID();
const expectedUnit = 'openwritter-unified-backend.service';
const ignored = new Set(['openwritter-dev-blog-frontend.service', 'openwritter-runtime-guard.service', 'openwritter-payments-guard.service']);
const faults = [];
let instances = [];
let previous = {};
try { previous = JSON.parse(readFileSync(statePath, 'utf8')); } catch { /* Первый запуск. */ }
const properties = (unit) => Object.fromEntries(execFileSync('systemctl', ['--user', 'show', unit,
  '-p', 'MainPID', '-p', 'ControlGroup', '-p', 'NRestarts'], { encoding: 'utf8', timeout: 5000 }).trim().split('\n').map((line) => {
  const index = line.indexOf('='); return [line.slice(0, index), line.slice(index + 1)];
}));

try {
  if (fixture) instances = JSON.parse(readFileSync(fixture, 'utf8'));
  else {
    const units = JSON.parse(execFileSync('systemctl', ['--user', 'list-units', '--type=service',
      '--state=running', '--output=json', '--no-pager', 'openwritter*'], { encoding: 'utf8', timeout: 5000 }));
    for (const { unit } of units) {
      if (ignored.has(unit)) continue;
      const instance = readUnitMemory(unit, properties(unit));
      if (instance) instances.push(instance);
    }
  }
  faults.push(...auditLocalRuntime(instances, expectedUnit, undefined, previous.autoRestarts ?? 0));
  if (!fixture && faults.length === 0) {
    faults.push(...auditRuntimeAssets(readlinkSync('/proc/' + instances[0].pid + '/cwd')));
    const receipt = JSON.parse(readFileSync(join(homedir(), '.local/state/openwritter/unified/proxy.json'), 'utf8'));
    const frontendPid = Number(properties('openwritter-dev-blog-frontend.service').MainPID);
    if (receipt.pid !== frontendPid || receipt.target !== 'http://127.0.0.1:8188'
        || !receipt.entries?.length || receipt.entries.some(({ target }) => target !== receipt.target)) {
      faults.push({ code: 'LOCAL_BACKEND_PROXY_BINDING_INVALID', detail: 'Текущий процесс интерфейса использует другой API' });
    }
    const response = await fetch('http://127.0.0.1:5173/api/local-runtime', { signal: AbortSignal.timeout(5000) });
    const runtime = await response.json();
    if (!response.ok || runtime.pid !== instances[0].pid || !/^[a-f0-9]{40}$/.test(runtime.source)) {
      faults.push({ code: 'LOCAL_BACKEND_SOURCE_BINDING_INVALID', detail: 'Не подтверждён опубликованный backend через порт 5173' });
    }
  }
} catch (error) {
  faults.push({ code: 'LOCAL_BACKEND_OBSERVATION_FAILED', detail: String(error.message) });
}

mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 });
const signature = createHash('sha256').update(JSON.stringify(faults.map(({ code }) => code))).digest('hex');
const status = { runId, taskId: 'tm-cyq91', checkedAt: new Date().toISOString(), test: !!fixture,
  healthy: faults.length === 0, instances, faults, signature,
  autoRestarts: instances.find(({ unit }) => unit === expectedUnit)?.restarts ?? 0,
  notifiedAt: faults.length && signature === previous.signature ? previous.notifiedAt : null };
if (faults.length) {
  console.error('<2>' + JSON.stringify({ severity: 'critical', ...status }));
  if (args.includes('--notify') && (!status.notifiedAt || Date.now() - Date.parse(status.notifiedAt) > 15 * 60 * 1000)) {
    const notice = spawnSync('/usr/bin/notify-send', ['--print-id', '--urgency=critical', 'NesOpenWritter',
      (fixture ? 'Проверка детектора: ' : '') + faults.map(({ code }) => code).join(', ') + ' · tm-cyq91 · ' + runId],
    { encoding: 'utf8', timeout: 4000 });
    status.notificationAccepted = notice.status === 0;
    status.notificationId = notice.stdout?.trim() || null;
    if (notice.status === 0) status.notifiedAt = new Date().toISOString();
    else console.error('<2>LOCAL_RUNTIME_OPERATOR_NOTIFICATION_FAILED run_id=' + runId);
  }
} else console.log(JSON.stringify(status));
writeFileSync(statePath, JSON.stringify(status, null, 2), { mode: 0o600 });
process.exitCode = status.healthy ? 0 : 1;
