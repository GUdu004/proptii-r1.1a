import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import * as admin from 'firebase-admin';
import { isStaffEmail } from '../guards/admin.guard';
import { postToGoogleChat } from '../utils/google-chat';
import {
  findStalledLandlords,
  formatStallAlert,
  type LandlordActivity,
  type LandlordActivityType,
  type StallCandidate,
  type StalledLandlord,
} from '../utils/stall-detector';
import { isWorkingDay, londonDate } from '../utils/working-days';

/** Never post more than this many alerts in one morning; the rest are summarised. */
const MAX_ALERTS_PER_RUN = 15;

export interface StallRunResult {
  ran: boolean;
  reason?: string;
  checked: number;
  stalled: number;
  alreadyAlerted: number;
  posted: number;
  failed: number;
  chat: 'sent' | 'not_configured' | 'failed' | 'dry_run' | 'nothing_to_send';
  alerts: Array<Pick<StalledLandlord, 'uid' | 'idleWorkingDays' | 'arrivedVia'> & { lastActivity: string }>;
}

function toIso(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === 'string') return Number.isNaN(Date.parse(value)) ? null : new Date(value).toISOString();
  if (typeof value === 'number') return new Date(value).toISOString();
  if (value instanceof Date) return value.toISOString();
  const v = value as { toDate?: () => Date; _seconds?: number; seconds?: number };
  if (typeof v.toDate === 'function') return v.toDate().toISOString();
  const seconds = v._seconds ?? v.seconds;
  return typeof seconds === 'number' ? new Date(seconds * 1000).toISOString() : null;
}

/**
 * Stall alerts: a landlord or agent who has done nothing for three working
 * days gets one alert in the ops Google Chat space, saying who, what they last
 * did and how they arrived. Runs at 09:15 London time on working days only, so
 * nothing fires at weekends and Monday's run covers Friday's idle landlords.
 */
@Injectable()
export class StallAlertsService {
  private readonly logger = new Logger(StallAlertsService.name);

  private get db(): FirebaseFirestore.Firestore | null {
    if (!admin.apps.length) return null;
    try {
      return admin.firestore();
    } catch {
      return null;
    }
  }

  @Cron('15 9 * * 1-5', { name: 'stall-alerts', timeZone: 'Europe/London' })
  async runScheduled(): Promise<void> {
    if (process.env.STALL_ALERTS_ENABLED === 'false') {
      this.logger.log('Stall alerts are turned off (STALL_ALERTS_ENABLED=false)');
      return;
    }
    const result = await this.run();
    this.logger.log(
      `Stall check: ${result.checked} checked, ${result.stalled} stalled, ${result.posted} posted, ` +
        `${result.alreadyAlerted} already alerted, chat=${result.chat}${result.reason ? `, ${result.reason}` : ''}`,
    );
  }

