import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ReferencingService } from './referencing.service';

vi.mock('firebase-admin', () => ({
  apps: [{ name: 'test' }],
  firestore: Object.assign(() => ({ collection: () => ({}) }), {
    FieldValue: { serverTimestamp: () => 'SERVER_TIME' },
  }),
  storage: () => ({ bucket: () => ({}) }),
}));
vi.mock('../utils/resend', () => ({ sendEmail: vi.fn() }));

// A minimal JPEG: the start-of-image marker is enough for the content check.
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64, 1)]);
const upload = { buffer: jpeg, originalname: 'id.jpg', mimetype: 'image/jpeg' } as any;

describe('referencing AI auto-fill', () => {
  let service: ReferencingService;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    process.env.GEMINI_API_KEY = 'test-key';
    delete process.env.GOOGLE_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    service = new ReferencingService({} as any);
    vi.spyOn(service as any, 'extractWithGeminiInteractions').mockResolvedValue({ data: null, busy: false });
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    vi.unstubAllGlobals();
  });

  it('stops at the first "credit used up" reply and says auto-fill is unavailable', async () => {
    const fetchMock = vi.fn(async () => ({ ok: false, status: 402, text: async () => 'credits depleted' }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await service.extractDocumentData(upload);

    expect(result).toMatchObject({ success: false, error: 'Auto-fill is unavailable right now' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('uses OpenRouter first when its key is set', async () => {
    process.env.OPENROUTER_API_KEY = 'or-key';
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: '{"firstName":"Jordan","lastName":"Testperson"}' } }] }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await service.extractDocumentData(upload);

    expect(result).toMatchObject({ success: true, data: { firstName: 'Jordan' } });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0] as any)[0]).toBe('https://openrouter.ai/api/v1/chat/completions');
    expect((service as any).extractWithGeminiInteractions).not.toHaveBeenCalled();
  });

  it('sends a PDF to OpenRouter as a file, not an image', async () => {
    process.env.OPENROUTER_API_KEY = 'or-key';
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{}' } }] }) }));
    vi.stubGlobal('fetch', fetchMock);
    const pdf = { buffer: Buffer.concat([Buffer.from('%PDF-1.4 '), Buffer.alloc(64, 32)]), originalname: 'payslip.pdf', mimetype: 'application/pdf' } as any;

    await service.extractDocumentData(pdf);

    const body = JSON.parse((fetchMock.mock.calls[0] as any)[1].body);
    expect(body.messages[0].content[1]).toMatchObject({ type: 'file', file: { filename: 'document.pdf' } });
  });

  it('falls back to Gemini when OpenRouter fails', async () => {
    process.env.OPENROUTER_API_KEY = 'or-key';
    const fetchMock = vi.fn(async (url: string) => (url.includes('openrouter')
      ? { ok: false, status: 500, text: async () => 'down' }
      : { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: '{"firstName":"Jordan"}' }] } }] }) }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await service.extractDocumentData(upload);

    expect(result).toMatchObject({ success: true, data: { firstName: 'Jordan' } });
  });

  it('says auto-fill is unavailable when OpenRouter is out of credit and there is no Gemini key', async () => {
    process.env.OPENROUTER_API_KEY = 'or-key';
    delete process.env.GEMINI_API_KEY;
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 402, text: async () => 'no credit' })));

    const result = await service.extractDocumentData(upload);

    expect(result).toMatchObject({ success: false, error: 'Auto-fill is unavailable right now' });
  });

  it('still tries the next model after an ordinary failure', async () => {
    const fetchMock = vi.fn(async () => ({ ok: false, status: 500, text: async () => 'oops' }));
    vi.stubGlobal('fetch', fetchMock);

    const result = await service.extractDocumentData(upload);

    expect(result).toMatchObject({ success: false, error: 'AI could not read this document' });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
