import { prisma } from './prisma.js';

type ProjectTransactionClient = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/** Project JSON writes serialize on their row. A normal queued edit may outlast Prisma's 5s default. */
export async function projectTransaction<T>(callback: (tx: ProjectTransactionClient) => Promise<T>): Promise<T> {
  try {
    return await prisma.$transaction(callback, { maxWait: 10_000, timeout: 15_000 });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'P2028') {
      Object.assign(error, { incidentCode: 'PROJECT_WRITE_TRANSACTION_EXPIRED' });
    }
    throw error;
  }
}
