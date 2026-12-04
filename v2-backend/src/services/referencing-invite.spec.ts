import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BadRequestException } from '@nestjs/common';
import { ReferencingService } from './referencing.service';

const h = vi.hoisted(() => {
  const store = new Map<string, Map<string, Record<string, any>>>();
  const bucket = (name: string) => {
    if (!store.has(name)) store.set(name, new Map());
    return store.get(name)!;
  };
  const refFor = (col: string, id: string) => ({
    id,
    set: async (data: Record<string, any>, opts?: { merge?: boolean }) => {
      const current = bucket(col).get(id);
      bucket(col).set(id, opts?.merge && current ? { ...current, ...data } : { ...data });
    },
    get: async () => ({ id, exists: bucket(col).has(id), data: () => bucket(col).get(id) }),
  });
  const query = (col: string, filters: Array<[string, unknown]>) => {
    const api: any = {
      where: (field: string, _op: string, value: unknown) => query(col, [...filters, [field, value]]),
      limit: () => api,
      get: async () => {
        const docs = Array.from(bucket(col).entries())
          .filter(([, data]) => filters.every(([field, value]) => data[field] === value))
          .map(([id]) => ({ id, ref: refFor(col, id), exists: true, data: () => bucket(col).get(id) }));
        return { docs, empty: docs.length === 0 };
      },
    };
    return api;
  };
  const collection = (name: string) => ({
    doc: (id: string) => refFor(name, id),
    where: (field: string, op: string, value: unknown) => query(name, [[field, value]]),
  });
  const sendEmail = vi.fn(async () => 'email-id');
  return { store, bucket, collection, sendEmail };
});

vi.mock('firebase-admin', () => ({
  apps: [{ name: 'test' }],
  firestore: Object.assign(() => ({ collection: h.collection }), {
    FieldValue: { serverTimestamp: () => 'SERVER_TIME' },
  }),
  storage: () => ({ bucket: () => ({}) }),
}));

vi.mock('../utils/resend', () => ({ sendEmail: h.sendEmail }));

const TOKEN = 'b'.repeat(48);

function seedRequest(overrides: Record<string, any> = {}) {
  h.bucket('referencing_requests').set('req_landlord-1_1', {
    id: 'req_landlord-1_1',
    landlordId: 'landlord-1',
    landlordName: 'Sam Host',
    tenantEmail: 'tara@example.com',
    tenantName: 'Tara Tenant',
    propertyAddress: '1 High St',
    inviteToken: TOKEN,
    expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    status: 'sent',
    ...overrides,
  });
}

