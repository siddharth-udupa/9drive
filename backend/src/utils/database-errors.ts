import { PrismaClientKnownRequestError } from '@prisma/client/runtime/library'

// Connection loss, pool and transaction timeouts, write conflicts and connection limits.
const transientCodes = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2028', 'P2034', 'P2037'])
const transientSqlStates = new Set(['40001', '40P01', '55P03', '57014'])

export function transientDatabaseCode(error: unknown) {
  if (!(error instanceof PrismaClientKnownRequestError)) return
  if (transientCodes.has(error.code)) return error.code
  if (error.code === 'P2010' && transientSqlStates.has(String(error.meta?.code))) return error.code
}
