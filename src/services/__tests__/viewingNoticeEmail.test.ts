import { describe, expect, it } from 'vitest';
import { viewingNoticeHtml } from '../emailService';

const formData = {
  property: { street: '1 Test Street', postcode: 'AB1 2CD' },
  viewing: { date: '2026-12-02', time: '14:00', rescheduleMessage: 'Change in schedule' },
  manager: { name: 'Lee Landlord', email: 'lee@example.com' },
  user: { name: 'Tara Tenant', email: 'tara@example.com' },
  inviteUrl: 'http://localhost:5173/viewing-invite?token=abc',
};

describe('viewing notice email', () => {
  it('shows the landlord as the sender when it goes to the tenant', () => {
    const html = viewingNoticeHtml({ to: 'Tara@Example.com', subject: 'Viewing Rescheduled', formData } as any);
    expect(html).toContain('<strong>From:</strong> Lee Landlord (lee@example.com)');
    expect(html).not.toContain('Tara Tenant');
    expect(html).toContain('Confirm, reschedule or cancel');
  });

  it('still shows the tenant as the sender when it goes to the landlord', () => {
    const html = viewingNoticeHtml({ to: 'lee@example.com', subject: 'Viewing cancelled', formData: { ...formData, inviteUrl: undefined } } as any);
    expect(html).toContain('<strong>From:</strong> Tara Tenant (tara@example.com)');
  });
});
