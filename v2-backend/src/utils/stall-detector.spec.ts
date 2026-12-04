import { describe, expect, it } from 'vitest';
import { isWorkingDay, londonDate, workingDaysBetween } from './working-days';
import { arrivedVia, findStalledLandlords, formatStallAlert, type StallCandidate } from './stall-detector';

// 09:15 London on a given date (November and December are GMT, so UTC = London).
const at = (date: string, time = '09:15') => new Date(`${date}T${time}:00Z`);

describe('working days', () => {
  it('counts whole working days between two moments, Monday to Friday only', () => {
    // Active Monday 16 Nov; Tue, Wed, Thu pass before Friday morning.
    expect(workingDaysBetween(at('2026-11-16', '16:00'), at('2026-11-19'))).toBe(2);
    expect(workingDaysBetween(at('2026-11-16', '16:00'), at('2026-11-20'))).toBe(3);
    // Active Thursday; Friday counts, the weekend does not; Monday is today.
    expect(workingDaysBetween(at('2026-11-19'), at('2026-11-23'))).toBe(1);
    expect(workingDaysBetween(at('2026-11-19'), at('2026-11-25'))).toBe(3);
    expect(workingDaysBetween(at('2026-11-20'), at('2026-11-20', '17:00'))).toBe(0);
  });

  it('skips bank holidays', () => {
    // Christmas Day (Fri) and the Boxing Day substitute (Mon 28 Dec) are not working days.
    expect(isWorkingDay(at('2026-12-25'))).toBe(false);
    expect(isWorkingDay(at('2026-12-28'))).toBe(false);
    // Active Wed 23 Dec: Thu 24, Tue 29, Wed 30 are the three working days.
    expect(workingDaysBetween(at('2026-12-23'), at('2026-12-30'))).toBe(2);
    expect(workingDaysBetween(at('2026-12-23'), at('2026-12-31'))).toBe(3);
  });

  it('uses the London calendar date, not UTC', () => {
    // 23:30 UTC on 31 May 2027 is already 1 June in London (BST).
    expect(londonDate(new Date('2027-05-31T23:30:00Z'))).toBe('2027-06-01');
  });
});

function landlord(uid: string, activities: StallCandidate['activities'], extra: Partial<StallCandidate> = {}): StallCandidate {
  return { uid, name: `Name ${uid}`, role: 'landlord', signupChannel: null, signupSource: null, activities, ...extra };
}

describe('findStalledLandlords', () => {
  const friday = at('2026-11-20');

  it('flags a landlord idle for three working days, using their latest action', () => {
    const result = findStalledLandlords([
      landlord('idle', [
        { type: 'account_created', at: '2026-11-10T10:00:00Z' },
        { type: 'property_added', at: '2026-11-16T15:00:00Z' },
      ], { signupChannel: 'design_partner', signupSource: 'dp-acme' }),
      landlord('busy', [{ type: 'invite_sent', at: '2026-11-18T10:00:00Z' }]),
    ], friday);

    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      uid: 'idle',
      idleWorkingDays: 3,
      lastActivity: { type: 'property_added' },
      arrivedVia: 'Design partners (code dp-acme)',
      alertKey: `idle_${Date.parse('2026-11-16T15:00:00Z')}`,
    });
  });

  it('treats a new account with nothing since as stalled', () => {
    const result = findStalledLandlords([landlord('new', [{ type: 'account_created', at: '2026-11-16T09:00:00Z' }])], friday);
    expect(result[0].lastActivity.type).toBe('account_created');
  });

  it('leaves out dormant landlords and ones with no dates', () => {
    expect(findStalledLandlords([
      landlord('old', [{ type: 'property_added', at: '2026-09-01T10:00:00Z' }]),
      landlord('blank', []),
      landlord('bad', [{ type: 'viewing', at: 'not a date' }]),
    ], friday)).toEqual([]);
  });

  it('gives a new alert key once the landlord does something again', () => {
    const before = findStalledLandlords([landlord('x', [{ type: 'property_added', at: '2026-11-16T09:00:00Z' }])], friday)[0];
    const after = findStalledLandlords([landlord('x', [
      { type: 'property_added', at: '2026-11-16T09:00:00Z' },
      { type: 'invite_sent', at: '2026-11-23T09:00:00Z' },
    ])], at('2026-11-27'))[0];
    expect(after.alertKey).not.toBe(before.alertKey);
  });
});

describe('alert text', () => {
  it('says who, what they last did and how they arrived, without contact details', () => {
    const [s] = findStalledLandlords([
      landlord('abc123', [{ type: 'invite_sent', at: '2026-11-16T10:00:00Z' }], { name: 'Sam Host', signupChannel: 'broker', signupSource: 'broker-acme' }),
    ], at('2026-11-20'));
    const text = formatStallAlert(s, 'https://proptii.co/ProptiiAdmin/customers/abc123');
    expect(text).toContain('*Stalled landlord: 3 working days idle*');
    expect(text).toContain('Who: Sam Host (account abc123)');
    expect(text).toContain('Last did: Invited a tenant on Mon 16 Nov');
    expect(text).toContain('Arrived via: Brokers (code broker-acme)');
    expect(text).not.toMatch(/@/);
  });

  it('labels accounts that signed up before tracking started', () => {
    expect(arrivedVia(null, null)).toBe('Unknown (signed up before tracking started)');
    expect(arrivedVia('inbound', 'inbound')).toBe('Inbound');
  });
});
