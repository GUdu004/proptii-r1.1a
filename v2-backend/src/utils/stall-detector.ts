import { CHANNEL_LABELS } from './signup-report';
import { workingDaysBetween } from './working-days';

/** Things a landlord does that count as progress. */
export type LandlordActivityType =
  | 'account_created'
  | 'property_added'
  | 'property_updated'
  | 'invite_sent'
  | 'viewing'
  | 'referencing_requested'
  | 'contract_sent';

export const ACTIVITY_LABELS: Record<LandlordActivityType, string> = {
  account_created: 'Created their account, nothing since',
  property_added: 'Added a property',
  property_updated: 'Updated a property',
  invite_sent: 'Invited a tenant',
  viewing: 'Arranged or updated a viewing',
  referencing_requested: 'Requested tenant referencing',
  contract_sent: 'Sent a contract',
};

export interface LandlordActivity {
  type: LandlordActivityType;
  at: string; // ISO time
}

export interface StallCandidate {
  uid: string;
  name: string;
  role: string;
  signupChannel: string | null;
  signupSource: string | null;
  activities: LandlordActivity[];
}

export interface StalledLandlord {
  uid: string;
  name: string;
  role: string;
  idleWorkingDays: number;
  lastActivity: LandlordActivity;
  arrivedVia: string;
  /** One alert per idle stretch: the key changes when they do something new. */
  alertKey: string;
}

export const STALL_THRESHOLD_WORKING_DAYS = 3;
/** Landlords idle longer than this are dormant, not stalled, and are not alerted. */
export const STALL_LOOKBACK_DAYS = 30;

export function latestActivity(activities: LandlordActivity[]): LandlordActivity | null {
  let latest: LandlordActivity | null = null;
  for (const a of activities) {
    const t = Date.parse(a.at);
    if (Number.isNaN(t)) continue;
    if (!latest || t > Date.parse(latest.at)) latest = a;
  }
  return latest;
}

export function arrivedVia(channel: string | null, source: string | null): string {
  if (!channel && !source) return 'Unknown (signed up before tracking started)';
  const label = (channel && CHANNEL_LABELS[channel]) || channel || 'Unknown';
  return source && source !== 'inbound' && source !== channel ? `${label} (code ${source})` : label;
}

export function findStalledLandlords(
  candidates: StallCandidate[],
  now: Date,
  opts: { threshold?: number; lookbackDays?: number } = {},
): StalledLandlord[] {
  const threshold = opts.threshold ?? STALL_THRESHOLD_WORKING_DAYS;
  const lookbackMs = (opts.lookbackDays ?? STALL_LOOKBACK_DAYS) * 86_400_000;
  const stalled: StalledLandlord[] = [];

  for (const c of candidates) {
    const last = latestActivity(c.activities);
    if (!last) continue;
    const lastAt = new Date(last.at);
    if (now.getTime() - lastAt.getTime() > lookbackMs) continue;
    const idle = workingDaysBetween(lastAt, now);
    if (idle < threshold) continue;
    stalled.push({
      uid: c.uid,
      name: c.name,
      role: c.role,
      idleWorkingDays: idle,
      lastActivity: last,
      arrivedVia: arrivedVia(c.signupChannel, c.signupSource),
      alertKey: `${c.uid}_${lastAt.getTime()}`,
    });
  }

  return stalled.sort((a, b) => b.idleWorkingDays - a.idleWorkingDays);
}

function shortDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'Europe/London' });
}

/** Text for one Google Chat alert. Name and account ID only: no email, phone or address. */
export function formatStallAlert(s: StalledLandlord, adminUrl?: string): string {
  const lines = [
    `*Stalled ${s.role || 'landlord'}: ${s.idleWorkingDays} working days idle*`,
    `Who: ${s.name || 'Name not set'} (account ${s.uid})`,
    `Last did: ${ACTIVITY_LABELS[s.lastActivity.type]} on ${shortDate(s.lastActivity.at)}`,
    `Arrived via: ${s.arrivedVia}`,
  ];
  if (adminUrl) lines.push(`Open in admin: ${adminUrl}`);
  return lines.join('\n');
}
