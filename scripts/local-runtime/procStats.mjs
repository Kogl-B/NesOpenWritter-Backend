import { readFileSync } from 'node:fs';

export function readUnitMemory(unit, { MainPID, ControlGroup, NRestarts }, read = readFileSync) {
  if (Number(MainPID) <= 0 || !ControlGroup) return null;
  if (!ControlGroup.startsWith('/user.slice/')) throw new Error('LOCAL_RUNTIME_CGROUP_INVALID');
  let pssBytes = 0;
  for (const pid of read('/sys/fs/cgroup' + ControlGroup + '/cgroup.procs', 'utf8').trim().split(/\s+/)) {
    if (!pid || Number(pid) <= 0) continue;
    try {
      const match = /^Pss:\s+(\d+) kB$/m.exec(read('/proc/' + pid + '/smaps_rollup', 'utf8'));
      if (!match) throw new Error('LOCAL_RUNTIME_PSS_MISSING');
      pssBytes += Number(match[1]) * 1024;
    } catch (error) {
      if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error;
    }
  }
  return { unit, pid: Number(MainPID), pssBytes, restarts: Number(NRestarts ?? 0) };
}
