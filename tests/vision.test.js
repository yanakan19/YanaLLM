import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  parseDataUrl,
  base64Bytes,
  dataUrlBytes,
  validateImages,
  inferVisionFromId,
  visionFromMetadata,
  classifyModelVision,
  indexCatalog,
  parseVisionOverride,
  selectVisionModels,
  resolveVisionModels,
  resetVisionCapabilityCache,
  VISION_CAPABILITY_TTL_MS,
  MAX_IMAGE_BYTES,
  MAX_TOTAL_IMAGE_BYTES,
  MAX_IMAGES_PER_MESSAGE,
} from '../server/vision.js';

/** A data URL whose decoded payload is exactly `bytes` bytes. */
function imageOfBytes(bytes, mime = 'image/png') {
  return `data:${mime};base64,${'A'.repeat(Math.ceil(bytes / 3) * 4)}`.slice(
    0,
    `data:${mime};base64,`.length + Math.ceil(bytes / 3) * 4,
  );
}

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';

describe('parseDataUrl / byte accounting', () => {
  it('splits a base64 data URL into mime type and payload', () => {
    expect(parseDataUrl(PNG)).toEqual({
      mimeType: 'image/png',
      base64: 'iVBORw0KGgoAAAANSUhEUg==',
    });
  });

  it('lowercases the mime type and tolerates extra parameters', () => {
    expect(parseDataUrl('data:image/JPEG;charset=utf-8;base64,QUJD').mimeType).toBe('image/jpeg');
  });

  it('rejects anything that is not a base64 data URL', () => {
    for (const bad of ['https://example.com/cat.png', 'data:image/png,notbase64', '', null, 42, {}]) {
      expect(parseDataUrl(bad)).toBeNull();
    }
  });

  it('never accepts a remote URL — the server must not fetch attacker-chosen addresses', () => {
    expect(parseDataUrl('http://169.254.169.254/latest/meta-data')).toBeNull();
  });

  it('accounts for base64 padding when sizing a payload', () => {
    expect(base64Bytes('QUJD')).toBe(3); // "ABC"
    expect(base64Bytes('QUJDRA==')).toBe(4); // "ABCD"
    expect(dataUrlBytes('data:image/png;base64,QUJD')).toBe(3);
    expect(dataUrlBytes('not a data url')).toBe(0);
  });
});

describe('validateImages — accepting', () => {
  it('treats a missing images field as no images', () => {
    expect(validateImages(undefined)).toEqual({ images: [] });
    expect(validateImages(null)).toEqual({ images: [] });
    expect(validateImages([])).toEqual({ images: [] });
  });

  it('normalises accepted images back to a canonical data URL', () => {
    const { images, error } = validateImages([`  ${PNG}  `]);
    expect(error).toBeUndefined();
    expect(images).toEqual([PNG]);
  });

  it('accepts every supported image type', () => {
    for (const mime of ['image/png', 'image/jpeg', 'image/webp', 'image/gif']) {
      expect(validateImages([`data:${mime};base64,QUJD`]).error).toBeUndefined();
    }
  });
});

