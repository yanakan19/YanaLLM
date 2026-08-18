import { describe, it, expect, vi, beforeEach } from 'vitest';
import { parseSkillPack, renderSkill, distillSkill, buildSkillSource, estimateSkillBytes, SKILL_LIMITS } from '../server/workspace/skills.js';
import { buildChatAugmentation } from '../server/workspace/chatContext.js';
import { BoundedRegistry } from '../server/workspace/registry.js';
import { buildIndex } from '../server/workspace/indexer.js';

// The council is mocked exactly as tests/council.test.js mocks the router:
// distillSkill takes runCouncilFn as an injected dependency, so the whole
// store → list → use path runs with no network and no real models.
const WINNING_ANSWER = [
  '## INSTRUCTIONS',
  'You are working on the Fixture payments service. Always use createCheckoutSession for new charges.',
  '',
  '## REFERENCE',
  'src/payments/stripeCheckout.js: createCheckoutSession(cart) sums cart.items[].price.',
  '',
  '## LIMITS',
  'Covers checkout only; refunds and webhooks were not examined.',
].join('\n');

function fakeCouncil(content = WINNING_ANSWER, ok = true) {
  return vi.fn().mockResolvedValue(
    ok
      ? { ok: true, winner: { content }, respondedCount: 5, agentCount: 28 }
      : { ok: false, error: 'no_agents_responded' },
  );
}

function makeWorkspace() {
  const files = [
    {
      path: 'src/payments/stripeCheckout.js',
      bytes: 120,
      language: 'javascript',
      lines: 4,
      content: 'export async function createCheckoutSession(cart) {\n  const total = cart.items.reduce((s, i) => s + i.price, 0);\n  return stripe.checkout.sessions.create({ amount: total });\n}',
    },
    {
      path: 'src/users.js',
      bytes: 60,
      language: 'javascript',
      lines: 2,
      content: 'export function getUserById(id) {\n  return db.users.find(id);\n}',
    },
  ];
  return { kind: 'workspace', name: 'fixture', index: buildIndex(files, { chunkLines: 20 }) };
}

describe('parseSkillPack', () => {
  it('splits the three sections', () => {
    const pack = parseSkillPack(WINNING_ANSWER);
    expect(pack.structured).toBe(true);
    expect(pack.instructions).toMatch(/Fixture payments service/);
    expect(pack.reference).toMatch(/createCheckoutSession\(cart\)/);
    expect(pack.limits).toMatch(/refunds and webhooks/);
  });

  it('does not bleed one section into the next', () => {
    const pack = parseSkillPack(WINNING_ANSWER);
    expect(pack.instructions).not.toMatch(/REFERENCE|LIMITS/);
    expect(pack.reference).not.toMatch(/LIMITS/);
  });

  it('falls back to keeping the whole answer when the panel ignores the format', () => {
    const pack = parseSkillPack('Just some freeform advice with no headings at all.');
    expect(pack.structured).toBe(false);
    expect(pack.instructions).toBe('Just some freeform advice with no headings at all.');
  });

  it('tolerates heading level and case drift', () => {
    const pack = parseSkillPack('#### instructions\nDo the thing.\n#### Reference\nfoo.js: bar()');
    expect(pack.instructions).toBe('Do the thing.');
    expect(pack.reference).toBe('foo.js: bar()');
  });
});

