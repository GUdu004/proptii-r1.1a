import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import * as admin from 'firebase-admin';
import { sendEmail } from '../utils/resend';
import { escapeEmailHtml, renderProptiiEmail } from '../utils/emailLayout';
import { postToGoogleChat } from '../utils/google-chat';
import { dueFeedbackSlot, nextFeedbackSlot, type FeedbackSlot } from '../utils/feedback-schedule';
import { isWorkingDay, londonDate } from '../utils/working-days';

export type ReminderOutcome = 'sent' | 'refused' | 'failed' | 'skipped';
export type RefusalReason = 'no_consent' | 'no_email' | 'no_booking_link';

interface Partner {
  uid: string;
  firstName: string;
  name: string;
  email: string;
  since: string; // ISO
  consent: boolean;
  consentAt: string | null;
}

export interface ReminderRunResult {
  ran: boolean;
  reason?: string;
  partners: number;
  sent: number;
  refused: number;
  failed: number;
  skipped: number;
  outcomes: Array<{ uid: string; slot: string; outcome: ReminderOutcome; reason?: RefusalReason }>;
}

export interface DesignPartnerRow {
  uid: string;
  name: string;
  since: string;
  inChannel: boolean;
  consent: boolean;
  consentAt: string | null;
  nextReminder: { slot: string; due: string } | null;
  lastReminder: { slot: string; outcome: ReminderOutcome; at: string; reason?: string } | null;
}

function toIso(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === 'string') return Number.isNaN(Date.parse(value)) ? null : new Date(value).toISOString();
  if (value instanceof Date) return value.toISOString();
  const v = value as { toDate?: () => Date; _seconds?: number; seconds?: number };
  if (typeof v.toDate === 'function') return v.toDate().toISOString();
  const seconds = v._seconds ?? v.seconds;
  return typeof seconds === 'number' ? new Date(seconds * 1000).toISOString() : null;
}

/**
 * Design partner feedback reminders. Each partner is reminded to book a
 * feedback session weekly in their first month, then monthly for five months.
 *
 * A design partner is an account that signed up through a design partner link,
 * or that staff marked as one in admin. Consent comes first: with no recorded
 * consent, the reminder is refused and recorded as refused, never replaced by
 * another message. Runs at 10:00 London time on working days only.
 */
@Injectable()
export class DesignPartnerRemindersService {
  private readonly logger = new Logger(DesignPartnerRemindersService.name);

  private get db(): FirebaseFirestore.Firestore | null {
    if (!admin.apps.length) return null;
    try {
      return admin.firestore();
    } catch {
      return null;
    }
  }

  @Cron('0 10 * * 1-5', { name: 'design-partner-reminders', timeZone: 'Europe/London' })
  async runScheduled(): Promise<void> {
    if (process.env.DP_FEEDBACK_REMINDERS_ENABLED === 'false') {
      this.logger.log('Design partner reminders are turned off (DP_FEEDBACK_REMINDERS_ENABLED=false)');
      return;
    }
    const r = await this.run();
    this.logger.log(
      `Design partner reminders: ${r.partners} partners, ${r.sent} sent, ${r.refused} refused, ` +
        `${r.failed} failed, ${r.skipped} skipped${r.reason ? `, ${r.reason}` : ''}`,
    );
  }

