import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Prisma } from '@prisma/client'
import { mockDatabase, request } from './route-fixture.js'

test('trash page and count use the same scoped filters, with deterministic order for simultaneous deletions', async (t) => {
  const { fileRouter } = await import('../src/modules/files/file.routes.js')
  const where = { userId: 'user', status: 'deleted', name: { contains: 'report', mode: 'insensitive' } }
  await mockDatabase(t, {
    file: {
      findMany: async (args: Prisma.FileFindManyArgs) => {
        assert.deepEqual(args.where, where)
        assert.deepEqual(args.orderBy, [{ deletedAt: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }])
        assert.equal(args.skip, 50)
        assert.equal(args.take, 25)
        return [{ id: 'last', sizeBytes: 123n }]
      },
      count: async (args: Prisma.FileCountArgs) => {
        assert.deepEqual(args.where, where)
        return 51
      },
    },
  })
  const { data } = await request(fileRouter, 'GET', '/trash?page=3&pageSize=25&q=%20report%20')
  assert.deepEqual(data, { files: [{ id: 'last', sizeBytes: '123' }], total: 51, totalPages: 3, page: 3, pageSize: 25 })
})

test('legacy trash requests avoid counting and preserve the response shape, invalid page bounds are rejected', async (t) => {
  const { fileRouter } = await import('../src/modules/files/file.routes.js')
  await mockDatabase(t, {
    file: {
      findMany: async (args: Prisma.FileFindManyArgs) => {
        assert.deepEqual(args.where, { userId: 'user', status: 'deleted' })
        assert.equal(args.skip, undefined)
        assert.equal(args.take, undefined)
        return [{ id: 'file', sizeBytes: 0n }]
      },
    },
  })
  assert.deepEqual((await request(fileRouter, 'GET', '/trash')).data, { files: [{ id: 'file', sizeBytes: '0' }] })
  for (const query of ['page=0', 'page=1.5', 'pageSize=201']) {
    await assert.rejects(request(fileRouter, 'GET', '/trash?' + query), { name: 'ZodError' })
  }
})

test('bulk trash and restore audit only rows changed by the scoped update, in a single insert', async (t) => {
  const { fileRouter } = await import('../src/modules/files/file.routes.js')
  const fileIds = Array.from({ length: 100 }, (_, i) => String(i))
  const files = fileIds.slice(1).map((id) => ({ id, name: 'photo-' + id }))
  const updates: Prisma.FileUpdateManyAndReturnArgs[] = []
  const audits: Prisma.AuditLogCreateManyArgs[] = []
  await mockDatabase(t, {
    file: { updateManyAndReturn: async (args: Prisma.FileUpdateManyAndReturnArgs) => { updates.push(args); return files } },
    auditLog: { createMany: async (args: Prisma.AuditLogCreateManyArgs) => { audits.push(args) } },
  })
  assert.equal((await request(fileRouter, 'DELETE', '/batch', { fileIds })).data.deleted, 99)
  assert.equal((await request(fileRouter, 'POST', '/batch/restore', { fileIds })).data.restored, 99)
  assert.equal(updates.length, 2)
  assert.equal(audits.length, 2)
  for (const [i, status] of ['active', 'deleted'].entries()) {
    assert.deepEqual(updates[i].where, { id: { in: fileIds }, userId: 'user', status })
    assert.deepEqual(audits[i].data, files.map(({ id, name }) => ({
      userId: 'user', action: i ? 'RESTORE_FILE' : 'TRASH_FILE', entityType: 'file', entityId: id, metadata: JSON.stringify({ name }),
    })))
  }
})
