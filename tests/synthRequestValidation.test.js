import { describe, it, expect } from 'vitest';
import { validateChatRequest, CHAT_MODES } from '../server/index.js';

describe('validateChatRequest — the absent-key convention still holds', () => {
  it('a plain { message } request still returns EXACTLY { message }', () => {
    // The whole point of the convention: adding synthesis must not add a key.
    expect(validateChatRequest({ message: 'hi' })).toEqual({ message: 'hi' });
  });

  it('echoes synthesize only when the caller supplied it', () => {
    expect(validateChatRequest({ message: 'hi', synthesize: true })).toEqual({ message: 'hi', synthesize: true });
    // An explicit false is a real choice (it overrides the server default),
    // so it is echoed rather than dropped.
    expect(validateChatRequest({ message: 'hi', synthesize: false })).toEqual({ message: 'hi', synthesize: false });
  });

  it('rejects a non-boolean synthesize', () => {
    const r = validateChatRequest({ message: 'hi', synthesize: 'yes' });
    expect(r.error.status).toBe(400);
    expect(r.error.body.error).toBe('invalid_synthesize');
  });

  it('composes with every other mode — synthesis is a flag, not a mode', () => {
    expect(validateChatRequest({ message: 'hi', mode: 'code', synthesize: true })).toEqual({
      message: 'hi',
      mode: 'code',
      language: null,
      synthesize: true,
    });
    expect(validateChatRequest({ message: 'hi', mode: 'notes', synthesize: true }).synthesize).toBe(true);
    expect(validateChatRequest({ message: 'hi', screen: true, synthesize: true })).toEqual({
      message: 'hi',
      screen: true,
      synthesize: true,
    });
  });
});

describe('validateChatRequest — fast mode', () => {
  it('is an advertised mode', () => {
    expect(CHAT_MODES).toContain('fast');
  });

  it('carries no options of its own', () => {
    expect(validateChatRequest({ message: 'hi', mode: 'fast' })).toEqual({ message: 'hi', mode: 'fast' });
  });

  it('composes with attachments, web and workspace — context still applies', () => {
    const r = validateChatRequest({
      message: 'summarise it',
      mode: 'fast',
      uploadIds: ['u1'],
      web: true,
      workspaceId: 'ws1',
    });
    expect(r.error).toBeUndefined();
    expect(r).toMatchObject({ mode: 'fast', uploadIds: ['u1'], web: true, workspaceId: 'ws1' });
  });

  it('composes with images', () => {
    const img = 'data:image/png;base64,AAAA';
    const r = validateChatRequest({ message: 'what is this', mode: 'fast', images: [img] });
    expect(r.error).toBeUndefined();
    expect(r.images).toEqual([img]);
  });
});

describe('validateChatRequest — incoherent combinations are a 400, not a silent drop', () => {
  it('rejects fast + synthesize', () => {
    const r = validateChatRequest({ message: 'hi', mode: 'fast', synthesize: true });
    expect(r.error.status).toBe(400);
    expect(r.error.body.error).toBe('synthesis_requires_council');
    expect(r.error.body.message).toMatch(/single model/i);
  });

  it('rejects fast + screen', () => {
    const r = validateChatRequest({ message: 'hi', mode: 'fast', screen: true });
    expect(r.error.status).toBe(400);
    expect(r.error.body.error).toBe('screen_requires_council');
  });

  it('allows fast + an explicit screen:false / synthesize:false — nothing incoherent there', () => {
    expect(validateChatRequest({ message: 'hi', mode: 'fast', screen: false }).error).toBeUndefined();
    expect(validateChatRequest({ message: 'hi', mode: 'fast', synthesize: false }).error).toBeUndefined();
  });

  it('still rejects language/notesFormat outside their own modes', () => {
    expect(validateChatRequest({ message: 'hi', mode: 'fast', language: 'python' }).error.body.error).toBe(
      'language_requires_code_mode',
    );
    expect(validateChatRequest({ message: 'hi', mode: 'fast', notesFormat: 'markdown' }).error.body.error).toBe(
      'notes_format_requires_notes_mode',
    );
  });

  it('lists fast among the supported modes when rejecting an unknown one', () => {
    const r = validateChatRequest({ message: 'hi', mode: 'turbo' });
    expect(r.error.body.supportedModes).toContain('fast');
  });
});
