import assert from 'node:assert/strict';
import test from 'node:test';
import { requirePermission } from '../../src/middleware/permission.middleware.js';
import { prisma } from '../../src/lib/prisma.js';

const request = { user: { id: 'actor', tenantId: 'company' }, body: { userId: 'actor' } };
function response() {
  return {
    status(code) { this.statusCode = code; return this; },
    json(value) { this.body = value; },
  };
}

test('a missing server-resolved target cannot fall back to a client-supplied employee', async () => {
  const res = response();
  const guard = requirePermission('employee.records.delete', { resolveTarget: async () => null });
  await guard(request, res, () => assert.fail('unexpected authorization'));
  assert.equal(res.statusCode, 404);
});

test('a failed target lookup never continues into a protected operation', async () => {
  const error = new Error('lookup unavailable');
  const guard = requirePermission('employee.records.delete', { resolveTarget: async () => { throw error; } });
  let forwarded;
  await guard(request, response(), err => { forwarded = err; });
  assert.equal(forwarded, error);
});

test('cross-tenant targets are denied before the tenant administrator bypass', async t => {
  const original = prisma.tenantUser.findFirst;
  t.after(() => { prisma.tenantUser.findFirst = original; });
  const lookup = t.mock.fn(async ({ where }) =>
    where.id === 'actor'
      ? { id: 'actor', role: 'SUPER_ADMIN', tenantId: 'company', status: 'ACTIVE' }
      : { id: 'employee', tenantId: 'another-company' });
  prisma.tenantUser.findFirst = lookup;
  const res = response();
  const guard = requirePermission('employee.records.delete', { resolveTarget: async () => ({ targetUserId: 'employee' }) });
  await guard(request, res, () => assert.fail('unexpected authorization'));
  assert.equal(res.statusCode, 403);
  assert.equal(lookup.mock.calls[1].arguments[0].where.id, 'employee');
});
