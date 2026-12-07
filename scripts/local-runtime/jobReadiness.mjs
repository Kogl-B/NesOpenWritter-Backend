import { prisma } from '../../dist/lib/prisma.js';

const target = new URL(process.env.DATABASE_URL ?? '');
if (!['localhost', '127.0.0.1'].includes(target.hostname) || target.port !== '5434'
    || target.pathname !== '/nesopenwritter') throw new Error('LOCAL_RUNTIME_DATABASE_TARGET_INVALID');
const busy = await prisma.$transaction(async (transaction) => {
  await transaction.$executeRawUnsafe('SET TRANSACTION READ ONLY');
  return transaction.aiJob.count({ where: { status: { in: ['running', 'queued'] } } });
});
await prisma.$disconnect();
console.log(JSON.stringify({ code: busy ? 'LOCAL_RUNTIME_AI_JOBS_IN_FLIGHT' : 'LOCAL_RUNTIME_AI_JOBS_IDLE', busy }));
process.exitCode = busy ? 75 : 0;