describe('validateImages — rejecting', () => {
  it('rejects a non-array images field', () => {
    const { error } = validateImages('data:image/png;base64,QUJD');
    expect(error.status).toBe(400);
    expect(error.body.error).toBe('invalid_images');
  });

  it('rejects more images than the per-message cap', () => {
    const { error } = validateImages(Array(MAX_IMAGES_PER_MESSAGE + 1).fill(PNG));
    expect(error.status).toBe(413);
    expect(error.body.error).toBe('too_many_images');
    expect(error.body.message).toContain(String(MAX_IMAGES_PER_MESSAGE));
  });

  it('rejects a non-data-URL entry, naming which one', () => {
    const { error } = validateImages([PNG, 'https://example.com/cat.png']);
    expect(error.status).toBe(400);
    expect(error.body.error).toBe('invalid_image');
    expect(error.body.message).toContain('Image 2');
  });

  it('rejects an unsupported image type with 415', () => {
    const { error } = validateImages(['data:image/svg+xml;base64,QUJD']);
    expect(error.status).toBe(415);
    expect(error.body.error).toBe('unsupported_image_type');
    expect(error.body.message).toContain('image/svg+xml');
  });

  it('rejects an image over the per-image cap with 413', () => {
    const { error } = validateImages([imageOfBytes(MAX_IMAGE_BYTES + 10_000)]);
    expect(error.status).toBe(413);
    expect(error.body.error).toBe('image_too_large');
  });

  it('accepts an image right at the per-image cap', () => {
    expect(validateImages([imageOfBytes(MAX_IMAGE_BYTES - 3)]).error).toBeUndefined();
  });

  it('rejects a set of individually-legal images that busts the total cap', () => {
    const each = imageOfBytes(MAX_IMAGE_BYTES - 3);
    const count = Math.ceil(MAX_TOTAL_IMAGE_BYTES / (MAX_IMAGE_BYTES - 3)) + 1;
    const { error } = validateImages(Array(Math.min(count, MAX_IMAGES_PER_MESSAGE)).fill(each));
    expect(error.status).toBe(413);
    expect(error.body.error).toBe('images_too_large');
  });

  it('rejects an empty payload', () => {
    const { error } = validateImages(['data:image/png;base64,']);
    // No payload at all fails the data-URL shape itself.
    expect(error.body.error).toBe('invalid_image');
  });
});

describe('vision capability — explicit metadata (tier b)', () => {
  it('believes a boolean flag under any of its spellings', () => {
    for (const key of ['vision', 'supports_vision', 'supportsVision', 'image_input', 'multimodal']) {
      expect(visionFromMetadata({ id: 'anything', [key]: true })).toBe(true);
      expect(visionFromMetadata({ id: 'gemini-2.5-flash', [key]: false })).toBe(false);
    }
  });

  it('reads an OpenAI-style modalities array', () => {
    expect(visionFromMetadata({ id: 'x', modalities: ['text', 'image'] })).toBe(true);
    expect(visionFromMetadata({ id: 'x', input_modalities: ['text'] })).toBe(false);
  });

  it('reads an OpenRouter-style modality string, input side only', () => {
    expect(visionFromMetadata({ id: 'x', modality: 'text+image->text' })).toBe(true);
    expect(visionFromMetadata({ id: 'x', modality: 'text->image' })).toBe(false);
  });

  it('descends into an architecture object', () => {
    expect(visionFromMetadata({ id: 'x', architecture: { input_modalities: ['text', 'image'] } })).toBe(true);
  });

  it('reads an image entry in a capability list', () => {
    expect(visionFromMetadata({ id: 'x', supported_parameters: ['temperature', 'image'] })).toBe(true);
    expect(visionFromMetadata({ id: 'x', capabilities: ['vision'] })).toBe(true);
  });

  it('returns undefined for a row that says nothing — the shape the router ships today', () => {
    expect(
      visionFromMetadata({
        id: 'gemini-2.5-flash',
        object: 'model',
        owned_by: 'google',
        context_window: 1_000_000,
        available: true,
        supported_parameters: ['temperature', 'top_p', 'tools'],
      }),
    ).toBeUndefined();
  });

  it('an explicit false beats a vision-looking name', () => {
    expect(classifyModelVision({ id: 'gemini-2.5-flash', vision: false })).toEqual({
      id: 'gemini-2.5-flash',
      vision: false,
      how: 'metadata',
    });
  });
});