  async run(opts: { dryRun?: boolean; now?: Date; force?: boolean } = {}): Promise<ReminderRunResult> {
    const now = opts.now ?? new Date();
    const result: ReminderRunResult = { ran: false, partners: 0, sent: 0, refused: 0, failed: 0, skipped: 0, outcomes: [] };
    if (!opts.force && !isWorkingDay(now)) return { ...result, reason: 'not a working day' };
    const db = this.db;
    if (!db) return { ...result, reason: 'Firestore unavailable' };

    const today = londonDate(now);
    const bookingUrl = (process.env.DP_FEEDBACK_BOOKING_URL || '').trim();
    const partners = await this.loadPartners(db);
    result.ran = true;
    result.partners = partners.length;
    const newRefusals: string[] = [];
    const failures: string[] = [];

    for (const p of partners) {
      const records = await this.reminderRecords(db, p.uid);
      const handled = new Set(
        records.filter((r) => r.status === 'sent' || r.status === 'skipped').map((r) => String(r.slot)),
      );
      const due = dueFeedbackSlot(new Date(p.since), today, handled);
      if (!due) continue;

      const refusal: RefusalReason | null = !p.consent
        ? 'no_consent'
        : !p.email
          ? 'no_email'
          : !bookingUrl
            ? 'no_booking_link'
            : null;

      if (opts.dryRun) {
        result.outcomes.push(
          refusal
            ? { uid: p.uid, slot: due.slot.key, outcome: 'refused', reason: refusal }
            : { uid: p.uid, slot: due.slot.key, outcome: 'sent' },
        );
        continue;
      }

      for (const s of due.skipped) {
        await this.record(db, p.uid, s, 'skipped', now);
        result.skipped += 1;
        result.outcomes.push({ uid: p.uid, slot: s.key, outcome: 'skipped' });
      }

      if (refusal) {
        const prior = records.find((r) => r.slot === due.slot.key);
        await this.record(db, p.uid, due.slot, 'refused', now, refusal);
        result.refused += 1;
        result.outcomes.push({ uid: p.uid, slot: due.slot.key, outcome: 'refused', reason: refusal });
        if (!prior || prior.status !== 'refused' || prior.reason !== refusal) newRefusals.push(`${p.uid} (${refusal.replace(/_/g, ' ')})`);
        continue;
      }

      try {
        const id = await sendEmail({
          to: p.email,
          subject: `Your Proptii feedback session: ${due.slot.label.toLowerCase()}`,
          html: this.reminderHtml(p, due.slot, bookingUrl),
          replyTo: (process.env.DP_FEEDBACK_REPLY_TO || '').trim() || undefined,
        });
        await this.record(db, p.uid, due.slot, 'sent', now, undefined, id);
        result.sent += 1;
        result.outcomes.push({ uid: p.uid, slot: due.slot.key, outcome: 'sent' });
      } catch (err: any) {
        this.logger.error(`Feedback reminder ${p.uid}/${due.slot.key} failed: ${err?.message || err}`);
        await this.record(db, p.uid, due.slot, 'failed', now);
        result.failed += 1;
        failures.push(p.uid);
        result.outcomes.push({ uid: p.uid, slot: due.slot.key, outcome: 'failed' });
      }
    }

    // Ops see refusals and failures the same morning. Account IDs only.
    if (!opts.dryRun && (newRefusals.length || failures.length)) {
      const lines = ['*Design partner feedback reminders*'];
      if (result.sent) lines.push(`Sent: ${result.sent}`);
      if (newRefusals.length) lines.push(`Not sent, recorded as refused: ${newRefusals.join(', ')}`);
      if (failures.length) lines.push(`Failed to send (will retry tomorrow): ${failures.join(', ')}`);
      if (newRefusals.some((r) => r.includes('no consent'))) {
        lines.push('Record consent in admin under Design partners once the partner has agreed.');
      }
      await postToGoogleChat(lines.join('\n'), { threadKey: `dp-reminders-${today}` });
    }
    return result;
  }

  private reminderHtml(p: Partner, slot: FeedbackSlot, bookingUrl: string): string {
    const replyTo = (process.env.DP_FEEDBACK_REPLY_TO || '').trim();
    const stopLine = replyTo
      ? 'If you would rather not get these reminders, reply to this email and we will stop.'
      : 'If you would rather not get these reminders, tell us at your next session and we will stop.';
    const when = slot.key.startsWith('w') ? 'this week' : 'this month';
    return renderProptiiEmail({
      title: 'Time for your Proptii feedback session',
      buttonLabel: 'Book a time',
      buttonHref: bookingUrl,
      bodyHtml: `
        <p style="margin:0 0 16px;">Hi ${escapeEmailHtml(p.firstName || 'there')},</p>
        <p style="margin:0 0 16px;">
          Thank you for being a Proptii design partner. Your feedback session for ${when} is due.
          Pick a time that suits you; it takes about 20 minutes.
        </p>
        <p style="margin:0 0 16px;">Tell us what worked, what got in the way and what you wish Proptii did.</p>
        <p style="font-size:12px;color:#9ca3af;">${stopLine}</p>
      `,
    });
  }

