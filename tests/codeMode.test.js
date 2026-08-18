import { describe, it, expect } from 'vitest';
import {
  CODE_LANGUAGES,
  CODE_LANGUAGE_IDS,
  normalizeLanguage,
  extensionFor,
  codeLanguageCatalog,
  buildCodeSystemPrompt,
  buildCodeContext,
} from '../server/codeMode.js';
import { validateChatRequest, CHAT_MODES } from '../server/index.js';

describe('language allowlist', () => {
  it('covers the languages code mode advertises', () => {
    for (const id of ['python', 'cpp', 'typescript', 'javascript', 'go', 'rust', 'java']) {
      expect(CODE_LANGUAGE_IDS).toContain(id);
    }
  });

  it('every entry has a label, extension and prism grammar id', () => {
    for (const [id, spec] of Object.entries(CODE_LANGUAGES)) {
      expect(typeof spec.label, id).toBe('string');
      expect(spec.ext, id).toMatch(/^[a-z0-9]+$/);
      expect(typeof spec.prism, id).toBe('string');
    }
  });

  it('resolves aliases and is case/whitespace insensitive', () => {
    expect(normalizeLanguage('py')).toBe('python');
    expect(normalizeLanguage('C++')).toBe('cpp');
    expect(normalizeLanguage('  TS  ')).toBe('typescript');
    expect(normalizeLanguage('golang')).toBe('go');
  });

  it('returns null for anything off the allowlist', () => {
    for (const bad of ['brainfuck', '', '   ', 'python; rm -rf /', null, 42, {}, ['python']]) {
      expect(normalizeLanguage(bad)).toBeNull();
    }
  });

  it('no alias collides with a different canonical id', () => {
    const seen = new Map();
    for (const [id, spec] of Object.entries(CODE_LANGUAGES)) {
      for (const alias of spec.aliases) {
        expect(seen.has(alias), `${alias} claimed twice`).toBe(false);
        seen.set(alias, id);
      }
    }
  });

  it('extensionFor falls back to txt', () => {
    expect(extensionFor('python')).toBe('py');
    expect(extensionFor('nope')).toBe('txt');
  });

  it('the catalog the UI gets is sorted and complete', () => {
    const catalog = codeLanguageCatalog();
    expect(catalog).toHaveLength(CODE_LANGUAGE_IDS.length);
    expect(catalog.map((c) => c.id)).toEqual([...catalog.map((c) => c.id)].sort());
  });
});

describe('code system prompt', () => {
  it('demands complete runnable files and forbids placeholders', () => {
    const prompt = buildCodeSystemPrompt(null);
    expect(prompt).toMatch(/COMPLETE, RUNNABLE files/);
    expect(prompt).toMatch(/TODO/);
    expect(prompt).toMatch(/path=/);
  });

  it('names the requested language and its fence tag', () => {
    const prompt = buildCodeSystemPrompt('cpp');
    expect(prompt).toContain('C++');
    expect(prompt).toContain('`cpp`');
  });

  it('accepts an alias and normalises it', () => {
    expect(buildCodeSystemPrompt('py')).toContain('Python');
    expect(buildCodeContext('py')).toContain('python');
  });

  it('tells the model to choose when no language is requested', () => {
    expect(buildCodeContext(null)).toMatch(/Choose the most appropriate/);
  });
});

describe('validateChatRequest — mode and language', () => {
  it('defaults to chat mode with no language', () => {
    // Absent-key optional: a plain chat request keeps the original shape.
    expect(validateChatRequest({ message: 'hi' })).toEqual({ message: 'hi' });
  });

  it('accepts mode: code with no language', () => {
    expect(validateChatRequest({ message: 'write a parser', mode: 'code' })).toEqual({
      message: 'write a parser',
      mode: 'code',
      language: null,
    });
  });

  it('accepts and canonicalises a language alias', () => {
    expect(validateChatRequest({ message: 'go', mode: 'code', language: 'PY' })).toMatchObject({
      mode: 'code',
      language: 'python',
    });
  });

  it('rejects an unknown mode with a 400 that names the valid modes', () => {
    const out = validateChatRequest({ message: 'hi', mode: 'exec' });
    expect(out.error.status).toBe(400);
    expect(out.error.body.error).toBe('invalid_mode');
    expect(out.error.body.supportedModes).toEqual(CHAT_MODES);
  });

  it('rejects an unknown language rather than silently ignoring it', () => {
    const out = validateChatRequest({ message: 'hi', mode: 'code', language: 'cobol' });
    expect(out.error.status).toBe(400);
    expect(out.error.body.error).toBe('unsupported_language');
    expect(out.error.body.supportedLanguages).toContain('python');
  });

  it('rejects a non-string language', () => {
    expect(validateChatRequest({ message: 'hi', mode: 'code', language: 7 }).error.body.error).toBe(
      'unsupported_language',
    );
  });

  it('rejects a language without code mode', () => {
    const out = validateChatRequest({ message: 'hi', language: 'python' });
    expect(out.error.status).toBe(400);
    expect(out.error.body.error).toBe('language_requires_code_mode');
  });

  it('treats null/empty language as absent', () => {
    expect(validateChatRequest({ message: 'hi', mode: 'code', language: null }).language).toBeNull();
    expect(validateChatRequest({ message: 'hi', mode: 'code', language: '' }).language).toBeNull();
  });

  it('an explicit mode: "chat" still validates to the original shape', () => {
    expect(validateChatRequest({ message: 'hi', mode: 'chat' })).toEqual({ message: 'hi' });
  });

  it('still rejects the pre-existing message failures first', () => {
    expect(validateChatRequest({ mode: 'code' }).error.body.error).toBe('invalid_message');
    expect(validateChatRequest({ message: '   ', mode: 'code' }).error.body.error).toBe('empty_message');
  });
});
