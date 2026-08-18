import { describe, it, expect } from 'vitest';
import { validateChatRequest } from '../server/index.js';

const err = (body) => validateChatRequest(body).error;

describe('validateChatRequest', () => {
  it('accepts a valid message and trims it', () => {
    expect(validateChatRequest({ message: '  hello  ' })).toEqual({ message: 'hello', uploadIds: [] });
  });

  it('rejects non-object bodies', () => {
    for (const body of [null, undefined, 'str', 42, [1, 2]]) {
      expect(err(body)?.status).toBe(400);
      expect(err(body)?.body.error).toBe('invalid_body');
    }
  });

  it('rejects a missing or non-string message', () => {
    for (const body of [{}, { message: 123 }, { message: null }, { message: { a: 1 } }, { message: ['x'] }]) {
      expect(err(body).status).toBe(400);
      expect(err(body).body.error).toBe('invalid_message');
    }
  });

  it('rejects a whitespace-only message', () => {
    expect(err({ message: '   \n\t ' }).body.error).toBe('empty_message');
    expect(err({ message: '   ' }).status).toBe(400);
  });

  it('rejects an over-long message with 413', () => {
    const e = err({ message: 'x'.repeat(4001) });
    expect(e.status).toBe(413);
    expect(e.body.error).toBe('message_too_long');
    expect(e.body.message).toMatch(/4000/);
  });

  it('accepts a message exactly at the limit', () => {
    expect(validateChatRequest({ message: 'x'.repeat(4000) }).error).toBeUndefined();
  });

  it('ignores extra fields', () => {
    expect(validateChatRequest({ message: 'hi', evil: true })).toEqual({ message: 'hi', uploadIds: [] });
  });
});

describe('validateChatRequest — uploadIds', () => {
  const ok = (body) => validateChatRequest(body);

  it('defaults to no attachments when the field is absent', () => {
    expect(ok({ message: 'hi' }).uploadIds).toEqual([]);
  });

  it('accepts an array of ids and trims them', () => {
    expect(ok({ message: 'hi', uploadIds: [' up_1 ', 'up_2'] }).uploadIds).toEqual(['up_1', 'up_2']);
  });

  it('drops blank entries rather than passing them to the store', () => {
    expect(ok({ message: 'hi', uploadIds: ['up_1', '', '   '] }).uploadIds).toEqual(['up_1']);
  });

  it('rejects a non-array uploadIds', () => {
    for (const value of ['up_1', 42, { id: 'up_1' }]) {
      expect(err({ message: 'hi', uploadIds: value }).status).toBe(400);
      expect(err({ message: 'hi', uploadIds: value }).body.error).toBe('invalid_upload_ids');
    }
  });

  it('rejects an array holding a non-string', () => {
    expect(err({ message: 'hi', uploadIds: ['up_1', 7] }).body.error).toBe('invalid_upload_ids');
  });

  it('rejects more attachments than the per-question cap', () => {
    const e = err({ message: 'hi', uploadIds: ['a', 'b', 'c', 'd', 'e', 'f'] });
    expect(e.status).toBe(413);
    expect(e.body.error).toBe('too_many_uploads');
  });

  it('accepts exactly the cap', () => {
    expect(ok({ message: 'hi', uploadIds: ['a', 'b', 'c', 'd', 'e'] }).error).toBeUndefined();
  });

  it('rejects the same id twice, which would duplicate the file in the prompt', () => {
    expect(err({ message: 'hi', uploadIds: ['up_1', 'up_1'] }).body.error).toBe('duplicate_upload_ids');
  });

  it('validates the message before the attachments', () => {
    expect(err({ message: '', uploadIds: 'nonsense' }).body.error).toBe('empty_message');
  });
});