describe('vision capability — id inference (tier c)', () => {
  it.each([
    'gemini-2.5-flash',
    'gemini-3-pro',
    'llama-4-scout-17b',
    'meta-llama/llama-4-maverick',
    'gpt-4o-mini',
    'gpt-4.1',
    'gpt-5',
    'glm-4.6v-flash',
    'nvidia/nemotron-nano-12b-v2-vl',
    'c4ai-aya-vision-8b',
    'command-a-vision-07-2025',
    'pixtral-12b',
    'qwen2.5-vl-72b',
    'llava-1.6',
  ])('recognises %s as vision-capable', (id) => {
    expect(inferVisionFromId(id)).toBe(true);
  });

  it.each([
    'llama-3.3-70b',
    'mistral-large-latest',
    'deepseek-r1',
    'command-r-plus',
    'qwen3-32b',
    'gpt-oss-120b',
  ])('does not claim %s can see', (id) => {
    expect(inferVisionFromId(id)).toBe(false);
  });

  it('never claims an embedding/rerank/guard model can see, however it is named', () => {
    for (const id of ['embed-vision-v3', 'llama-guard-4-vision', 'rerank-vl']) {
      expect(inferVisionFromId(id)).toBe(false);
    }
  });

  it('handles a missing or empty id', () => {
    expect(inferVisionFromId(undefined)).toBe(false);
    expect(inferVisionFromId('')).toBe(false);
  });

  it('labels an inferred verdict as inference, not fact', () => {
    expect(classifyModelVision('gemini-2.5-flash')).toEqual({
      id: 'gemini-2.5-flash',
      vision: true,
      how: 'inference',
    });
  });
});

describe('indexCatalog', () => {
  const rows = [{ id: 'a' }, { id: 'b', vision: true }];

  it('accepts the OpenAI { data: [...] } envelope', () => {
    expect([...indexCatalog({ object: 'list', data: rows }).keys()]).toEqual(['a', 'b']);
  });

  it('accepts a { models: [...] } envelope and a bare array', () => {
    expect([...indexCatalog({ models: rows }).keys()]).toEqual(['a', 'b']);
    expect([...indexCatalog(rows).keys()]).toEqual(['a', 'b']);
  });

  it('accepts bare id strings', () => {
    expect(indexCatalog(['a', 'b']).get('a')).toEqual({ id: 'a' });
  });

  it('returns an empty index for an unrecognised shape rather than throwing', () => {
    for (const junk of [null, undefined, 42, 'nope', { error: 'boom' }]) {
      expect(indexCatalog(junk).size).toBe(0);
    }
  });

  it('drops rows with no usable id', () => {
    expect(indexCatalog({ data: [{ id: '' }, { name: 'no id' }, null, { id: 'ok' }] }).size).toBe(1);
  });
});

describe('selectVisionModels', () => {
  const panel = ['gemini-2.5-flash', 'llama-3.3-70b', 'mistral-large-latest'];

  it('keeps only the vision-capable members, in panel order', () => {
    const catalog = indexCatalog([
      { id: 'gemini-2.5-flash', modalities: ['text', 'image'] },
      { id: 'llama-3.3-70b', modalities: ['text'] },
      { id: 'mistral-large-latest', modalities: ['text'] },
    ]);
    const { models, basis } = selectVisionModels(panel, catalog);
    expect(models).toEqual(['gemini-2.5-flash']);
    expect(basis).toBe('metadata');
  });

  it('records a verdict for every panel member, kept or not', () => {
    const { decisions } = selectVisionModels(panel, new Map());
    expect(decisions).toHaveLength(3);
    expect(decisions.map((d) => d.vision)).toEqual([true, false, false]);
    expect(decisions.every((d) => d.how === 'inference')).toBe(true);
  });

  it('falls back to inference for models missing from the catalog', () => {
    const catalog = indexCatalog([{ id: 'llama-3.3-70b', modalities: ['text'] }]);
    const { models, basis } = selectVisionModels(panel, catalog);
    expect(models).toEqual(['gemini-2.5-flash']);
    expect(basis).toBe('inference');
  });

  it('reports basis none when nothing survives', () => {
    const { models, basis } = selectVisionModels(['llama-3.3-70b'], new Map());
    expect(models).toEqual([]);
    expect(basis).toBe('none');
  });

  it('lets an operator override wholly replace the verdict, in both directions', () => {
    const override = new Set(['llama-3.3-70b']);
    const { models, basis, decisions } = selectVisionModels(panel, new Map(), override);
    expect(models).toEqual(['llama-3.3-70b']);
    expect(basis).toBe('override');
    expect(decisions.find((d) => d.model === 'gemini-2.5-flash').vision).toBe(false);
  });
});

