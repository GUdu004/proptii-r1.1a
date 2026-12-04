import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConsoleLogger } from '@nestjs/common';
import { RedactingLogger, maskEmails } from './redacting-logger';

describe('RedactingLogger', () => {
  afterEach(() => vi.restoreAllMocks());

  it('masks every email address in a line, keeping the rest', () => {
    expect(maskEmails('Referencing share notification sent to Sam.Host+x@Example.co.uk (hasAccount=true) [id-1]'))
      .toBe('Referencing share notification sent to [email] (hasAccount=true) [id-1]');
    expect(maskEmails('a@b.com and c@d.org')).toBe('[email] and [email]');
    expect(maskEmails('uid=abc123 role=landlord')).toBe('uid=abc123 role=landlord');
    expect(maskEmails('GET /api/referencing/responses/jordan@example.com?x=1')).toBe('GET /api/referencing/responses/[email]?x=1');
  });

  it('never passes an email to the console, at any level', () => {
    const calls: unknown[][] = [];
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose', 'fatal'] as const) {
      vi.spyOn(ConsoleLogger.prototype, level).mockImplementation((...args: unknown[]) => { calls.push(args); });
    }
    const logger = new RedactingLogger();
    logger.log('Lead activated: L1 | email=jordan@example.com', 'LeadsService');
    logger.warn('lookup failed for jordan@example.com');
    logger.error('Failed to send email to jordan@example.com', 'stack at x (jordan@example.com)', 'EmailController');

    expect(calls).toHaveLength(3);
    expect(JSON.stringify(calls)).not.toContain('jordan@example.com');
    expect(calls[0]).toEqual(['Lead activated: L1 | email=[email]', 'LeadsService']);
  });
});
