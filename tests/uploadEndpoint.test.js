// Boots the real express app on an ephemeral port and drives /api/upload and
// the attachment half of /api/chat over HTTP, the same way endpoints.test.js
// does. The FreeLLMAPI client is mocked, so nothing here touches the network.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

// Partial mock: server/index.js also pulls in imageClient.js, which re-exports
// ErrorCodes from this module — a wholesale mock would erase it.
vi.mock('../server/freellmapiClient.js', async (importOriginal) => ({
  ...(await importOriginal()),
  callAgentModel: vi.fn(),
  probeRouter: vi.fn(async () => ({ reachable: true, latencyMs: 1 })),
}));

import { callAgentModel } from '../server/freellmapiClient.js';
import { app, uploadStore } from '../server/index.js';
import { makePdfBuffer, makeDocxBuffer, TEXT_FIXTURES } from './fixtures/make.js';

let base;
let server;

beforeAll(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
  // The route reads these per request, so setting them here is enough to get
  // past the not_configured guard and reach the council.
  process.env.FREELLMAPI_BASE_URL = 'http://router.test';
  process.env.FREELLMAPI_API_KEY = 'test-key';
});

afterAll(async () => {
  delete process.env.FREELLMAPI_BASE_URL;
  delete process.env.FREELLMAPI_API_KEY;
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  uploadStore.clear();
  callAgentModel.mockReset();
  callAgentModel.mockImplementation(async ({ model }) => ({ ok: true, model, content: 'An answer.' }));
});

/** POSTs files as multipart/form-data under the `files` field. */
function upload(files, field = 'files') {
  const form = new FormData();
  for (const [name, buffer] of files) form.append(field, new Blob([buffer]), name);
  return fetch(`${base}/api/upload`, { method: 'POST', body: form });
}

const text = (s) => Buffer.from(s, 'utf8');

