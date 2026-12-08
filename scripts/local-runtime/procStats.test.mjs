import assert from 'node:assert/strict';
import test from 'node:test';
import { readUnitMemory } from './procStats.mjs';

test('завершившийся unit не превращает пустой путь cgroup в чтение всех процессов', () => {
  const forbidden = () => { throw new Error('Корень cgroup читать нельзя'); };
  assert.equal(readUnitMemory('gone', { MainPID: '0', ControlGroup: '' }, forbidden), null);
  assert.equal(readUnitMemory('gone', { MainPID: '1', ControlGroup: '' }, forbidden), null);
});

test('зомби и исчезнувшие процессы не скрывают живую память, ошибка доступа не даёт ложный ноль', () => {
  const props = { MainPID: '10', ControlGroup: '/user.slice/test.service' };
  const read = (path) => {
    if (path.endsWith('cgroup.procs')) return '10\n11\n';
    if (path.includes('/10/')) return 'Pss: 100 kB\n';
    throw Object.assign(new Error('Процесс завершён'), { code: 'ESRCH' });
  };
  assert.equal(readUnitMemory('test', props, read).pssBytes, 102400);
  assert.throws(() => readUnitMemory('test', props, () => { throw Object.assign(new Error(), { code: 'EACCES' }); }));
});
