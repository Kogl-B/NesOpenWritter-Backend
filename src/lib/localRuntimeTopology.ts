export interface LocalBackendInstance {
  unit: string;
  pid: number;
  pssBytes: number;
  restarts?: number;
}

export interface RuntimeFault {
  code: string;
  detail: string;
}

/** Один локальный интерфейс обслуживает один backend с общим бюджетом памяти. */
export function auditLocalRuntime(
  instances: readonly LocalBackendInstance[],
  expectedUnit = 'openwritter-unified-backend.service',
  budgetBytes = 768 * 1024 * 1024,
  previousRestarts = 0,
): RuntimeFault[] {
  const faults: RuntimeFault[] = [];
  const live = instances.filter((item) => item.pid > 0);
  if (live.length !== 1 || live[0]?.unit !== expectedUnit) {
    faults.push({
      code: 'LOCAL_BACKEND_TOPOLOGY_INVALID',
      detail: JSON.stringify(live.map(({ unit, pid }) => ({ unit, pid }))),
    });
  }
  const pssBytes = live.reduce((sum, item) => sum + item.pssBytes, 0);
  if (live.length === 1 && live[0]?.unit === expectedUnit && (live[0].restarts ?? 0) > previousRestarts) {
    faults.push({ code: 'LOCAL_BACKEND_UNEXPECTED_RESTART',
      detail: JSON.stringify({ previousRestarts, restarts: live[0].restarts }) });
  }
  if (pssBytes > budgetBytes) {
    faults.push({
      code: 'LOCAL_BACKEND_MEMORY_BUDGET_EXCEEDED',
      detail: JSON.stringify({ pssBytes, budgetBytes }),
    });
  }
  return faults;
}
