// Boots the real express app and exercises the workspace/skill HTTP surface,
// in the same no-supertest style as tests/endpoints.test.js.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { app, validateChatRequest, resetRateLimiters } from '../server/index.js';
import { registry } from '../server/workspace/registry.js';

let base;
let server;

beforeAll(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  registry.clear();
  await new Promise((resolve) => server.close(resolve));
});

const postJson = (path, body) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });

describe('validateChatRequest — workspace fields', () => {
  it('leaves a plain message request at exactly { message }', () => {
    // The absent-key convention: no new keys appear unless the caller sent them.
    expect(validateChatRequest({ message: ' hi ' })).toEqual({ message: 'hi' });
  });

  it('accepts and trims a workspaceId', () => {
    expect(validateChatRequest({ message: 'q', workspaceId: ' abc ' })).toEqual({ message: 'q', workspaceId: 'abc' });
  });

  it('accepts skillIds and de-duplicates them', () => {
    expect(validateChatRequest({ message: 'q', skillIds: ['a', 'b', 'a'] })).toEqual({
      message: 'q',
      skillIds: ['a', 'b'],
    });
  });

  it.each([
    [{ message: 'q', workspaceId: 42 }, 'invalid_workspace_id'],
    [{ message: 'q', workspaceId: '' }, 'invalid_workspace_id'],
    [{ message: 'q', workspaceId: 'x'.repeat(200) }, 'invalid_workspace_id'],
    [{ message: 'q', skillIds: 'a' }, 'invalid_skill_ids'],
    [{ message: 'q', skillIds: [1, 2] }, 'invalid_skill_ids'],
    [{ message: 'q', skillIds: [''] }, 'invalid_skill_ids'],
    [{ message: 'q', skillIds: ['a', 'b', 'c', 'd', 'e', 'f'] }, 'too_many_skills'],
  ])('rejects %o', (body, error) => {
    expect(validateChatRequest(body).error.body.error).toBe(error);
  });
});

describe('POST /api/workspace — validation surface', () => {
  beforeAll(() => resetRateLimiters());

  it('rejects a non-object JSON body', async () => {
    const res = await postJson('/api/workspace', []);
    expect(res.status).toBe(400);
  });

  it('rejects a body with no gitUrl', async () => {
    const res = await postJson('/api/workspace', { notAUrl: 1 });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_request');
  });

  it.each([
    ['git://github.com/o/r.git', 'denied_transport'],
    ['ssh://git@github.com/o/r.git', 'denied_transport'],
    ['file:///etc/passwd', 'denied_transport'],
    ['http://github.com/o/r', 'denied_transport'],
    ['--upload-pack=id', 'option_like'],
    ['https://127.0.0.1/r.git', 'blocked_host'],
    ['https://169.254.169.254/meta', 'blocked_host'],
    ['https://user:pw@github.com/o/r', 'credentials_in_url'],
  ])('refuses %s at the HTTP layer with %s', async (gitUrl, error) => {
    const res = await postJson('/api/workspace', { gitUrl });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe(error);
  });

  it('rejects a non-archive upload body', async () => {
    const res = await fetch(`${base}/api/workspace`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('this is definitely not a zip'),
    });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('unsupported_archive');
  });
});

describe('GET /api/workspaces & /api/skills', () => {
  it('lists empty collections without error', async () => {
    const ws = await (await fetch(`${base}/api/workspaces`)).json();
    expect(Array.isArray(ws.workspaces)).toBe(true);
    expect(ws.ephemeral).toBe(true);
    expect(ws.registry).toHaveProperty('maxTotalBytes');
  });

  it('states in the payload that a skill is a prompt pack and trains nothing', async () => {
    const body = await (await fetch(`${base}/api/skills`)).json();
    expect(body.kind).toBe('prompt-pack');
    expect(body.trainsModels).toBe(false);
  });

  it('404s an unknown workspace', async () => {
    const res = await fetch(`${base}/api/workspace/does-not-exist`);
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe('workspace_not_found');
  });
});

describe('POST /api/skill — validation before any council spend', () => {
  beforeAll(() => resetRateLimiters());

  it('requires a name', async () => {
    const res = await postJson('/api/skill', { description: 'd', text: 'src' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_name');
  });

  it('requires a description', async () => {
    const res = await postJson('/api/skill', { name: 'n', text: 'src' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_description');
  });

  it('requires a source', async () => {
    const res = await postJson('/api/skill', { name: 'n', description: 'd' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('no_source');
  });

  it('404s an unknown workspaceId', async () => {
    const res = await postJson('/api/skill', { name: 'n', description: 'd', workspaceId: 'nope' });
    expect(res.status).toBe(404);
  });

  it('reports the router as unconfigured only after the body validates', async () => {
    // Ordering matters: a malformed request must not be answered with
    // "not configured", which would hide the real problem from the user.
    const res = await postJson('/api/skill', { name: 'n', description: 'd', text: 'some source material' });
    expect(res.status).toBe(503);
    expect((await res.json()).error).toBe('not_configured');
  });
});

describe('GET /api/config', () => {
  it('advertises the workspace capability and its caps', async () => {
    const body = await (await fetch(`${base}/api/config`)).json();
    expect(body.workspacesEnabled).toBe(true);
    expect(body.workspacesEphemeral).toBe(true);
    expect(body.maxUploadBytes).toBeGreaterThan(0);
    expect(body.maxSkillsPerChat).toBeGreaterThan(0);
  });
});

describe('POST /api/chat — workspace field rejections', () => {
  beforeAll(() => resetRateLimiters());

  it('rejects a bad workspaceId before spending the rate limit', async () => {
    const res = await postJson('/api/chat', { message: 'hi', workspaceId: 123 });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_workspace_id');
  });

  it('rejects too many skillIds', async () => {
    const res = await postJson('/api/chat', { message: 'hi', skillIds: ['a', 'b', 'c', 'd', 'e'] });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('too_many_skills');
  });
});
