import { londonDate } from './working-days';

/**
 * Design partner feedback sessions: weekly in the first month, then monthly
 * for five months. Each slot gets one reminder with a booking link.
 */
export const FEEDBACK_SLOTS: ReadonlyArray<{ key: string; label: string; days?: number; months?: number }> = [
  { key: 'w1', label: 'Week 1', days: 7 },
  { key: 'w2', label: 'Week 2', days: 14 },
  { key: 'w3', label: 'Week 3', days: 21 },
  { key: 'w4', label: 'Week 4', days: 28 },
  { key: 'm2', label: 'Month 2', months: 2 },
  { key: 'm3', label: 'Month 3', months: 3 },
  { key: 'm4', label: 'Month 4', months: 4 },
  { key: 'm5', label: 'Month 5', months: 5 },
  { key: 'm6', label: 'Month 6', months: 6 },
];

export interface FeedbackSlot {
  key: string;
  label: string;
  /** London calendar date the reminder is due, YYYY-MM-DD. */
  due: string;
}

export function feedbackSlots(anchor: Date): FeedbackSlot[] {
  return FEEDBACK_SLOTS.map((slot) => {
    const d = new Date(anchor.getTime());
    if (slot.days) d.setUTCDate(d.getUTCDate() + slot.days);
    if (slot.months) d.setUTCMonth(d.getUTCMonth() + slot.months);
    return { key: slot.key, label: slot.label, due: londonDate(d) };
  });
}

/**
 * The reminder to send today, if any: the latest slot that has come due and
 * has not been handled. Earlier slots that were missed are not sent late; the
 * caller marks them skipped so a partner never gets a burst of reminders.
 */
export function dueFeedbackSlot(
  anchor: Date,
  today: string,
  handled: ReadonlySet<string>,
): { slot: FeedbackSlot; skipped: FeedbackSlot[] } | null {
  const slots = feedbackSlots(anchor);
  const due = slots.filter((s) => s.due <= today);
  if (due.length === 0) return null;
  const latest = due[due.length - 1];
  if (handled.has(latest.key)) return null;
  const skipped = due.slice(0, -1).filter((s) => !handled.has(s.key));
  return { slot: latest, skipped };
}

/** The next reminder date after today, for the admin list. */
export function nextFeedbackSlot(anchor: Date, today: string): FeedbackSlot | null {
  return feedbackSlots(anchor).find((s) => s.due > today) ?? null;
}