/** Runs a chat request and collects every SSE event it emits. */
async function chat(body) {
  const res = await fetch(`${base}/api/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) return { res, events: [], error: await res.json() };

  const raw = await res.text();
  const events = raw
    .split('\n\n')
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.startsWith('data:'))
    .map((chunk) => JSON.parse(chunk.slice(5).trim()));
  return { res, events };
}

describe('POST /api/upload — happy path', () => {
  it('accepts a text file and returns an id with metadata', async () => {
    const res = await upload([['notes.txt', text(TEXT_FIXTURES['notes.txt'])]]);
    expect(res.status).toBe(201);

    const { uploads } = await res.json();
    expect(uploads).toHaveLength(1);
    expect(uploads[0].id).toMatch(/^up_/);
    expect(uploads[0]).toMatchObject({ name: 'notes.txt', kind: 'text' });
    expect(uploads[0].chars).toBeGreaterThan(0);
    // The extracted text itself is never echoed back to the client.
    expect(uploads[0]).not.toHaveProperty('text');
  });

  it('accepts several files in one request, in order', async () => {
    const res = await upload([
      ['a.md', text('# One')],
      ['b.csv', text('x,y\n1,2')],
      ['c.tex', text(TEXT_FIXTURES['paper.tex'])],
    ]);
    const { uploads } = await res.json();
    expect(uploads.map((u) => u.name)).toEqual(['a.md', 'b.csv', 'c.tex']);
  });

  it('accepts a PDF and a .docx', async () => {
    const res = await upload([
      ['minutes.pdf', makePdfBuffer(['Board minutes.'])],
      ['report.docx', makeDocxBuffer(['A written report.'])],
    ]);
    expect(res.status).toBe(201);
    const { uploads } = await res.json();
    expect(uploads.map((u) => u.kind)).toEqual(['pdf', 'docx']);
  });

  it('strips a path out of the filename the browser sent', async () => {
    const { uploads } = await (await upload([['../../etc/notes.txt', text('hi there')]])).json();
    expect(uploads[0].name).toBe('notes.txt');
  });
});

describe('POST /api/upload — rejections', () => {
  it('rejects a request with no file parts', async () => {
    const res = await fetch(`${base}/api/upload`, { method: 'POST', body: new FormData() });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('no_files');
  });

  it('rejects an unsupported extension with 400 and names the allowed set', async () => {
    const res = await upload([['photo.png', text('not really a png')]]);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('unsupported_type');
    expect(body.message).toContain('.png');
  });

  it('rejects an empty file', async () => {
    const res = await upload([['blank.txt', Buffer.alloc(0)]]);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('empty_file');
  });

  it('reports an unreadable PDF as 422, not 500', async () => {
    const res = await upload([['broken.pdf', text('%PDF-1.4 nonsense')]]);
    expect(res.status).toBe(422);
    expect((await res.json()).error).toBe('extraction_failed');
  });

  it('rejects a wrongly named form field, saying which one to use', async () => {
    const res = await upload([['notes.txt', text('hello')]], 'attachment');
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe('unexpected_field');
    expect(body.message).toContain('files');
  });

  it('rejects more files than the per-request cap', async () => {
    const res = await upload(
      Array.from({ length: 9 }, (_, i) => [`f${i}.txt`, text(`file ${i}`)]),
    );
    expect(res.status).toBe(413);
    expect((await res.json()).error).toBe('too_many_files');
  });

  it('stores nothing when any file in the batch is rejected', async () => {
    await upload([
      ['good.txt', text('fine')],
      ['bad.png', text('nope')],
    ]);
    expect(uploadStore.size).toBe(0);
  });
});

describe('GET/DELETE /api/uploads/:id', () => {
  it('returns metadata for a live upload and 404 for anything else', async () => {
    const { uploads } = await (await upload([['a.txt', text('body text')]])).json();

    const found = await fetch(`${base}/api/uploads/${uploads[0].id}`);
    expect(found.status).toBe(200);
    expect((await found.json()).name).toBe('a.txt');

    const missing = await fetch(`${base}/api/uploads/up_nope`);
    expect(missing.status).toBe(404);
    expect((await missing.json()).error).toBe('unknown_upload');
  });

  it('forgets an upload on DELETE', async () => {
    const { uploads } = await (await upload([['a.txt', text('body text')]])).json();

    expect((await fetch(`${base}/api/uploads/${uploads[0].id}`, { method: 'DELETE' })).status).toBe(204);
    expect(uploadStore.size).toBe(0);
    expect((await fetch(`${base}/api/uploads/${uploads[0].id}`, { method: 'DELETE' })).status).toBe(404);
  });
});

describe('POST /api/chat — attachments', () => {
  async function uploadOne(name, buffer) {
    const { uploads } = await (await upload([[name, buffer]])).json();
    return uploads[0].id;
  }

  it('inlines the extracted text into the prompt sent to every agent', async () => {
    const id = await uploadOne('rows.csv', text('name,price\nAventus,240'));
    await chat({ message: 'What is the priciest item?', uploadIds: [id] });

    expect(callAgentModel).toHaveBeenCalled();
    const { messages } = callAgentModel.mock.calls[0][0];
    const context = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');

    expect(context).toContain('### Attached file 1 of 1: rows.csv');
    expect(context).toContain('Aventus,240');
    // The question itself is unchanged — attachments ride as system context.
    expect(messages.at(-1)).toEqual({ role: 'user', content: 'What is the priciest item?' });
  });

  it('sends no attachment context when nothing is attached', async () => {
    await chat({ message: 'Plain question.' });
    const { messages } = callAgentModel.mock.calls[0][0];
    expect(messages.map((m) => m.content).join('\n')).not.toContain('Attached file');
  });

  it('emits an attachments event describing what was included', async () => {
    const id = await uploadOne('notes.txt', text('a'.repeat(120)));
    const { events } = await chat({ message: 'Summarise.', uploadIds: [id] });

    const attachments = events.find((e) => e.type === 'attachments');
    expect(attachments).toBeDefined();
    expect(attachments.files).toEqual([
      { name: 'notes.txt', kind: 'text', chars: 120, includedChars: 120, truncated: false },
    ]);
    expect(attachments.truncated).toBe(false);
    expect(attachments.budgetChars).toBeGreaterThan(0);
  });

  it('truncates an oversized file, marks it in the prompt and reports it', async () => {
    const id = await uploadOne('huge.txt', text('w'.repeat(60_000)));
    const { events } = await chat({ message: 'Summarise.', uploadIds: [id] });

    const attachments = events.find((e) => e.type === 'attachments');
    expect(attachments.truncated).toBe(true);
    expect(attachments.files[0].includedChars).toBeLessThan(60_000);

    const { messages } = callAgentModel.mock.calls[0][0];
    const context = messages.map((m) => m.content).join('\n');
    expect(context).toContain('[truncated: showing the first');
    expect(context.length).toBeLessThan(40_000);
  });

  it('rejects an unknown or expired upload id before opening the stream', async () => {
    const { res, error } = await chat({ message: 'Question.', uploadIds: ['up_gone'] });
    expect(res.status).toBe(400);
    expect(error.error).toBe('unknown_upload');
    expect(error.message).toMatch(/expire/);
    expect(callAgentModel).not.toHaveBeenCalled();
  });

  it('rejects uploadIds that are not an array', async () => {
    const { res, error } = await chat({ message: 'Question.', uploadIds: 'up_1' });
    expect(res.status).toBe(400);
    expect(error.error).toBe('invalid_upload_ids');
  });

  it('rejects more attachments than the cap', async () => {
    const { res, error } = await chat({
      message: 'Question.',
      uploadIds: ['a', 'b', 'c', 'd', 'e', 'f'],
    });
    expect(res.status).toBe(413);
    expect(error.error).toBe('too_many_uploads');
  });

  it('rejects the same file attached twice', async () => {
    const { res, error } = await chat({ message: 'Question.', uploadIds: ['up_1', 'up_1'] });
    expect(res.status).toBe(400);
    expect(error.error).toBe('duplicate_upload_ids');
  });
});

describe('GET /api/config — upload limits', () => {
  it('tells the UI the caps and the accepted extensions', async () => {
    const cfg = await (await fetch(`${base}/api/config`)).json();
    expect(cfg.maxUploadBytes).toBe(10 * 1024 * 1024);
    expect(cfg.maxUploadFiles).toBe(5);
    expect(cfg.uploadTtlMs).toBeGreaterThan(0);
    expect(cfg.allowedExtensions).toContain('pdf');
    expect(cfg.allowedExtensions).toContain('tex');
  });
});
