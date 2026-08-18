import { queryTokens } from './indexer.js';
import { retrieve, assembleContext, RETRIEVAL_DEFAULTS } from './retrieval.js';

// Skill distillation.
//
// READ THIS BEFORE CHANGING ANYTHING HERE: a "skill" in this codebase is a
// PROMPT PACK. It is a system-prompt fragment plus a handful of reference
// excerpts, produced by asking the council one question and keeping the winning
// answer. No weights are touched. No model is trained, fine-tuned, adapted, or
// modified in any way. Using a skill later means those saved strings are
// prepended to a request — nothing more. The name "skill" is about what the
// user gets, not about what happens to the models.
//
// The distillation is ONE council round on purpose. It is the most expensive
// operation in the app (a fan-out to ~28 models), and an iterative refine loop
// would multiply that by however many rounds for a result that is, in the end,
// still just text the user can edit.

export const SKILL_LIMITS = Object.freeze({
  maxNameChars: 80,
  maxDescriptionChars: 2000,
  maxPackChars: Number(process.env.SKILL_MAX_PACK_CHARS) || 8000,
  sourceContextChars: Number(process.env.SKILL_SOURCE_CONTEXT_CHARS) || 14_000,
  topK: Number(process.env.SKILL_TOP_K) || 10,
});

const DISTILL_SYSTEM_PROMPT = [
  'You are distilling a REUSABLE INSTRUCTION PACK from a body of source material.',
  'The pack will later be prepended to other conversations so an assistant can work with this material without re-reading it.',
  '',
  'Output EXACTLY these three sections, with these exact headings and nothing before or after:',
  '',
  '## INSTRUCTIONS',
  'A system-prompt fragment written in the second person ("You ..."), stating the conventions, patterns, vocabulary, and rules an assistant must follow when working with this material. Be specific to what you actually see. No preamble, no meta-commentary.',
  '',
  '## REFERENCE',
  'The handful of excerpts, signatures, or facts that are worth carrying verbatim. Keep each one short and label it with its file path. Include nothing you did not see in the provided material.',
  '',
  '## LIMITS',
  'What this pack does NOT cover — parts of the material you were not shown, or questions it would not help with. Be honest; an overstated pack is worse than a narrow one.',
  '',
  'Ground everything in the provided excerpts. Do not invent APIs, file paths, or behaviour. Be concise: the whole pack must be useful as a prompt, not as documentation.',
].join('\n');

/** Splits the winning answer into its three sections; tolerant of formatting drift. */
export function parseSkillPack(content) {
  const text = String(content ?? '').trim();
  const section = (heading, next) => {
    const re = new RegExp(`#{1,6}\\s*${heading}\\s*\\n([\\s\\S]*?)(?=\\n#{1,6}\\s*(?:${next})\\b|$)`, 'i');
    const m = text.match(re);
    return m ? m[1].trim() : '';
  };
  const instructions = section('INSTRUCTIONS', 'REFERENCE|LIMITS');
  const reference = section('REFERENCE', 'LIMITS|INSTRUCTIONS');
  const limits = section('LIMITS', 'INSTRUCTIONS|REFERENCE');

  // If the panel ignored the format, keep the whole answer as the instruction
  // fragment rather than storing an empty skill. A usable-but-unstructured pack
  // beats a well-shaped empty one.
  if (!instructions && !reference) return { instructions: text, reference: '', limits: '', structured: false };
  return { instructions, reference, limits, structured: true };
}

/** Renders a stored skill back into the two strings a chat request needs. */
export function renderSkill(skill) {
  const parts = [`# Skill: ${skill.name}`, skill.pack.instructions].filter(Boolean);
  if (skill.pack.limits) parts.push(`Known limits of this skill: ${skill.pack.limits}`);
  const systemPrompt = parts.join('\n\n');
  const extraContext = skill.pack.reference ? `Reference material for skill "${skill.name}":\n\n${skill.pack.reference}` : '';
  return { systemPrompt, extraContext };
}

/**
 * Builds the source material for distillation. With a workspace we retrieve
 * against the user's description — the description IS the query, since it says
 * what the skill should be about. With a raw uploaded text file there is
 * nothing to retrieve from, so a head-of-file slice is used and said to be one.
 */
export function buildSkillSource({ workspace, rawText, description }) {
  if (workspace) {
    const tokens = queryTokens(description);
    const retrieved = retrieve(workspace.index, tokens, {
      topK: SKILL_LIMITS.topK,
      maxChunksPerFile: 4,
    });
    const assembled = assembleContext(workspace.index, retrieved, {
      contextChars: SKILL_LIMITS.sourceContextChars,
    });
    return {
      text: assembled.text,
      usedFiles: assembled.usedFiles,
      truncated: assembled.truncated,
    };
  }

  const text = String(rawText ?? '');
  const budget = SKILL_LIMITS.sourceContextChars;
  if (text.length <= budget) return { text, usedFiles: [], truncated: false };
  return {
    text: `${text.slice(0, budget)}\n\n… [truncated: ${text.length - budget} more characters of the source were not included]`,
    usedFiles: [],
    truncated: true,
  };
}

/**
 * Runs ONE council round and returns a stored-shape skill object.
 * `runCouncilFn` is injected so tests exercise the whole path with the council
 * mocked, exactly as the existing council tests do.
 */
export async function distillSkill({ name, description, workspace, rawText, config, onEvent, runCouncilFn }) {
  const source = buildSkillSource({ workspace, rawText, description });
  if (!source.text.trim()) {
    const err = new Error('There was no usable source material to distil a skill from.');
    err.code = 'empty_source';
    err.status = 400;
    throw err;
  }

  onEvent?.({ type: 'status', message: 'Distilling a skill from the source…' });

  const question = [
    `Distil an instruction pack for this purpose: ${description}`,
    '',
    'The source material is provided in the accompanying system message.',
  ].join('\n');

  const result = await runCouncilFn({
    question,
    config,
    systemPrompt: DISTILL_SYSTEM_PROMPT,
    extraContext: source.text,
    onEvent,
  });

  if (!result?.ok) {
    const err = new Error(result?.error ?? 'The council could not produce a skill.');
    err.code = result?.error ?? 'council_failed';
    err.status = 502;
    throw err;
  }

  const pack = parseSkillPack(result.winner.content);
  // Cap what we store: an over-long pack silently eats the chat context budget
  // on every future request that references it.
  for (const key of ['instructions', 'reference', 'limits']) {
    if (pack[key].length > SKILL_LIMITS.maxPackChars) {
      pack[key] = `${pack[key].slice(0, SKILL_LIMITS.maxPackChars)}\n… [truncated]`;
    }
  }

  return {
    name,
    description,
    pack,
    sourceFiles: source.usedFiles.map((f) => f.path),
    sourceTruncated: source.truncated,
    createdAt: new Date().toISOString(),
    council: { respondedCount: result.respondedCount, agentCount: result.agentCount },
    summary: `${name} — ${source.usedFiles.length} source file(s)`,
  };
}

export function estimateSkillBytes(skill) {
  return Buffer.byteLength(JSON.stringify(skill), 'utf8');
}

export { DISTILL_SYSTEM_PROMPT };