  async run(opts: { dryRun?: boolean; now?: Date; force?: boolean } = {}): Promise<StallRunResult> {
    const now = opts.now ?? new Date();
    const empty: StallRunResult = {
      ran: false, checked: 0, stalled: 0, alreadyAlerted: 0, posted: 0, failed: 0, chat: 'nothing_to_send', alerts: [],
    };
    if (!opts.force && !isWorkingDay(now)) return { ...empty, reason: 'not a working day' };
    const db = this.db;
    if (!db) return { ...empty, reason: 'Firestore unavailable' };

    const candidates = await this.loadCandidates(db);
    const stalled = findStalledLandlords(candidates, now);

    const fresh: StalledLandlord[] = [];
    let alreadyAlerted = 0;
    for (const s of stalled) {
      const seen = await db.collection('stall_alerts').doc(s.alertKey).get();
      if (seen.exists) alreadyAlerted += 1;
      else fresh.push(s);
    }

    const result: StallRunResult = {
      ran: true,
      checked: candidates.length,
      stalled: stalled.length,
      alreadyAlerted,
      posted: 0,
      failed: 0,
      chat: 'nothing_to_send',
      alerts: fresh.map((s) => ({
        uid: s.uid,
        idleWorkingDays: s.idleWorkingDays,
        arrivedVia: s.arrivedVia,
        lastActivity: s.lastActivity.type,
      })),
    };
    if (fresh.length === 0) return result;
    if (opts.dryRun) return { ...result, chat: 'dry_run' };

    const frontendUrl = (process.env.FRONTEND_URL || 'https://proptii.co').replace(/\/+$/, '');
    const threadKey = `stall-alerts-${londonDate(now)}`;
    const toSend = fresh.slice(0, MAX_ALERTS_PER_RUN);

    for (const s of toSend) {
      const text = formatStallAlert(s, `${frontendUrl}/ProptiiAdmin/customers/${encodeURIComponent(s.uid)}`);
      const posted = await postToGoogleChat(text, { threadKey });
      if (!posted.ok) {
        result.failed += 1;
        result.chat = posted.reason === 'not_configured' ? 'not_configured' : 'failed';
        if (posted.reason === 'not_configured') break; // nothing will send; try again tomorrow
        continue;
      }
      result.posted += 1;
      result.chat = 'sent';
      // Recorded only after Chat accepts it, so a failed post is retried on the next run.
      // create() fails if another instance already recorded this alert.
      await db
        .collection('stall_alerts')
        .doc(s.alertKey)
        .create({
          uid: s.uid,
          lastActivityType: s.lastActivity.type,
          lastActivityAt: s.lastActivity.at,
          idleWorkingDays: s.idleWorkingDays,
          alertedAt: now.toISOString(),
        })
        .catch(() => undefined);
    }

    if (fresh.length > toSend.length && result.chat === 'sent') {
      await postToGoogleChat(
        `…and ${fresh.length - toSend.length} more stalled landlords. See the admin customer list.`,
        { threadKey },
      );
    }
    return result;
  }

  /** Landlords and agents, excluding staff and test accounts, with what they have done. */
  private async loadCandidates(db: FirebaseFirestore.Firestore): Promise<StallCandidate[]> {
    const users = await db.collection('users').where('role', 'in', ['landlord', 'agent']).limit(1000).get();
    const candidates: StallCandidate[] = [];

    for (const doc of users.docs) {
      const u = doc.data() || {};
      if (u.excludeFromReports === true) continue;
      if (isStaffEmail(u.email)) continue;
      const activities = await this.activitiesFor(db, doc.id, u);
      candidates.push({
        uid: doc.id,
        name: String(u.displayName || u.name || u.fullName || '').trim(),
        role: String(u.role || 'landlord'),
        signupChannel: u.signupChannel || null,
        signupSource: u.signupSource || null,
        activities,
      });
    }
    return candidates;
  }

  private async activitiesFor(db: FirebaseFirestore.Firestore, uid: string, user: any): Promise<LandlordActivity[]> {
    const out: LandlordActivity[] = [];
    const add = (type: LandlordActivityType, value: unknown) => {
      const at = toIso(value);
      if (at) out.push({ type, at });
    };
    const byField = async (collection: string, field: string) => {
      try {
        return (await db.collection(collection).where(field, '==', uid).limit(200).get()).docs;
      } catch (err: any) {
        this.logger.warn(`Stall check could not read ${collection}: ${err?.message || err}`);
        return [];
      }
    };

    add('account_created', user.createdAt || user.roleAssignedAt);

    for (const p of await byField('properties', 'landlordId')) {
      const d = p.data();
      add('property_added', d.createdAt);
      const created = toIso(d.createdAt);
      const updated = toIso(d.updatedAt);
      if (updated && updated !== created) add('property_updated', d.updatedAt);
    }
    for (const i of await byField('tenant_invitations', 'landlordId')) add('invite_sent', i.data().sentAt || i.data().createdAt);
    for (const field of ['landlordId', 'agentId']) {
      for (const v of await byField('viewings', field)) add('viewing', v.data().updatedAt || v.data().createdAt);
    }
    for (const r of await byField('referencing_requests', 'landlordId')) add('referencing_requested', r.data().createdAt);
    for (const c of await byField('contracts', 'landlordId')) add('contract_sent', c.data().sentDate || c.data().createdAt);

    return out;
  }
}
