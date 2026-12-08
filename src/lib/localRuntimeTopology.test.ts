import assert from 'node:assert/strict';
import test from 'node:test';
import { auditLocalRuntime } from './localRuntimeTopology.js';

test('двадцать шесть копий backend обнаруживаются даже при доступной RAM', () => {
  const copies = Array.from({ length: 26 }, (_, index) => ({
    unit: `openwritter-feature-${index}.service`, pid: index + 100, pssBytes: 180 * 1024 * 1024,
  }));
  assert.deepEqual(auditLocalRuntime(copies).map(({ code }) => code), [
    'LOCAL_BACKEND_TOPOLOGY_INVALID', 'LOCAL_BACKEND_MEMORY_BUDGET_EXCEEDED',
  ]);
});

test('единственный ожидаемый backend не создаёт ложной тревоги', () => {
  assert.deepEqual(auditLocalRuntime([
    { unit: 'openwritter-unified-backend.service', pid: 123, pssBytes: 250 * 1024 * 1024 },
  ]), []);
});

test('отсутствие процесса и один посторонний backend не дают ложного успеха', () => {
  assert.equal(auditLocalRuntime([])[0]?.code, 'LOCAL_BACKEND_TOPOLOGY_INVALID');
  assert.equal(auditLocalRuntime([
    { unit: 'openwritter-old.service', pid: 20, pssBytes: 1 },
  ])[0]?.code, 'LOCAL_BACKEND_TOPOLOGY_INVALID');
});

test('превышение памяти единственного правильного backend обнаруживается отдельно', () => {
  assert.deepEqual(auditLocalRuntime([
    { unit: 'openwritter-unified-backend.service', pid: 123, pssBytes: 800 * 1024 * 1024 },
  ]).map(({ code }) => code), ['LOCAL_BACKEND_MEMORY_BUDGET_EXCEEDED']);
});

test('автоматический перезапуск после сбоя не скрывается восстановившимся здоровым процессом', () => {
  const live = [{ unit: 'openwritter-unified-backend.service', pid: 123, pssBytes: 100, restarts: 1 }];
  assert.equal(auditLocalRuntime(live)[0]?.code, 'LOCAL_BACKEND_UNEXPECTED_RESTART');
  assert.deepEqual(auditLocalRuntime(live, undefined, undefined, 1), []);
});
