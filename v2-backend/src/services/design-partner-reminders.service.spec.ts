import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dueFeedbackSlot, feedbackSlots, nextFeedbackSlot } from '../utils/feedback-schedule';
import { DesignPartnerRemindersService } from './design-partner-reminders.service';

const h = vi.hoisted(() => {
  const store = new Map<string, Map<string, Record<string, any>>>();
  const bucket = (name: string) => {
    if (!store.has(name)) store.set(name, new Map());
    return store.get(name)!;
  };
  const refFor = (col: string, id: string) => ({
    get: async () => ({ id, exists: bucket(col).has(id), data: () => bucket(col).get(id) }),
    set: async (data: Record<string, any>, opts?: { merge?: boolean }) => {
      const cur = bucket(col).get(id);
      bucket(col).set(id, opts?.merge && cur ? { ...cur, ...data } : { ...data });
    },
  });
  const query = (col: string, filters: Array<[string, unknown]>) => ({
    where: (f: string, _op: string, v: unknown) => query(col, [...filters, [f, v]]),
    get: async () => {
      const docs = Array.from(bucket(col).entries())
        .filter(([, d]) => filters.every(([f, v]) => d[f] === v))
        .map(([id, d]) => ({ id, data: () => d }));
      return { docs, empty: docs.length === 0 };
    },
  });
  const collection = (name: string) => ({
    doc: (id: string) => refFor(name, id),
    where: (f: string, _op: string, v: unknown) => query(name, [[f, v]]),
  });
  const sendEmail = vi.fn(async (_p: any) => 'msg-1');
  const post = vi.fn(async (_t: string, _o?: unknown) => ({ ok: true }) as any);
  return { store, bucket, collection, sendEmail, post };
});

vi.mock('firebase-admin', () => ({ apps: [{ name: 'test' }], firestore: () => ({ collection: h.collection }) }));
vi.mock('../utils/resend', () => ({ sendEmail: h.sendEmail }));
vi.mock('../utils/google-chat', () => ({ postToGoogleChat: h.post }));

const since = '2026-11-12T10:00:00Z'; // Thursday

describe('feedback schedule', () => {
  it('is weekly for the first month, then monthly for five months', () => {
    expect(feedbackSlots(new Date(since)).map((s) => `${s.key}:${s.due}`)).toEqual([
      'w1:2026-11-19', 'w2:2026-11-26', 'w3:2026-12-03', 'w4:2026-12-10',
      'm2:2027-01-12', 'm3:2027-02-12', 'm4:2027-03-12', 'm5:2027-04-12', 'm6:2027-05-12',
    ]);
  });

  it('picks the latest due slot and skips missed ones instead of sending a burst', () => {
    expect(dueFeedbackSlot(new Date(since), '2026-11-18', new Set())).toBeNull();
    expect(dueFeedbackSlot(new Date(since), '2026-11-19', new Set())?.slot.key).toBe('w1');
    const late = dueFeedbackSlot(new Date(since), '2026-12-04', new Set(['w1']));
    expect(late?.slot.key).toBe('w3');
    expect(late?.skipped.map((s) => s.key)).toEqual(['w2']);
    expect(dueFeedbackSlot(new Date(since), '2026-12-04', new Set(['w1', 'w3']))).toBeNull();
    expect(nextFeedbackSlot(new Date(since), '2026-12-04')?.key).toBe('w4');
    expect(nextFeedbackSlot(new Date(since), '2027-06-01')).toBeNull();
  });
});