describe('buildSkillSource', () => {
  it('retrieves from a workspace using the description as the query', () => {
    const source = buildSkillSource({ workspace: makeWorkspace(), description: 'how to create a stripe checkout' });
    expect(source.text).toContain('stripeCheckout.js');
    expect(source.usedFiles.map((f) => f.path)).toContain('src/payments/stripeCheckout.js');
  });

  it('truncates a raw text source visibly rather than silently', () => {
    const long = 'x'.repeat(SKILL_LIMITS.sourceContextChars + 5000);
    const source = buildSkillSource({ rawText: long, description: 'anything' });
    expect(source.truncated).toBe(true);
    expect(source.text).toMatch(/…\s*\[truncated: \d+ more characters/);
    expect(source.text.length).toBeLessThan(long.length);
  });

  it('passes a short raw text through untouched', () => {
    const source = buildSkillSource({ rawText: 'short source', description: 'd' });
    expect(source.text).toBe('short source');
    expect(source.truncated).toBe(false);
  });
});

describe('distillSkill — one council round', () => {
  const config = { baseUrl: 'http://router.test', apiKey: 'k', models: ['m1', 'm2'] };

  it('runs the council EXACTLY once', async () => {
    const runCouncilFn = fakeCouncil();
    await distillSkill({
      name: 'checkout',
      description: 'how to create a stripe checkout',
      workspace: makeWorkspace(),
      config,
      runCouncilFn,
    });
    expect(runCouncilFn).toHaveBeenCalledTimes(1);
  });

  it('sends the distillation system prompt and the retrieved source as extraContext', async () => {
    const runCouncilFn = fakeCouncil();
    await distillSkill({
      name: 'checkout',
      description: 'stripe checkout',
      workspace: makeWorkspace(),
      config,
      runCouncilFn,
    });
    const [arg] = runCouncilFn.mock.calls[0];
    expect(arg.systemPrompt).toMatch(/REUSABLE INSTRUCTION PACK/);
    expect(arg.systemPrompt).toMatch(/## INSTRUCTIONS/);
    expect(arg.extraContext).toContain('stripeCheckout.js');
    expect(arg.config).toBe(config);
  });

  it('returns a stored-shape skill with its source provenance', async () => {
    const skill = await distillSkill({
      name: 'checkout',
      description: 'stripe checkout',
      workspace: makeWorkspace(),
      config,
      runCouncilFn: fakeCouncil(),
    });
    expect(skill.name).toBe('checkout');
    expect(skill.pack.instructions).toMatch(/Fixture payments service/);
    expect(skill.sourceFiles).toContain('src/payments/stripeCheckout.js');
    expect(skill.council).toEqual({ respondedCount: 5, agentCount: 28 });
  });

  it('caps an over-long pack so it cannot eat every future chat budget', async () => {
    const huge = `## INSTRUCTIONS\n${'y'.repeat(SKILL_LIMITS.maxPackChars + 2000)}`;
    const skill = await distillSkill({
      name: 'big',
      description: 'd',
      rawText: 'source material here',
      config,
      runCouncilFn: fakeCouncil(huge),
    });
    expect(skill.pack.instructions.length).toBeLessThanOrEqual(SKILL_LIMITS.maxPackChars + 20);
    expect(skill.pack.instructions).toMatch(/…\s*\[truncated\]$/);
  });

  it('refuses when there is no source material at all', async () => {
    await expect(
      distillSkill({ name: 'x', description: 'd', rawText: '   ', config, runCouncilFn: fakeCouncil() }),
    ).rejects.toThrow(/no usable source material/);
  });

  it('surfaces a council failure instead of storing an empty skill', async () => {
    await expect(
      distillSkill({ name: 'x', description: 'd', rawText: 'src', config, runCouncilFn: fakeCouncil('', false) }),
    ).rejects.toThrow(/no_agents_responded/);
  });
});

describe('store → list → use', () => {
  let registry;
  let skillId;
  const config = { baseUrl: 'b', apiKey: 'k', models: ['m1'] };

  beforeEach(async () => {
    registry = new BoundedRegistry({ ttlMs: 60_000, maxTotalBytes: 1_000_000, maxEntries: 10 });
    const skill = await distillSkill({
      name: 'checkout',
      description: 'stripe checkout',
      workspace: makeWorkspace(),
      config,
      runCouncilFn: fakeCouncil(),
    });
    const value = { kind: 'skill', ...skill };
    skillId = registry.set('skill', value, { bytes: estimateSkillBytes(value) });
  });

  it('lists a stored skill by kind', () => {
    const listed = registry.list('skill');
    expect(listed).toHaveLength(1);
    expect(listed[0].id).toBe(skillId);
  });

  it('prepends the skill into systemPrompt and its reference into extraContext', () => {
    const result = buildChatAugmentation({
      registry,
      skillIds: [skillId],
      question: 'how do I take a payment?',
    });
    expect(result.systemPrompt).toMatch(/# Skill: checkout/);
    expect(result.systemPrompt).toMatch(/Fixture payments service/);
    expect(result.systemPrompt).toMatch(/Known limits of this skill/);
    expect(result.extraContext).toMatch(/Reference material for skill "checkout"/);
    expect(result.meta.skills).toEqual([{ id: skillId, name: 'checkout' }]);
  });

  it('combines a skill with a workspace, keeping the grounding rules LAST', () => {
    const wsId = registry.set('workspace', makeWorkspace(), { bytes: 100 });
    const result = buildChatAugmentation({
      registry,
      workspaceId: wsId,
      skillIds: [skillId],
      question: 'where is the checkout session created?',
    });
    // The citation rules must not be argued away by a skill's prose above them.
    expect(result.systemPrompt.indexOf('# Skill: checkout')).toBeLessThan(
      result.systemPrompt.indexOf('Cite the file path'),
    );
    expect(result.extraContext).toContain('=== FILE: src/payments/stripeCheckout.js');
    expect(result.meta.workspace.name).toBe('fixture');
  });

  it('rejects an expired or unknown skill id rather than silently answering ungrounded', () => {
    expect(() => buildChatAugmentation({ registry, skillIds: ['gone'], question: 'q' })).toThrow(/not available/);
  });

  it('rejects an unknown workspace id', () => {
    expect(() => buildChatAugmentation({ registry, workspaceId: 'gone', question: 'q' })).toThrow(/not available/);
  });

  it('refuses to use a workspace id where a skill id is expected', () => {
    const wsId = registry.set('workspace', makeWorkspace(), { bytes: 100 });
    expect(() => buildChatAugmentation({ registry, skillIds: [wsId], question: 'q' })).toThrow(/not available/);
  });

  it('tells the panel to say so when no file matched, instead of letting it improvise', () => {
    const wsId = registry.set('workspace', makeWorkspace(), { bytes: 100 });
    const result = buildChatAugmentation({
      registry,
      workspaceId: wsId,
      question: 'quantum chromodynamics lepton flavour',
    });
    expect(result.extraContext).toMatch(/No files in the workspace .* matched/);
    expect(result.meta.workspace.files).toEqual([]);
  });

  it('emits splash-style status events while retrieving', () => {
    const wsId = registry.set('workspace', makeWorkspace(), { bytes: 100 });
    const events = [];
    buildChatAugmentation({
      registry,
      workspaceId: wsId,
      skillIds: [skillId],
      question: 'where is checkout created',
      onEvent: (e) => events.push(e),
    });
    const messages = events.filter((e) => e.type === 'status').map((e) => e.message);
    expect(messages).toContain('Applying 1 skill…');
    expect(messages.some((m) => /^Searching \d+ indexed files…$/.test(m))).toBe(true);
    expect(messages.some((m) => /^Reading \d+ files?…$/.test(m))).toBe(true);
  });

  it('returns undefined augmentation when nothing is selected', () => {
    const result = buildChatAugmentation({ registry, skillIds: [], question: 'q' });
    expect(result.systemPrompt).toBeUndefined();
    expect(result.extraContext).toBeUndefined();
  });
});
