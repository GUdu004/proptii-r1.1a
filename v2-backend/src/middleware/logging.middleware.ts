import { maskEmails } from '../utils/redacting-logger';
import { Injectable, NestMiddleware, Logger } from '@nestjs/common';
import { Request, Response, NextFunction } from 'express';

/** Paths to skip logging (noisy keep-alive pings) */
const SKIP_PATHS = new Set(['/health', '/ping', '/api/health', '/api/ping']);

const SECRET_KEY = /token|ticket|password|secret|api[-_]?key|authorization/i;
/** Path segments that are themselves secrets, e.g. /api/viewing-invites/<token>/respond */
const SECRET_PATH = /(\/viewing-invites\/)[^/?#]+/gi;

/**
 * The URL with secrets masked: login tokens and tickets in the query string,
 * and private-link tokens in the path. Anyone who can read the logs must not
 * be able to act as a user or open a tenant's link.
 */
export function redactUrl(url: string): string {
  const q = url.indexOf('?');
  const pathPart = q === -1 ? url : url.slice(0, q);
  const query = q === -1 ? '' : url.slice(q + 1);
  const path = pathPart.replace(SECRET_PATH, '$1[redacted]');
  if (!query) return path;
  const masked = query
    .split('&')
    .map((pair) => {
      const [key] = pair.split('=', 1);
      return SECRET_KEY.test(decodeURIComponent(key || '')) ? `${key}=[redacted]` : pair;
    })
    .join('&');
  return `${path}?${masked}`;
}

/**
 * Fields that hold personal data: names, contact details, date of birth,
 * addresses, nationality and money. Logs must not carry them.
 */
const PERSONAL_KEY = /e-?mail|phone|mobile|name|birth|^dob$|address|postcode|nationality|income|salary|passport|licen[cs]e/i;

function redactBody(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return maskEmails(value);
  if (value === null || typeof value !== 'object') return value;
  if (depth > 5) return '[…]';
  if (Array.isArray(value)) return value.map((v) => redactBody(v, depth + 1));
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) =>
      [k, SECRET_KEY.test(k) || PERSONAL_KEY.test(k) ? '[redacted]' : redactBody(v, depth + 1)]),
  );
}

/** Truncate large bodies so logs stay readable; secrets and personal data are masked first. */
export function summarise(body: unknown, maxLen = 300): string {
  if (!body || (typeof body === 'object' && Object.keys(body as object).length === 0)) {
    return '(empty)';
  }
  try {
    const raw = JSON.stringify(redactBody(body));
    return raw.length > maxLen ? raw.slice(0, maxLen) + '…' : raw;
  } catch {
    return String(body).slice(0, maxLen);
  }
}

@Injectable()
export class LoggingMiddleware implements NestMiddleware {
  private readonly logger = new Logger('HTTP');

  use(req: Request, res: Response, next: NextFunction): void {
    if (SKIP_PATHS.has(req.path)) {
      next();
      return;
    }

    // Prevent browsers and CDNs from caching API responses — stale cached data
    // (especially 304 Not Modified) causes GET /tenants and /properties to return
    // empty results even after a successful write.
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Surrogate-Control', 'no-store');

    const correlationId = (req as any).correlationId || (req.headers['x-correlation-id'] as string) || 'none';
    const { method, ip } = req;
    const originalUrl = redactUrl(req.originalUrl);
    const userAgent = req.headers['user-agent'] ?? '—';
    const start = Date.now();

    // ── REQUEST ──────────────────────────────────────────────────────────────
    this.logger.log(
      `[${correlationId}] → ${method} ${originalUrl} | ip=${ip} | ua=${userAgent.slice(0, 60)}` +
      (req.body && Object.keys(req.body).length
        ? ` | body=${summarise(req.body)}`
        : ''),
    );

    // ── RESPONSE ─────────────────────────────────────────────────────────────
    res.on('finish', () => {
      const ms = Date.now() - start;
      const { statusCode } = res;
      const userId = (req as any).user?.uid ?? 'anon';

      const status =
        statusCode >= 500 ? `[ERR ${statusCode}]` :
        statusCode >= 400 ? `[WARN ${statusCode}]` :
        statusCode >= 300 ? `[REDIR ${statusCode}]` :
        `[OK ${statusCode}]`;

      const logFn =
        statusCode >= 500 ? this.logger.error.bind(this.logger) :
        statusCode >= 400 ? this.logger.warn.bind(this.logger) :
        this.logger.log.bind(this.logger);

      logFn(
        `[${correlationId}] ← ${status} ${method} ${originalUrl} | ${ms}ms | uid=${userId}`,
      );
    });

    next();
  }
}