describe('DesignPartnerRemindersService', () => {
  const thursday = new Date('2026-11-19T10:00:00Z');
  let service: DesignPartnerRemindersService;

  beforeEach(() => {
    h.store.clear();
    h.sendEmail.mockReset();
    h.sendEmail.mockResolvedValue('msg-1');
    h.post.mockClear();
    process.env.DP_FEEDBACK_BOOKING_URL = 'https://calendar.app.google/book-feedback';
    delete process.env.DP_FEEDBACK_REPLY_TO;
    const users = h.bucket('users');
    users.set('dp-yes', { signupChannel: 'design_partner', signupAttributedAt: since, email: 'Yes@Example.com', displayName: 'Yara Yes', feedbackReminderConsent: true });
    users.set('dp-no', { signupChannel: 'design_partner', signupAttributedAt: since, email: 'no@example.com', displayName: 'Nia No' });
    users.set('flagged', { designPartner: true, designPartnerSince: since, email: 'f@example.com', displayName: 'Flo Flag', feedbackReminderConsent: true });
    users.set('removed', { signupChannel: 'design_partner', designPartner: false, signupAttributedAt: since, email: 'r@example.com', feedbackReminderConsent: true });
    users.set('test', { signupChannel: 'design_partner', signupAttributedAt: since, email: 't@example.com', feedbackReminderConsent: true, excludeFromReports: true });
    users.set('other', { signupChannel: 'broker', signupAttributedAt: since, email: 'o@example.com', feedbackReminderConsent: true });
    service = new DesignPartnerRemindersService();
  });

  it('sends to partners who consented and refuses, and records, the rest', async () => {
    const r = await service.run({ now: thursday });
    expect(r).toMatchObject({ ran: true, partners: 3, sent: 2, refused: 1, failed: 0 });
    expect(h.sendEmail).toHaveBeenCalledTimes(2);
    const recipients = h.sendEmail.mock.calls.map((c) => c[0].to).sort();
    expect(recipients).toEqual(['f@example.com', 'yes@example.com']);
    const html = h.sendEmail.mock.calls[0][0].html as string;
    expect(html).toContain('https://calendar.app.google/book-feedback');
    expect(h.bucket('feedback_reminders').get('dp-no_w1')).toMatchObject({ status: 'refused', reason: 'no_consent' });
    expect(h.bucket('feedback_reminders').get('dp-yes_w1')).toMatchObject({ status: 'sent', messageId: 'msg-1' });
    // Refusal reported to ops once, by account ID only.
    expect(h.post).toHaveBeenCalledTimes(1);
    expect(h.post.mock.calls[0][0]).toContain('dp-no (no consent)');
    expect(h.post.mock.calls[0][0]).not.toContain('@');
  });

  it('never sends the same slot twice and does not repeat a refusal report', async () => {
    await service.run({ now: thursday });
    h.sendEmail.mockClear();
    h.post.mockClear();
    const again = await service.run({ now: new Date('2026-11-20T10:00:00Z') });
    expect(again.sent).toBe(0);
    expect(h.sendEmail).not.toHaveBeenCalled();
    expect(h.post).not.toHaveBeenCalled();
  });

  it('sends once consent is recorded', async () => {
    await service.run({ now: thursday });
    await service.updatePartner('dp-no', { feedbackReminderConsent: true }, 'ceo@proptii.co');
    expect(h.bucket('users').get('dp-no')).toMatchObject({ feedbackReminderConsent: true, feedbackReminderConsentBy: 'ceo@proptii.co' });
    h.sendEmail.mockClear();
    const r = await service.run({ now: new Date('2026-11-20T10:00:00Z') });
    expect(r.sent).toBe(1);
    expect(h.sendEmail.mock.calls[0][0].to).toBe('no@example.com');
  });

  it('refuses everything without a booking link', async () => {
    delete process.env.DP_FEEDBACK_BOOKING_URL;
    const r = await service.run({ now: thursday });
    expect(r).toMatchObject({ sent: 0, refused: 3 });
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  it('retries a failed send the next working day', async () => {
    h.sendEmail.mockRejectedValueOnce(new Error('Resend down'));
    const first = await service.run({ now: thursday });
    expect(first.failed).toBe(1);
    const second = await service.run({ now: new Date('2026-11-20T10:00:00Z') });
    expect(second.sent).toBe(1);
  });

  it('does nothing at weekends and changes nothing on a dry run', async () => {
    await expect(service.run({ now: new Date('2026-11-21T10:00:00Z') })).resolves.toMatchObject({ ran: false });
    const dry = await service.run({ now: thursday, dryRun: true });
    expect(dry.outcomes).toHaveLength(3);
    expect(h.sendEmail).not.toHaveBeenCalled();
    expect(h.bucket('feedback_reminders').size).toBe(0);
  });

  it('lists partners with consent and next reminder for admin', async () => {
    await service.run({ now: thursday });
    const rows = await service.listPartners(thursday);
    const yes = rows.find((r) => r.uid === 'dp-yes')!;
    expect(yes).toMatchObject({ consent: true, inChannel: true, nextReminder: { slot: 'Week 2', due: '2026-11-26' }, lastReminder: { slot: 'w1', outcome: 'sent' } });
    expect(rows.find((r) => r.uid === 'flagged')?.inChannel).toBe(false);
  });
});
