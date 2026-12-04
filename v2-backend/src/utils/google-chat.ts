import { Logger } from '@nestjs/common';

const logger = new Logger('GoogleChat');

export interface ChatPostResult {
  ok: boolean;
  /** Set when ok is false. */
  reason?: 'not_configured' | 'invalid_url' | 'http_error' | 'network_error';
  status?: number;
}

/**
 * Posts a plain-text message to a Google Chat space through an incoming
 * webhook. The ops space is set with GOOGLE_CHAT_OPS_WEBHOOK_URL. A thread
 * key groups related messages (for example, one thread per day).
 */
export async function postToGoogleChat(
  text: string,
  opts: { webhookUrl?: string; threadKey?: string } = {},
): Promise<ChatPostResult> {
  const webhookUrl = (opts.webhookUrl ?? process.env.GOOGLE_CHAT_OPS_WEBHOOK_URL ?? '').trim();
  if (!webhookUrl) return { ok: false, reason: 'not_configured' };
  if (!webhookUrl.startsWith('https://chat.googleapis.com/')) {
    logger.warn('Google Chat webhook URL is not a chat.googleapis.com address; not sending');
    return { ok: false, reason: 'invalid_url' };
  }

  let url = webhookUrl;
  if (opts.threadKey) {
    const sep = url.includes('?') ? '&' : '?';
    url += `${sep}threadKey=${encodeURIComponent(opts.threadKey)}&messageReplyOption=REPLY_MESSAGE_FALLBACK_TO_NEW_THREAD`;
  }

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json; charset=UTF-8' },
      body: JSON.stringify({ text }),
    });
    if (!res.ok) {
      logger.error(`Google Chat post failed with HTTP ${res.status}`);
      return { ok: false, reason: 'http_error', status: res.status };
    }
    return { ok: true };
  } catch (err: any) {
    logger.error(`Google Chat post failed: ${err?.message || err}`);
    return { ok: false, reason: 'network_error' };
  }
}
