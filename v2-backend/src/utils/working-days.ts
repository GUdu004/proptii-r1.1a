/**
 * Working days for alerts and reminders: Monday to Friday in London, without
 * England and Wales bank holidays. Extra closed days can be added with the
 * NON_WORKING_DAYS env var (comma-separated YYYY-MM-DD).
 */

const ZONE = 'Europe/London';

// England and Wales bank holidays (gov.uk), through 2027.
const BANK_HOLIDAYS = new Set([
  '2026-12-25', '2026-12-28',
  '2027-01-01', '2027-03-26', '2027-03-29', '2027-05-03', '2027-05-31',
  '2027-08-30', '2027-12-27', '2027-12-28',
]);

function extraClosedDays(): Set<string> {
  return new Set(
    String(process.env.NON_WORKING_DAYS || '')
      .split(',')
      .map((d) => d.trim())
      .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)),
  );
}

/** The calendar date in London, as YYYY-MM-DD. */
export function londonDate(at: Date): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
}

function weekday(date: string): number {
  // Noon UTC keeps the weekday stable whatever the server's time zone.
  return new Date(`${date}T12:00:00Z`).getUTCDay();
}

function nextDate(date: string): string {
  const d = new Date(`${date}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

export function isWorkingDate(date: string): boolean {
  const day = weekday(date);
  if (day === 0 || day === 6) return false;
  return !BANK_HOLIDAYS.has(date) && !extraClosedDays().has(date);
}

export function isWorkingDay(at: Date): boolean {
  return isWorkingDate(londonDate(at));
}

/**
 * Whole working days that passed between two moments: the days strictly after
 * `from`'s date and strictly before `to`'s date. Active on Monday and checked
 * on Thursday morning gives 2 (Tuesday, Wednesday); on Friday morning, 3.
 */
export function workingDaysBetween(from: Date, to: Date): number {
  const start = londonDate(from);
  const end = londonDate(to);
  if (start >= end) return 0;
  let count = 0;
  for (let d = nextDate(start); d < end; d = nextDate(d)) {
    if (isWorkingDate(d)) count += 1;
  }
  return count;
}
