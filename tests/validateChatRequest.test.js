import { describe, it, expect } from 'vitest';
import { validateChatRequest } from '../server/index.js';

const err = (body) => validateChatRequest(body).error;

describe('validateChatRequest', () => {
  it('accepts a valid message and trims it', () => {
    expect(validateChatRequest({ message: '  hello  ' })).toEqual({ message: 'hello' });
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
    expect(validateChatRequest({ message: 'hi', evil: true })).toEqual({ message: 'hi' });
  });
});

describe('validateChatRequest — images', () => {
  const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';

  it('leaves the return shape untouched when no images are attached', () => {
    expect(validateChatRequest({ message: 'hi' })).toEqual({ message: 'hi' });
    expect(validateChatRequest({ message: 'hi', images: [] })).toEqual({ message: 'hi' });
    expect(validateChatRequest({ message: 'hi', images: null })).toEqual({ message: 'hi' });
  });

  it('returns the images alongside the message when they are attached', () => {
    expect(validateChatRequest({ message: 'what is this?', images: [PNG] })).toEqual({
      message: 'what is this?',
      images: [PNG],
    });
  });

  it('accepts an image with no text, substituting a default prompt', () => {
    expect(validateChatRequest({ message: '   ', images: [PNG] })).toEqual({
      message: 'Describe this image.',
      images: [PNG],
    });
  });

  it('still rejects an empty message when nothing is attached', () => {
    expect(err({ message: '   ', images: [] }).body.error).toBe('empty_message');
  });

  it('surfaces the image validation error verbatim', () => {
    expect(err({ message: 'hi', images: 'not-an-array' }).body.error).toBe('invalid_images');
    expect(err({ message: 'hi', images: ['http://example.com/a.png'] }).body.error).toBe('invalid_image');
    expect(err({ message: 'hi', images: ['data:image/svg+xml;base64,QUJD'] }).status).toBe(415);
  });

  it('checks images before the message length, so both errors stay reachable', () => {
    expect(err({ message: 'x'.repeat(4001), images: ['nope'] }).body.error).toBe('invalid_image');
  });
});
