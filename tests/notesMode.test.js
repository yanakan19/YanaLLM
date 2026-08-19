import { describe, it, expect } from 'vitest';
import {
  NOTES_FORMATS,
  NOTES_FORMAT_IDS,
  NOTES_SECTIONS,
  DEFAULT_NOTES_FORMAT,
  normalizeNotesFormat,
  notesExtensionFor,
  notesFormatCatalog,
  buildNotesSystemPrompt,
  buildNotesContext,
} from '../server/notesMode.js';
import { validateChatRequest, CHAT_MODES, MAX_NOTES_SUBJECT_CHARS } from '../server/index.js';

describe('notes format allowlist', () => {
  it('offers markdown and latex', () => {
    expect(NOTES_FORMAT_IDS).toEqual(['latex', 'markdown']);
    expect(DEFAULT_NOTES_FORMAT).toBe('markdown');
  });

  it('every entry has a label, extension and mime type', () => {
    for (const [id, spec] of Object.entries(NOTES_FORMATS)) {
      expect(typeof spec.label, id).toBe('string');
      expect(spec.ext, id).toMatch(/^[a-z0-9]+$/);
      expect(spec.mime, id).toMatch(/\//);
      expect(typeof spec.directive, id).toBe('string');
    }
  });

  it('resolves aliases, case- and whitespace-insensitively', () => {
    expect(normalizeNotesFormat('md')).toBe('markdown');
    expect(normalizeNotesFormat(' TeX ')).toBe('latex');
    expect(normalizeNotesFormat('uninotes')).toBe('latex');
  });

  it('returns null for anything off the allowlist', () => {
    for (const bad of ['pdf', 'docx', '', '   ', null, 7, {}, ['md']]) {
      expect(normalizeNotesFormat(bad)).toBeNull();
    }
  });

  it('extension falls back to txt, catalog is sorted and complete', () => {
    expect(notesExtensionFor('markdown')).toBe('md');
    expect(notesExtensionFor('nope')).toBe('txt');
    const catalog = notesFormatCatalog();
    expect(catalog.map((c) => c.id)).toEqual(NOTES_FORMAT_IDS);
  });
});

describe('the notes prompt carries the source project contract', () => {
  const prompt = buildNotesSystemPrompt('markdown');

  it('names the three mandatory closing sections in order', () => {
    const positions = NOTES_SECTIONS.map((s) => prompt.indexOf(s.heading));
    expect(positions.every((p) => p > 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it('carries the variable-list, Step N and no-dashes rules', () => {
    expect(prompt).toMatch(/Term: FullName \(UNITS\)/);
    expect(prompt).toMatch(/"Step 1:"/);
    expect(prompt).toMatch(/NO DASHES OR HYPHENS IN PROSE/);
    expect(prompt).toMatch(/FAITHFUL/);
  });

  it('appends the format directive, and defaults it', () => {
    expect(buildNotesSystemPrompt('markdown')).toContain('GitHub-flavoured Markdown');
    expect(buildNotesSystemPrompt('latex')).toContain('uninotes');
    expect(buildNotesSystemPrompt(null)).toBe(buildNotesSystemPrompt('markdown'));
    expect(buildNotesSystemPrompt('nonsense')).toBe(buildNotesSystemPrompt('markdown'));
  });

  it('the latex directive forbids a second preamble', () => {
    expect(buildNotesSystemPrompt('latex')).toMatch(/Do not emit a preamble/);
  });
});

describe('buildNotesContext', () => {
  it('names the format and points at the other system messages as the source', () => {
    const ctx = buildNotesContext('latex');
    expect(ctx).toContain('LaTeX (uninotes)');
    expect(ctx).toMatch(/attached documents, workspace files, fetched web pages/);
  });

  it('includes the subject only when one was given', () => {
    expect(buildNotesContext('markdown', 'ES386 Week 6')).toContain('ES386 Week 6');
    expect(buildNotesContext('markdown', null)).not.toMatch(/header:/);
  });
});

describe('validateChatRequest — notes mode', () => {
  it('advertises notes as a mode', () => {
    expect(CHAT_MODES).toContain('notes');
  });

  it('keeps the absent-key convention for a plain message', () => {
    expect(validateChatRequest({ message: 'hi' })).toEqual({ message: 'hi' });
  });

  it('activates notesFormat with the mode, defaulted, and leaves subject absent', () => {
    expect(validateChatRequest({ message: 'notes please', mode: 'notes' })).toEqual({
      message: 'notes please',
      mode: 'notes',
      notesFormat: 'markdown',
    });
  });

  it('canonicalises the format and trims the subject', () => {
    expect(
      validateChatRequest({ message: 'x', mode: 'notes', notesFormat: 'TeX', notesSubject: '  ES386  ' }),
    ).toEqual({ message: 'x', mode: 'notes', notesFormat: 'latex', notesSubject: 'ES386' });
  });

  it('rejects an unknown format with the allowlist attached', () => {
    const out = validateChatRequest({ message: 'x', mode: 'notes', notesFormat: 'pdf' });
    expect(out.error.status).toBe(400);
    expect(out.error.body.error).toBe('unsupported_notes_format');
    expect(out.error.body.supportedNotesFormats).toEqual(NOTES_FORMAT_IDS);
  });

  it('rejects notes fields outside notes mode', () => {
    expect(validateChatRequest({ message: 'x', notesFormat: 'markdown' }).error.body.error).toBe(
      'notes_format_requires_notes_mode',
    );
    expect(validateChatRequest({ message: 'x', mode: 'code', notesSubject: 'ES386' }).error.body.error).toBe(
      'notes_subject_requires_notes_mode',
    );
  });

  it('rejects an oversized or non-string subject', () => {
    expect(
      validateChatRequest({ message: 'x', mode: 'notes', notesSubject: 'a'.repeat(MAX_NOTES_SUBJECT_CHARS + 1) })
        .error.body.error,
    ).toBe('invalid_notes_subject');
    expect(validateChatRequest({ message: 'x', mode: 'notes', notesSubject: 42 }).error.body.error).toBe(
      'invalid_notes_subject',
    );
  });

  it('never lets notes and code coexist — mode is one value', () => {
    const out = validateChatRequest({ message: 'x', mode: 'notes', language: 'python' });
    expect(out.error.body.error).toBe('language_requires_code_mode');
  });
});
