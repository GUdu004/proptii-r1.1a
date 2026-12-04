import { beforeEach, describe, expect, it, vi } from 'vitest';
import { StallAlertsService } from './stall-alerts.service';

const h = vi.hoisted(() => {
  const store = new Map<string, Map<string, Record<string, any>>>();
  const bucket = (name: string) => {
    if (!store.has(name)) store.set(name, new Map());
    return store.get(name)!;
  };
  const refFor = (col: string, id: string) => ({
    get: async () => ({ id, exists: bucket(col).has(id), data: () => bucket(col).get(id) }),
    create: async (data: Record<string, any>) => {
      if (bucket(col).has(id)) throw new Error('ALREADY_EXISTS');
      bucket(col).set(id, data);
    },
  });
  const query = (col: string, filters: Array<[string, string, unknown]>) => {
    const api: any = {
      where: (field: string, op: string, value: unknown) => query(col, [...filters, [field, op, value]]),
      limit: () => api,
      get: async () => {
        const docs = Array.from(bucket(col).entries())
          .filter(([, d]) => filters.every(([f, op, v]) => (op === 'in' ? (v as unknown[]).includes(d[f]) : d[f] === v)))
          .map(([id, d]) => ({ id, data: () => d }));
        return { docs, empty: docs.length === 0 };
      },
    };
    return api;
  };
  const collection = (name: string) => ({
    doc: (id: string) => refFor(name, id),
    where: (f: string, op: string, v: unknown) => query(name, [[f, op, v]]),
  });
  const post = vi.fn(async (_text: string, _opts?: unknown) => ({ ok: true }) as any);
  return { store, bucket, collection, post };
});

vi.mock('firebase-admin', () => ({ apps: [{ name: 'test' }], firestore: () => ({ collection: h.collection }) }));
vi.mock('../utils/google-chat', () => ({ postToGoogleChat: h.post }));

const friday = new Date('2026-11-20T09:15:00Z');

function seed() {
  const users = h.bucket('users');
  users.set('idle-1', { role: 'landlord', displayName: 'Ida Idle', email: 'ida@example.com', createdAt: '2026-11-10T10:00:00Z', signupChannel: 'design_partner', signupSource: 'dp-acme' });
  users.set('busy-1', { role: 'landlord', displayName: 'Bo Busy', email: 'bo@example.com', createdAt: '2026-11-10T10:00:00Z' });
  users.set('staff-1', { role: 'landlord', displayName: 'Staff', email: 'someone@proptii.co', createdAt: '2026-11-10T10:00:00Z' });
  users.set('test-1', { role: 'agent', displayName: 'Test', email: 't@example.com', createdAt: '2026-11-10T10:00:00Z', excludeFromReports: true });
  users.set('tenant-1', { role: 'tenant', displayName: 'Tenant', email: 'tn@example.com', createdAt: '2026-11-10T10:00:00Z' });
  h.bucket('properties').set('p1', { landlordId: 'idle-1', createdAt: '2026-11-16T15:00:00Z', updatedAt: '2026-11-16T15:00:00Z' });
  h.bucket('tenant_invitations').set('i1', { landlordId: 'busy-1', sentAt: '2026-11-19T11:00:00Z' });
}

describe('StallAlertsService', () => {
  let service: StallAlertsService;

  beforeEach(() => {
    h.store.clear();
    h.post.mockReset();
    h.post.mockResolvedValue({ ok: true });
    seed();
    service = new StallAlertsService();
  });

  it('posts one alert per stalled landlord and records it', async () => {
    const result = await service.run({ now: friday });
    expect(result).toMatchObject({ ran: true, checked: 2, stalled: 1, posted: 1, chat: 'sent' });
    expect(h.post).toHaveBeenCalledTimes(1);
    const [text, opts] = h.post.mock.calls[0];
    expect(text).toContain('Who: Ida Idle (account idle-1)');
    expect(text).toContain('Last did: Added a property');
    expect(text).toContain('Arrived via: Design partners (code dp-acme)');
    expect(text).toContain('/ProptiiAdmin/customers/idle-1');
    expect(text).not.toContain('ida@example.com');
    expect(opts).toEqual({ threadKey: 'stall-alerts-2026-11-20' });
    expect(h.bucket('stall_alerts').size).toBe(1);
  });

  it('does not alert the same idle stretch twice', async () => {
    await service.run({ now: friday });
    const second = await service.run({ now: new Date('2026-11-23T09:15:00Z') });
    expect(second).toMatchObject({ stalled: 1, alreadyAlerted: 1, posted: 0 });
    expect(h.post).toHaveBeenCalledTimes(1);
  });

  it('does nothing at weekends unless forced', async () => {
    const saturday = new Date('2026-11-21T09:15:00Z');
    await expect(service.run({ now: saturday })).resolves.toMatchObject({ ran: false, reason: 'not a working day' });
    expect(h.post).not.toHaveBeenCalled();
  });

  it('reports without posting on a dry run', async () => {
    const result = await service.run({ now: friday, dryRun: true });
    expect(result).toMatchObject({ chat: 'dry_run', posted: 0, alerts: [{ uid: 'idle-1', lastActivity: 'property_added' }] });
    expect(h.post).not.toHaveBeenCalled();
    expect(h.bucket('stall_alerts').size).toBe(0);
  });

  it('keeps a failed post for the next run', async () => {
    h.post.mockResolvedValueOnce({ ok: false, reason: 'http_error', status: 500 });
    const first = await service.run({ now: friday });
    expect(first).toMatchObject({ posted: 0, failed: 1, chat: 'failed' });
    expect(h.bucket('stall_alerts').size).toBe(0);
    const retry = await service.run({ now: friday });
    expect(retry).toMatchObject({ posted: 1, chat: 'sent' });
  });

  it('says so when Google Chat is not set up', async () => {
    h.post.mockResolvedValue({ ok: false, reason: 'not_configured' });
    await expect(service.run({ now: friday })).resolves.toMatchObject({ chat: 'not_configured', posted: 0 });
  });
});
