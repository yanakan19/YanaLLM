/**
 * Conversation export — Markdown, plain text, JSON.
 *
 * Pure and dependency-free so it can be unit-tested and so the same shapes are
 * produced by the API and by the browser's download button (public/sidebar.js
 * fetches this endpoint rather than re-implementing the formatting; one
 * renderer, no drift).
 */

export const EXPORT_FORMATS = ['md', 'txt', 'json'];

const MIME = { md: 'text/markdown; charset=utf-8', txt: 'text/plain; charset=utf-8', json: 'application/json' };

export function exportMimeType(format) {
  return MIME[format] ?? MIME.txt;
}

function slug(title) {
  const base = String(title ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50);
  return base || 'conversation';
}

export function exportFilename(conversation, format) {
  const date = new Date(conversation.createdAt ?? Date.now()).toISOString().slice(0, 10);
  return `${slug(conversation.title)}-${date}.${format}`;
}

const stamp = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 16);

/**
 * @param {object} conversation `{ id, title, createdAt, messages, runs }`
 * @param {'md'|'txt'|'json'} format
 * @returns {string}
 */
export function exportConversation(conversation, format = 'md') {
  const messages = conversation.messages ?? [];
  const runs = new Map((conversation.runs ?? []).map((r) => [r.turn, r]));

  if (format === 'json') {
    // The stored record as-is: messages plus the per-turn run metadata. Useful
    // precisely because it keeps the scoring matrix the other two drop.
    return `${JSON.stringify(
      {
        id: conversation.id,
        title: conversation.title,
        createdAt: conversation.createdAt,
        updatedAt: conversation.updatedAt,
        messages,
        runs: conversation.runs ?? [],
        exportedAt: Date.now(),
      },
      null,
      2,
    )}\n`;
  }

  if (format === 'txt') {
    const lines = [conversation.title, stamp(conversation.createdAt ?? Date.now()), ''];
    for (const m of messages) {
      lines.push(m.role === 'user' ? 'YOU:' : 'COUNCIL:', m.content.trim(), '');
    }
    return `${lines.join('\n').trimEnd()}\n`;
  }

  const lines = [
    `# ${conversation.title}`,
    '',
    `_${messages.length} message${messages.length === 1 ? '' : 's'} · started ${stamp(conversation.createdAt ?? Date.now())}_`,
    '',
  ];
  for (const m of messages) {
    if (m.role === 'user') {
      lines.push('### You', '', m.content.trim(), '');
      if (m.meta?.attachments?.length) lines.push(`_Attached: ${m.meta.attachments.join(', ')}_`, '');
    } else {
      const run = runs.get(m.turn);
      // Naming the winning agent is the one piece of provenance a plain
      // transcript would otherwise lose, and it is the whole premise of the
      // app: this answer beat the rest of the panel.
      const by = run?.winnerAgent
        ? ` _(Agent ${run.winnerAgent}, best of ${run.respondedCount ?? run.agentCount} that answered)_`
        : '';
      lines.push(`### Council${by}`, '', m.content.trim(), '');
    }
  }
  return `${lines.join('\n').trimEnd()}\n`;
}
