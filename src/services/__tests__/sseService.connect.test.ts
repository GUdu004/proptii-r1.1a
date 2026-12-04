import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../msalAccessToken', () => ({
  getAccessTokenForApiRequest: vi.fn(async () => {
    await new Promise((r) => setTimeout(r, 5));
    return 'test-token';
  }),
}));

const opened: string[] = [];

class FakeEventSource {
  url: string;
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e: MessageEvent) => void) | null = null;
  constructor(url: string) {
    this.url = url;
    opened.push(url);
  }
  addEventListener() {}
  removeEventListener() {}
  close() {}
}

describe('sseService connections', () => {
  beforeEach(() => {
    opened.length = 0;
    vi.resetModules();
    vi.stubGlobal('EventSource', FakeEventSource);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('opens one connection per channel when several listeners subscribe at once', async () => {
    const { default: sseService } = await import('../sseService');

    // Like a page mounting: several components subscribe in the same tick.
    sseService.on('viewing_updated', () => {});
    sseService.on('viewing_created', () => {});
    sseService.on(['viewing_deleted', 'viewing_status_changed'], () => {});
    sseService.on('contract_updated', () => {});
    sseService.on('contract_signed', () => {});

    await new Promise((r) => setTimeout(r, 30));

    expect(opened.filter((u) => u.includes('/viewing-requests/events'))).toHaveLength(1);
    expect(opened.filter((u) => u.includes('/contracts/events'))).toHaveLength(1);
  });

  it('tries again later if there was no login token the first time', async () => {
    const tokens = await import('../msalAccessToken');
    vi.mocked(tokens.getAccessTokenForApiRequest).mockResolvedValueOnce(null as any);
    const { default: sseService } = await import('../sseService');

    expect(await sseService.ensureConnected('viewing-requests')).toBeNull();
    expect(await sseService.ensureConnected('viewing-requests')).not.toBeNull();
    expect(opened).toHaveLength(1);
  });
});
