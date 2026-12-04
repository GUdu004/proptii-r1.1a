import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BadRequestException, ConflictException, ForbiddenException, GoneException, NotFoundException } from '@nestjs/common';
import { ViewingRequestService } from './viewing-request.service';

const h = vi.hoisted(() => {
  const rows = new Map<string, Record<string, any>>();
  const applyPatch = (current: Record<string, any>, patch: Record<string, any>) => {
    for (const [key, value] of Object.entries(patch)) {
      if (value && typeof value === 'object' && '__arrayUnion' in value) {
        const existing: unknown[] = Array.isArray(current[key]) ? current[key] : [];
        current[key] = [...existing, ...(value as any).__arrayUnion.filter((v: unknown) => !existing.includes(v))];
      } else {
        current[key] = value;
      }
    }
  };
  const refFor = (id: string) => ({
    id,
    update: async (patch: Record<string, any>) => {
      const current = rows.get(id);
      if (!current) throw new Error(`missing viewings/${id}`);
      applyPatch(current, patch);
    },
    get: async () => ({ id, ref: refFor(id), exists: rows.has(id), data: () => rows.get(id) }),
  });
  const query = (filters: Array<[string, string, unknown]>) => {
    const api: any = {
      where: (field: string, op: string, value: unknown) => query([...filters, [field, op, value]]),
      limit: () => api,
      orderBy: () => api,
      get: async () => {
        const docs = Array.from(rows.entries())
          .filter(([, data]) => filters.every(([field, op, value]) =>
            op === 'array-contains' ? Array.isArray(data[field]) && data[field].includes(value) : data[field] === value))
          .map(([id]) => ({ id, ref: refFor(id), exists: true, data: () => rows.get(id) }));
        return { docs, empty: docs.length === 0 };
      },
    };
    return api;
  };
  const collection = () => ({
    doc: (id: string) => refFor(id),
    where: (field: string, op: string, value: unknown) => query([[field, op, value]]),
  });
  return { rows, collection };
});

vi.mock('firebase-admin', () => {
  const firestore = Object.assign(() => ({ collection: h.collection }), {
    FieldValue: { arrayUnion: (...values: unknown[]) => ({ __arrayUnion: values }) },
  });
  return {
    apps: [{ name: 'test' }],
    firestore,
    auth: () => ({
      getUser: async () => { throw new Error('missing'); },
      getUserByEmail: async () => { throw new Error('missing'); },
    }),
  };
});

const landlord = { uid: 'landlord-1', email: 'landlord@test.com', role: 'landlord' };
const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);

function seedViewing(overrides: Record<string, any> = {}) {
  h.rows.set('v1', {
    id: 'v1',
    status: 'confirmed',
    landlordId: 'landlord-1',
    agentEmail: 'landlord@test.com',
    propertyId: 'p1',
    property: { street: '1 High St', town: 'Leeds', postcode: 'LS1 1AA', agent: { id: 'landlord-1', name: 'Sam Host', email: 'landlord@test.com' } },
    viewingDetails: {
      date: tomorrow,
      time: '14:00',
      preference: 'In-Person Viewing',
      userDetails: { fullName: 'Tara Tenant', email: 'tara@example.com', phoneNumber: '07000000000' },
    },
    ...overrides,
  });
}

async function linkToken(service: ViewingRequestService): Promise<string> {
  const { url } = await service.createInviteLink('v1', landlord);
  return new URL(url).searchParams.get('token') as string;
}

describe('viewing invite links', () => {
  let service: ViewingRequestService;

  beforeEach(() => {
    h.rows.clear();
    seedViewing();
    service = new ViewingRequestService();
  });

  it('gives the landlord a link and stores only a hash of the token', async () => {
    const { url, expiresAt } = await service.createInviteLink('v1', landlord);
    const token = new URL(url).searchParams.get('token') as string;
    expect(url).toMatch(/\/viewing-invite\?token=[a-f0-9]{48}$/);
    expect(new Date(expiresAt).getTime()).toBeGreaterThan(Date.now());
    const stored = h.rows.get('v1')!;
    expect(stored.inviteTokenHashes).toHaveLength(1);
    expect(stored.inviteTokenHashes[0]).not.toBe(token);
    expect(JSON.stringify(stored)).not.toContain(token);
  });

  it('refuses a link to the applicant themselves', async () => {
    await expect(service.createInviteLink('v1', { uid: 'tenant-9', email: 'tara@example.com' }))
      .rejects.toBeInstanceOf(ForbiddenException);
  });

  it('shows the tenant the viewing without any contact details', async () => {
    const token = await linkToken(service);
    const view = await service.getByInviteToken(token);
    expect(view).toMatchObject({
      status: 'confirmed',
      date: tomorrow,
      time: '14:00',
      hostName: 'Sam Host',
      tenantFirstName: 'Tara',
      property: { street: '1 High St', town: 'Leeds', postcode: 'LS1 1AA' },
    });
    const text = JSON.stringify(view);
    expect(text).not.toContain('@');
    expect(text).not.toContain('07000000000');
  });

  it('rejects unknown and expired tokens', async () => {
    await expect(service.getByInviteToken('a'.repeat(48))).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.getByInviteToken('not-a-token')).rejects.toBeInstanceOf(NotFoundException);
    const token = await linkToken(service);
    h.rows.get('v1')!.inviteExpiresAt = new Date(Date.now() - 1000).toISOString();
    await expect(service.getByInviteToken(token)).rejects.toBeInstanceOf(GoneException);
  });

  it('records that the tenant will attend', async () => {
    const token = await linkToken(service);
    const { viewing, notify } = await service.respondToInvite(token, { action: 'attending' });
    expect(viewing.tenantResponse).toBe('attending');
    expect(viewing.status).toBe('confirmed');
    expect(notify).toMatchObject({ viewingId: 'v1', landlordId: 'landlord-1', managerEmail: 'landlord@test.com' });
  });

  it('records a reschedule request and checks the new slot', async () => {
    const token = await linkToken(service);
    await expect(service.respondToInvite(token, { action: 'reschedule', proposedDate: 'soon' }))
      .rejects.toBeInstanceOf(BadRequestException);
    await expect(service.respondToInvite(token, { action: 'reschedule', proposedDate: '2020-01-01', proposedTime: '10:00' }))
      .rejects.toBeInstanceOf(BadRequestException);
    const { viewing } = await service.respondToInvite(token, {
      action: 'reschedule', proposedDate: tomorrow, proposedTime: '16:30', message: 'After work please',
    });
    expect(viewing.tenantResponse).toBe('reschedule_requested');
    expect(viewing.rescheduleRequest).toMatchObject({ date: tomorrow, time: '16:30', message: 'After work please' });
  });

  it('lets the tenant cancel once, then refuses further changes', async () => {
    const token = await linkToken(service);
    const { viewing } = await service.respondToInvite(token, { action: 'cancel', message: 'Found a place' });
    expect(viewing.status).toBe('cancelled');
    expect(h.rows.get('v1')!.cancelledBy).toBe('tenant');
    await expect(service.respondToInvite(token, { action: 'attending' })).rejects.toBeInstanceOf(ConflictException);
  });

  it('never returns token hashes from the normal viewing API', async () => {
    await linkToken(service);
    const view = await service.getViewingById('v1', landlord);
    expect(view).not.toHaveProperty('inviteTokenHashes');
  });
});
