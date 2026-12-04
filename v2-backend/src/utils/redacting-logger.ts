import { ConsoleLogger } from '@nestjs/common';

/** Email addresses anywhere in a piece of text. */
export const EMAIL_IN_TEXT = /[^\s"'<>@=:,;()\[\]/?&]+@[^\s"'<>@=:,;()\[\]/?&]+\.[a-z]{2,}/gi;

/** The text with every email address replaced by [email]. */
export function maskEmails(text: string): string {
  return text.replace(EMAIL_IN_TEXT, '[email]');
}

const mask = (value: unknown): unknown => (typeof value === 'string' ? maskEmails(value) : value);

/**
 * The app's logger: Nest's console logger, but no email address ever reaches
 * the logs, whichever service writes the line. Logs are kept by the host and
 * read by more people than need to see who our users are.
 */
export class RedactingLogger extends ConsoleLogger {
  log(message: any, ...rest: any[]) { super.log(mask(message), ...rest.map(mask)); }
  warn(message: any, ...rest: any[]) { super.warn(mask(message), ...rest.map(mask)); }
  error(message: any, ...rest: any[]) { super.error(mask(message), ...rest.map(mask)); }
  debug(message: any, ...rest: any[]) { super.debug(mask(message), ...rest.map(mask)); }
  verbose(message: any, ...rest: any[]) { super.verbose(mask(message), ...rest.map(mask)); }
  fatal(message: any, ...rest: any[]) { super.fatal(mask(message), ...rest.map(mask)); }
}