describe('referencing invite links', () => {
  let service: ReferencingService;

  beforeEach(() => {
    h.store.clear();
    h.sendEmail.mockClear();
    service = new ReferencingService({} as any);
  });

  it('emails the tenant a tokenized link to the no-account form', async () => {
    const result = await service.sendReferencingRequest({
      tenantEmail: 'Tara@Example.com',
      tenantName: 'Tara Tenant',
      propertyAddress: '1 High St',
      landlordName: 'Sam Host',
      landlordId: 'landlord-1',
    });
    expect(result.success).toBe(true);
    const saved = Array.from(h.bucket('referencing_requests').values())[0];
    expect(saved.inviteToken).toMatch(/^[a-f0-9]{48}$/);
    expect(saved.status).toBe('sent');
    expect(saved.tenantEmail).toBe('tara@example.com');
    const html = (h.sendEmail.mock.calls[0] as any)[0].html as string;
    expect(html).toContain(`/referencing/invite?token=${saved.inviteToken}`);
    expect(html).not.toContain('/dashboard/tenant-referencing');
  });

  it('records a failed send on the request', async () => {
    h.sendEmail.mockRejectedValueOnce(new Error('Resend down'));
    const result = await service.sendReferencingRequest({
      tenantEmail: 'tara@example.com', tenantName: 'Tara', propertyAddress: '', landlordName: 'Sam', landlordId: 'landlord-1',
    });
    expect(result.success).toBe(false);
    const saved = Array.from(h.bucket('referencing_requests').values())[0];
    expect(saved.status).toBe('send_failed');
  });

  it('accepts a live token and refuses made-up, guessable or expired ones', async () => {
    seedRequest();
    await expect(service.validateInviteToken(TOKEN)).resolves.toMatchObject({ valid: true, tenantName: 'Tara Tenant' });
    await expect(service.validateInviteToken('c'.repeat(48))).resolves.toMatchObject({ valid: false });
    // The request's document ID is predictable, so it must not work as a token.
    await expect(service.validateInviteToken('req_landlord-1_1')).resolves.toMatchObject({ valid: false });
    seedRequest({ expiresAt: new Date(Date.now() - 1000).toISOString() });
    await expect(service.validateInviteToken(TOKEN)).resolves.toMatchObject({ valid: false, expired: true });
  });

  it('submits against a live token and marks the request submitted', async () => {
    seedRequest();
    const submit = vi.spyOn(service, 'submitApplication').mockResolvedValue({ success: true } as any);
    await service.submitInviteApplication(TOKEN, { identity: { firstName: 'Tara' } });
    expect(submit).toHaveBeenCalledWith(TOKEN, { identity: { firstName: 'Tara' } });
    expect(h.bucket('referencing_requests').get('req_landlord-1_1')!.status).toBe('submitted');
  });

  describe('a real submission from the invite page', () => {
    const doc = (name: string) => ({ name, type: 'application/pdf', url: `https://storage.example/${name}` });
    // The shape ReferencingInvitePage sends.
    const pageForm = (overrides: Record<string, any> = {}) => ({
      identity: { firstName: 'Jordan', lastName: 'Testperson', email: 'jordan@example.com', dateOfBirth: '1994-03-14', nationality: 'British', identityProof: doc('id.jpg') },
      employment: { employmentStatus: 'Employed', companyDetails: 'Example Widgets Ltd', jobPosition: 'Coordinator', proofDocument: doc('letter.pdf') },
      residential: { currentAddress: '10 Sample Road, London AB1 2CD', residentialStatus: 'Renting', proofDocument: doc('bill.pdf') },
      financial: { monthlyIncome: '2493.76', proofOfIncomeType: 'Payslips', proofOfIncomeDocument: doc('payslip.pdf') },
      guarantor: { hasGuarantor: false },
      ...overrides,
    });
    let notify: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      notify = vi.fn(async () => undefined);
      service = new ReferencingService({ sendReferencingShareNotification: notify } as any);
      h.bucket('users').set('landlord-1', { email: 'Sam@Example.com' });
      seedRequest();
    });

    it('is accepted and reaches the landlord who sent the invite', async () => {
      await expect(service.submitInviteApplication(TOKEN, pageForm())).resolves.toMatchObject({ success: true });

      const share = h.bucket('referencing_shares').get('invite_req_landlord-1_1')!;
      expect(share).toMatchObject({
        userId: TOKEN, claimedBy: 'landlord-1', recipientEmail: 'sam@example.com',
        recipientRole: 'landlord', tenantName: 'Jordan Testperson', source: 'invite',
      });
      expect(notify).toHaveBeenCalledWith(expect.objectContaining({ recipientEmail: 'sam@example.com', tenantName: 'Jordan Testperson' }));
      expect(h.bucket('referencing_requests').get('req_landlord-1_1')).toMatchObject({ status: 'submitted', shareId: 'invite_req_landlord-1_1' });
    });

    it('updates the same share when the tenant submits again', async () => {
      await service.submitInviteApplication(TOKEN, pageForm());
      const first = h.bucket('referencing_shares').get('invite_req_landlord-1_1')!.viewToken;
      await service.submitInviteApplication(TOKEN, pageForm());
      expect(h.bucket('referencing_shares').size).toBe(1);
      expect(h.bucket('referencing_shares').get('invite_req_landlord-1_1')!.viewToken).toBe(first);
    });

    it('asks a full-time worker (dashboard wording) for their employer', async () => {
      const form = pageForm({ employment: { employmentStatus: 'Full-time', companyDetails: '', proofDocument: doc('letter.pdf') } });
      await expect(service.submitInviteApplication(TOKEN, form)).rejects.toThrow(/employment\.employerName/);
    });

    it('does not ask a student for an employer', async () => {
      const form = pageForm({ employment: { employmentStatus: 'Student', companyDetails: '', proofDocument: doc('student-letter.pdf') } });
      await expect(service.submitInviteApplication(TOKEN, form)).resolves.toMatchObject({ success: true });
    });

    it('still refuses an application with a missing step', async () => {
      const form = pageForm({ residential: { currentAddress: '10 Sample Road', proofDocument: doc('bill.pdf') } });
      await expect(service.submitInviteApplication(TOKEN, form)).rejects.toThrow(/residential\.residentialStatus/);
      expect(h.bucket('referencing_shares').size).toBe(0);
    });
  });

  it('refuses a submit with a token that is not live', async () => {
    const submit = vi.spyOn(service, 'submitApplication').mockResolvedValue({ success: true } as any);
    await expect(service.submitInviteApplication('d'.repeat(48), {})).rejects.toBeInstanceOf(BadRequestException);
    expect(submit).not.toHaveBeenCalled();
  });
});