describe('parseVisionOverride', () => {
  it('parses a comma-separated list, trimming blanks', () => {
    expect([...parseVisionOverride(' a , b ,, ')]).toEqual(['a', 'b']);
  });

  it('returns null when unset or empty', () => {
    for (const raw of [undefined, null, '', '   ', ',,,', 7]) {
      expect(parseVisionOverride(raw)).toBeNull();
    }
  });
});

describe('resolveVisionModels — caching and failure', () => {
  const args = { baseUrl: 'http://router.test', apiKey: 'k' };
  const models = ['gemini-2.5-flash', 'llama-3.3-70b'];
  const originalEnv = { ...process.env };

  beforeEach(() => {
    resetVisionCapabilityCache();
    delete process.env.VISION_MODELS;
  });

  afterEach(() => {
    resetVisionCapabilityCache();
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it('lists the catalog once and reuses the answer inside the TTL', async () => {
    const listModels = vi.fn().mockResolvedValue({
      ok: true,
      payload: { data: [{ id: 'gemini-2.5-flash', vision: true }, { id: 'llama-3.3-70b', vision: false }] },
    });

    const first = await resolveVisionModels({ ...args, models, listModels });
    const second = await resolveVisionModels({ ...args, models, listModels });

    expect(listModels).toHaveBeenCalledTimes(1);
    expect(first.models).toEqual(['gemini-2.5-flash']);
    expect(second).toEqual(first);
  });

  it('collapses concurrent lookups into one catalog listing', async () => {
    const listModels = vi.fn().mockResolvedValue({ ok: true, payload: { data: [] } });
    await Promise.all([
      resolveVisionModels({ ...args, models, listModels }),
      resolveVisionModels({ ...args, models, listModels }),
      resolveVisionModels({ ...args, models, listModels }),
    ]);
    expect(listModels).toHaveBeenCalledTimes(1);
  });

  it('re-lists once the TTL expires', async () => {
    const listModels = vi.fn().mockResolvedValue({ ok: true, payload: { data: [] } });
    await resolveVisionModels({ ...args, models, listModels });
    await resolveVisionModels({ ...args, models, listModels, now: Date.now() + VISION_CAPABILITY_TTL_MS + 1 });
    expect(listModels).toHaveBeenCalledTimes(2);
  });

  it('re-lists when the router is pointed somewhere new', async () => {
    const listModels = vi.fn().mockResolvedValue({ ok: true, payload: { data: [] } });
    await resolveVisionModels({ ...args, models, listModels });
    await resolveVisionModels({ ...args, baseUrl: 'http://other.test', models, listModels });
    expect(listModels).toHaveBeenCalledTimes(2);
  });

  it('re-lists when the configured panel changes', async () => {
    const listModels = vi.fn().mockResolvedValue({ ok: true, payload: { data: [] } });
    await resolveVisionModels({ ...args, models, listModels });
    await resolveVisionModels({ ...args, models: [...models, 'pixtral-12b'], listModels });
    expect(listModels).toHaveBeenCalledTimes(2);
  });

  it('falls back to id inference when the catalog cannot be read, and says so', async () => {
    const listModels = vi.fn().mockResolvedValue({ ok: false, error: 'HTTP 503', errorCode: 'upstream_error' });
    const result = await resolveVisionModels({ ...args, models, listModels });

    expect(result.models).toEqual(['gemini-2.5-flash']);
    expect(result.basis).toBe('inference');
    expect(result.catalogError).toBe('HTTP 503');
  });

  it('honours VISION_MODELS without contacting the router at all', async () => {
    process.env.VISION_MODELS = 'llama-3.3-70b';
    const listModels = vi.fn();
    const result = await resolveVisionModels({ ...args, models, listModels });

    expect(listModels).not.toHaveBeenCalled();
    expect(result.models).toEqual(['llama-3.3-70b']);
    expect(result.basis).toBe('override');
  });
});
