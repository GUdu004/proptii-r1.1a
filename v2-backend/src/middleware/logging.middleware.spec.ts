import { describe, expect, it } from 'vitest';
import { redactUrl, summarise } from './logging.middleware';

describe('request log redaction', () => {
  it('masks private viewing links in the path', () => {
    expect(redactUrl('/api/viewing-invites/53b20ee151bba2334ec8427063950ccf1a0d7f70feba9ce4/respond'))
      .toBe('/api/viewing-invites/[redacted]/respond');
    expect(redactUrl('/api/viewing-invites/abc123')).toBe('/api/viewing-invites/[redacted]');
  });

  it('masks login tokens and tickets in the query string, keeping other parameters', () => {
    expect(redactUrl('/api/viewing-requests/events?token=eyJhbGciOi.payload.sig'))
      .toBe('/api/viewing-requests/events?token=[redacted]');
    expect(redactUrl('/api/communication/events?ticket=xyz&since=5'))
      .toBe('/api/communication/events?ticket=[redacted]&since=5');
    expect(redactUrl('/api/referencing/invite/validate?token=t1&lang=en'))
      .toBe('/api/referencing/invite/validate?token=[redacted]&lang=en');
  });

  it('leaves ordinary URLs alone', () => {
    expect(redactUrl('/api/viewing-requests')).toBe('/api/viewing-requests');
    expect(redactUrl('/api/users/me/saved-properties?limit=6')).toBe('/api/users/me/saved-properties?limit=6');
  });

  it('masks secret fields in logged bodies, at any depth', () => {
    const out = summarise({ token: 'abc', formData: { password: 'pw', name: 'x' }, action: 'attending' });
    expect(out).not.toContain('abc');
    expect(out).not.toContain('"pw"');
    expect(out).toContain('"action":"attending"');
  });

  it('masks the personal details of a tenant in a referencing submit', () => {
    const out = summarise({
      token: 'abc',
      formData: {
        identity: { firstName: 'Jordan', lastName: 'Testperson', email: 'jordan@example.com', phoneNumber: '07123 456789', dateOfBirth: '1994-03-14', nationality: 'British' },
        residential: { currentAddress: '10 Sample Road', residentialStatus: 'Renting' },
        financial: { monthlyIncome: '2493.76' },
      },
    }, 2000);
    for (const value of ['Jordan', 'Testperson', 'jordan@example.com', '07123', '1994-03-14', 'British', 'Sample Road', '2493']) {
      expect(out).not.toContain(value);
    }
    expect(out).toContain('"residentialStatus":"Renting"');
  });

  it('masks email addresses wherever they appear in text', () => {
    const out = summarise({ note: 'please reply to sam@example.co.uk today' });
    expect(out).not.toContain('sam@example.co.uk');
    expect(out).toContain('please reply to [email] today');
  });
});