  private async record(
    db: FirebaseFirestore.Firestore,
    uid: string,
    slot: FeedbackSlot,
    status: ReminderOutcome,
    now: Date,
    reason?: RefusalReason,
    messageId?: string,
  ) {
    await db
      .collection('feedback_reminders')
      .doc(`${uid}_${slot.key}`)
      .set(
        {
          uid,
          slot: slot.key,
          due: slot.due,
          status,
          reason: reason ?? null,
          messageId: messageId ?? null,
          at: now.toISOString(),
        },
        { merge: true },
      );
  }

  private async reminderRecords(db: FirebaseFirestore.Firestore, uid: string): Promise<Array<Record<string, any>>> {
    const snap = await db.collection('feedback_reminders').where('uid', '==', uid).get();
    return snap.docs.map((d) => d.data());
  }

  private toPartner(uid: string, u: Record<string, any>): Partner | null {
    if (u.designPartner === false || u.excludeFromReports === true) return null;
    const since = toIso(u.designPartnerSince) || toIso(u.signupAttributedAt) || toIso(u.createdAt);
    if (!since) return null;
    const name = String(u.displayName || u.name || u.fullName || '').trim();
    return {
      uid,
      name,
      firstName: String(u.firstName || u.givenName || name.split(/\s+/)[0] || '').trim(),
      email: String(u.email || '').trim().toLowerCase(),
      since,
      consent: u.feedbackReminderConsent === true,
      consentAt: toIso(u.feedbackReminderConsentAt),
    };
  }

  private async loadPartners(db: FirebaseFirestore.Firestore): Promise<Partner[]> {
    const [byChannel, byFlag] = await Promise.all([
      db.collection('users').where('signupChannel', '==', 'design_partner').get(),
      db.collection('users').where('designPartner', '==', true).get(),
    ]);
    const seen = new Map<string, Partner>();
    for (const doc of [...byChannel.docs, ...byFlag.docs]) {
      if (seen.has(doc.id)) continue;
      const p = this.toPartner(doc.id, doc.data() || {});
      if (p) seen.set(doc.id, p);
    }
    return Array.from(seen.values());
  }

  // ─── Admin ────────────────────────────────────────────────────────────────

  async listPartners(now: Date = new Date()): Promise<DesignPartnerRow[]> {
    const db = this.db;
    if (!db) return [];
    const today = londonDate(now);
    const partners = await this.loadPartners(db);
    const rows: DesignPartnerRow[] = [];
    for (const p of partners) {
      const records = await this.reminderRecords(db, p.uid);
      const last = records.sort((a, b) => String(b.at).localeCompare(String(a.at)))[0];
      const userDoc = await db.collection('users').doc(p.uid).get();
      const next = nextFeedbackSlot(new Date(p.since), today);
      rows.push({
        uid: p.uid,
        name: p.name,
        since: p.since,
        inChannel: userDoc.data()?.signupChannel === 'design_partner',
        consent: p.consent,
        consentAt: p.consentAt,
        nextReminder: next ? { slot: next.label, due: next.due } : null,
        lastReminder: last ? { slot: String(last.slot), outcome: last.status, at: String(last.at), reason: last.reason || undefined } : null,
      });
    }
    return rows.sort((a, b) => a.since.localeCompare(b.since));
  }

  /** Staff mark an account as a design partner and record whether they agreed to reminders. */
  async updatePartner(
    uid: string,
    patch: { designPartner?: boolean; feedbackReminderConsent?: boolean },
    staffEmail: string,
  ): Promise<{ success: true }> {
    const db = this.db;
    if (!db) throw new NotFoundException('Database unavailable');
    const ref = db.collection('users').doc(uid);
    const snap = await ref.get();
    if (!snap.exists) throw new NotFoundException('Account not found');
    const now = new Date().toISOString();
    const update: Record<string, any> = {};
    if (typeof patch.designPartner === 'boolean') {
      update.designPartner = patch.designPartner;
      if (patch.designPartner && !snap.data()?.designPartnerSince) update.designPartnerSince = now;
    }
    if (typeof patch.feedbackReminderConsent === 'boolean') {
      update.feedbackReminderConsent = patch.feedbackReminderConsent;
      update.feedbackReminderConsentAt = now;
      update.feedbackReminderConsentBy = staffEmail;
    }
    if (Object.keys(update).length) await ref.set(update, { merge: true });
    return { success: true };
  }
}
