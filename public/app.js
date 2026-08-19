import { splitMath, codeBody, looksLikeLatex, toTexDocument } from './latex.js';

const thread = document.getElementById('thread');
const composer = document.getElementById('composer');
const input = document.getElementById('input');
const sendButton = composer.querySelector('button[type="submit"]');
const modeButtons = [...document.querySelectorAll('.mode')];
const codeModeToggle = document.getElementById('code-mode');
const codeLanguageSelect = document.getElementById('code-language');
const codeRow = document.querySelector('.code-controls');
const notesModeToggle = document.getElementById('notes-mode');
const notesFormatSelect = document.getElementById('notes-format');
const notesSubjectInput = document.getElementById('notes-subject');
// The two "we never run/compile it" honesty notes. setMode hides them with the
// sub-mode they belong to, so rewrite mode does not claim to write code.
const codeNote = document.getElementById('code-note');
const notesNote = document.getElementById('notes-note');

// MERGE NOTE: two independent attachment systems share this composer and both
// arrived using the ids `attach` / `file-input` / `attachments`. They are NOT
// the same feature and must not be collapsed into one:
//   * IMAGES (feat/vision) are downscaled in the browser and sent inline on
//     /api/chat as data URLs — the models look at them.
//   * DOCUMENTS (feat/files) are POSTed to /api/upload, extracted to text
//     server-side, and referenced from /api/chat by id.
// So the document side is consistently `doc*` here and in index.html.
const attachButton = document.getElementById('attach');
const fileInput = document.getElementById('file-input');
const attachmentBar = document.getElementById('attachments');
const attachError = document.getElementById('attach-error');
const docAttachButton = document.getElementById('attach-button');
const docFileInput = document.getElementById('doc-file-input');
const docBar = document.getElementById('file-attachments');
const docError = document.getElementById('file-attach-error');
const dropOverlay = document.getElementById('drop-overlay');
const webToggle = document.getElementById('web-toggle');
const webCheckbox = document.getElementById('web');
const screenToggle = document.getElementById('screen-toggle');
const screenCheckbox = document.getElementById('screen');
// SEAM (feat/synth): the judge-synthesis toggle. Same `dataset.enabled`
// handshake as screening/web — setMode stays the single writer.
const synthToggle = document.getElementById('synth-toggle');
const synthCheckbox = document.getElementById('synthesize');

// A council run is one fan-out to every agent, so let only one be in flight
// at a time — otherwise an impatient double-click burns free-tier quota and
// trips the server's rate limit. Image generation is rate-limited far harder
// server-side, so the same guard matters more there, not less.
let busy = false;
let mode = 'chat';
const PLACEHOLDERS = {
  chat: 'Ask something…',
  image: 'Describe an image… (or type /image … in either mode)',
  rewrite: 'Paste the prose to rewrite — or attach a file and add an instruction…',
  fast: 'Ask something — one model, no council…',
  // Sub-mode overrides, applied on top of `chat`.
  code: 'Describe the code you need…',
  notes: 'What notes do you need? Attach the source material first…',
};
let maxChars = { chat: 4000, image: 1000, rewrite: 4000, fast: 4000 };

// ---------------------------------------------------------------------------
// THE MODE MATRIX
// ---------------------------------------------------------------------------
//
// MERGE NOTE: this composer accreted one mode and one toggle per feature
// branch — Council/Image (feat/imagegen), the code checkbox (feat/code), image
// attach (feat/vision), document attach (feat/files), the web toggle
// (feat/web), notes (feat/notes), and rewrite + screening (feat/aidetect).
// Merging feat/notes and feat/aidetect together made the pile of conditionals
// in setMode genuinely hard to read, so the matrix is now DATA and setMode is
// the loop that applies it. Adding the next mode should mean adding a row
// here, not another `if` below.
//
// Two levels, deliberately:
//
//   * A UI MODE is one of the buttons at the top: chat | image | rewrite.
//   * Inside `chat` only, two SUB-MODES ride on checkboxes: code and notes.
//     They are mutually exclusive because the wire carries exactly ONE `mode`
//     per request — ticking either unticks the other.
//
// So the wire `mode` is: image (a different endpoint entirely), rewrite,
// code, notes, or plain chat. Screening (`screen: true`) is ORTHOGONAL to all
// of that: it is a flag, not a mode, and notes + screen is a legitimate run.
//
// Fields:
//   council      — runs a council fan-out (vs. the image generator).
//   controlsRow  — show the toggle row under the composer at all.
//   code / notes — offer that sub-mode checkbox (and its selects).
//   screen       — 'user'   the checkbox is the user's to tick
//                  'forced' the server screens regardless, so it is shown
//                           ticked and disabled rather than looking ignored
//                  'off'    not applicable in this mode
//   web          — offer the web-access toggle.
//   imageAttach  — offer the "attach an image for the models to look at"
//                  button. The image GENERATOR takes a prompt, not a picture,
//                  and rewrite rewrites prose, so it is chat-only.
//   docAttach    — offer the document-upload button. In rewrite mode the
//                  attached document IS the thing being rewritten.
//
// docAttach is `true` everywhere because that is what the code did before this
// refactor, not because image mode has a use for an uploaded .docx. Left
// as-is deliberately: changing it is a UX decision, not a merge decision.
//   synth        — SEAM (feat/synth): offer the judge-synthesis toggle. It is
//                  a flag like `screen`, not a mode, and it only means
//                  anything where a council actually ranks several answers —
//                  so it is off in image mode (different endpoint) and in fast
//                  mode (one answer, nothing to combine). The server 400s the
//                  fast+synthesize combination, so hiding it here and gating
//                  it in the request builder keeps the UI from ever sending a
//                  request it knows will be rejected.
const MODE_CONFIG = {
  chat: {
    council: true,
    controlsRow: true,
    code: true,
    notes: true,
    screen: 'user',
    synth: true,
    web: true,
    imageAttach: true,
    docAttach: true,
  },
  image: {
    council: false,
    controlsRow: false,
    code: false,
    notes: false,
    screen: 'off',
    synth: false,
    web: false,
    imageAttach: false,
    docAttach: true,
  },
  rewrite: {
    council: true,
    controlsRow: true,
    code: false,
    notes: false,
    screen: 'forced',
    synth: true,
    web: false,
    imageAttach: false,
    docAttach: true,
  },
  // SEAM (feat/synth). Fast mode is ONE model call: no fan-out, no scoring,
  // no synthesis, and no screening panel (the server rejects `screen: true`
  // here rather than ignoring it). Context still applies, so both attachment
  // buttons and the web toggle stay available.
  fast: {
    council: false,
    controlsRow: true,
    code: false,
    notes: false,
    screen: 'off',
    synth: false,
    web: true,
    imageAttach: true,
    docAttach: true,
  },
};

/** The modes that run a council fan-out (as opposed to the image generator). */
const COUNCIL_MODES = new Set(Object.keys(MODE_CONFIG).filter((m) => MODE_CONFIG[m].council));

function configFor(next) {
  return MODE_CONFIG[next] ?? MODE_CONFIG.chat;
}

/**
 * Which sub-mode is actually active, given the UI mode and the checkboxes.
 * The single source of truth for both setMode (affordances) and the request
 * builder (the wire `mode`), so the two can never disagree.
 */
function activeSubMode(next = mode) {
  const cfg = configFor(next);
  if (cfg.code && codeModeToggle?.checked) return 'code';
  if (cfg.notes && notesModeToggle?.checked) return 'notes';
  return null;
}

// The user's own screening choice, remembered while a mode forces the toggle
// on, so leaving that mode restores it rather than leaking the forced value.
let userWantsScreen = null;

const show = (el, visible) => { if (el) el.hidden = !visible; };
const enable = (el, on) => { if (el) el.disabled = !on; };

/**
 * The SINGLE writer for placeholder, maxLength and every mode affordance.
 * Nothing else in this file may set `.hidden` or `.disabled` on these
 * controls — if it did, two features would clobber each other exactly the way
 * they used to. Anything that changes what is available (the /api/config
 * fetch discovering that screening or web access exists) records the fact and
 * calls setMode(mode) to re-apply.
 */
function setMode(next) {
  mode = next;
  const cfg = configFor(next);

  for (const b of modeButtons) {
    const on = b.dataset.mode === next;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  }

  // Enforce the code/notes exclusion BEFORE reading it back, so the checkboxes
  // on screen match what would be sent. Deliberately NOT unticked when a mode
  // does not offer them: the boxes are hidden there anyway, and unticking
  // would silently lose the user's choice when they switch back to chat.
  // activeSubMode() gates on cfg, so a hidden tick can never reach the wire.
  if (codeModeToggle?.checked && notesModeToggle) notesModeToggle.checked = false;
  const sub = activeSubMode(next);

  input.placeholder = PLACEHOLDERS[sub] ?? PLACEHOLDERS[next] ?? PLACEHOLDERS.chat;
  input.maxLength = maxChars[next] ?? maxChars.chat;

  show(codeRow, cfg.controlsRow);

  // Code sub-mode: the checkbox, and the language picker it gates.
  show(codeModeToggle?.parentElement, cfg.code);
  show(codeLanguageSelect, cfg.code);
  show(codeNote, cfg.code);
  enable(codeLanguageSelect, sub === 'code');

  // Notes sub-mode: the checkbox, and the format/subject it gates.
  show(notesModeToggle?.parentElement, cfg.notes);
  show(notesFormatSelect, cfg.notes);
  show(notesSubjectInput, cfg.notes);
  show(notesNote, cfg.notes);
  enable(notesFormatSelect, sub === 'notes');
  enable(notesSubjectInput, sub === 'notes');

  // Screening. `dataset.enabled` is set only once /api/config confirms the
  // server has the feature, so an old server never shows a dead toggle.
  if (screenToggle && screenToggle.dataset.enabled === '1') {
    show(screenToggle, cfg.screen !== 'off');
    const forced = cfg.screen === 'forced';
    if (screenCheckbox) {
      screenCheckbox.disabled = forced;
      // Rewrite always screens server-side, so the box is shown ticked and
      // disabled rather than looking like an ignored choice. The user's own
      // chat-mode choice is stashed and restored on the way out, so passing
      // through rewrite mode does not silently switch screening on for chat.
      if (forced) {
        if (userWantsScreen === null) userWantsScreen = screenCheckbox.checked;
        screenCheckbox.checked = true;
      } else if (userWantsScreen !== null) {
        screenCheckbox.checked = userWantsScreen;
        userWantsScreen = null;
      }
    }
  } else {
    show(screenToggle, false);
  }

  // SEAM (feat/synth). Judge synthesis — same `dataset.enabled` handshake as
  // screening and web, and setMode remains the single writer.
  show(synthToggle, cfg.synth && synthToggle?.dataset.enabled === '1');

  // Web access — same `dataset.enabled` handshake.
  show(webToggle, cfg.web && webToggle?.dataset.enabled === '1');

  // Attachments.
  show(attachButton, cfg.imageAttach);
  // One-way hiding was a bug: a mode that does not take images hid the bar,
  // and nothing ever showed it again, so an image staged in chat → image →
  // chat was invisible while still being attached to the next question. The
  // bar's visibility is a pure function of the mode and whether anything is
  // staged, so state it that way. Found by e2e/ui.e2e.js.
  if (attachmentBar) attachmentBar.hidden = !cfg.imageAttach || staged.length === 0;
  show(docAttachButton, cfg.docAttach);
}

// The language picker is meaningless outside code mode, and the server rejects
// `language` without `mode: "code"` — so it stays in lockstep via setMode.
codeModeToggle?.addEventListener('change', () => setMode(mode));

// Same lockstep for notes: the server rejects notesFormat/notesSubject without
// mode: "notes", and ticking notes unticks code.
notesModeToggle?.addEventListener('change', () => {
  if (notesModeToggle.checked && codeModeToggle) codeModeToggle.checked = false;
  setMode(mode);
});

// A tick the user makes themselves is their real preference, so it replaces
// any value stashed while a mode was forcing the toggle.
screenCheckbox?.addEventListener('change', () => {
  if (!screenCheckbox.disabled) userWantsScreen = null;
});

for (const b of modeButtons) {
  b.addEventListener('click', () => {
    if (busy) return;
    setMode(b.dataset.mode);
    input.focus();
  });
}

// Image caps. Defaults mirror server/vision.js; /api/config overwrites them at
// boot so there is one source of truth and the browser rejects an oversized
// image before it is ever uploaded.
const limits = {
  maxImageEdge: 1024,
  maxImageBytes: 1_200_000,
  maxTotalImageBytes: 3_000_000,
  maxImages: 4,
  acceptedTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
};

/** Images staged for the NEXT message, already downscaled to data URLs. */
let staged = [];
let nextAttachmentId = 1;

// Files the server has accepted and extracted, as { id, name, kind, chars }.
// The bytes themselves never come back here — only an id and its metadata.
let attached = [];
// Document caps join the image caps in the same `limits` object above — the
// key names are disjoint and /api/config overwrites both at boot.
Object.assign(limits, { maxUploadFiles: 5, maxUploadBytes: 10 * 1024 * 1024, allowedExtensions: [] });

function setBusy(next) {
  busy = next;
  input.disabled = next;
  sendButton.disabled = next;
  for (const b of modeButtons) b.disabled = next;
  attachButton.disabled = next;
  docAttachButton.disabled = next;
  // The mode BUTTONS were locked during a run but the checkboxes that decide
  // what the in-flight request meant were not, so a user could untick "Notes"
  // while notes were being generated and watch a result arrive that the UI no
  // longer claimed to have asked for. Found by e2e/ui.e2e.js.
  for (const box of [codeModeToggle, notesModeToggle, screenCheckbox, webCheckbox, synthCheckbox]) {
    if (box) box.disabled = next || (box === screenCheckbox && configFor(mode).screen === 'forced');
  }
  // The pickers stay in setMode's hands; re-applying restores exactly the
  // enabled/disabled state the current mode calls for.
  if (!next) setMode(mode);
  if (!next) input.focus();
}

function formatBytes(bytes) {
  if (bytes >= 1_000_000) return `${Math.round(bytes / 100_000) / 10} MB`;
  return `${Math.round(bytes / 1000)} KB`;
}

function showAttachError(message) {
  attachError.textContent = message;
  attachError.hidden = false;
}

function clearAttachError() {
  attachError.textContent = '';
  attachError.hidden = true;
}

/** Decoded byte size of a data URL — the unit the server's caps are measured in. */
function dataUrlBytes(dataUrl) {
  const payload = dataUrl.slice(dataUrl.indexOf(',') + 1);
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((payload.length * 3) / 4) - padding);
}

/** Scale (w, h) down so the longest edge is at most maxEdge; never scales up. */
function fitWithin(width, height, maxEdge) {
  const longest = Math.max(width, height);
  if (longest <= maxEdge) return { width, height };
  const scale = maxEdge / longest;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * Downscale in the browser before uploading — the same thing FreeLLMAPI's own
 * Playground does, and for the same reason: a council run re-sends every image
 * to every panel member, base64 inflates it ~33%, and free-tier providers have
 * small request bodies and tight token budgets. A 1024px edge is plenty for a
 * model to read a screenshot.
 *
 * PNG/WebP get an alpha-preserving encode first; if that lands over the cap we
 * fall back to progressively cheaper JPEG, because a flattened screenshot
 * beats a rejected attachment.
 */
async function downscaleImage(file) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(`${file.name} could not be read as an image.`);
  }
  const { width, height } = fitWithin(bitmap.width, bitmap.height, limits.maxImageEdge);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('This browser could not process the image.');
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close?.();

  const type = (file.type || '').toLowerCase();
  const attempts =
    type === 'image/png' || type === 'image/webp'
      ? [['image/png', undefined], ['image/jpeg', 0.82], ['image/jpeg', 0.6]]
      : [['image/jpeg', 0.82], ['image/jpeg', 0.6]];

  for (const [mime, quality] of attempts) {
    const dataUrl = canvas.toDataURL(mime, quality);
    if (dataUrlBytes(dataUrl) <= limits.maxImageBytes) return dataUrl;
  }
  throw new Error(
    `${file.name} is still over ${formatBytes(limits.maxImageBytes)} after downscaling — try a smaller crop.`,
  );
}

function renderAttachments() {
  attachmentBar.replaceChildren();
  attachmentBar.hidden = staged.length === 0;
  for (const item of staged) {
    const wrap = document.createElement('div');
    wrap.className = 'thumb';
    const img = document.createElement('img');
    img.src = item.dataUrl;
    img.alt = item.name;
    img.title = `${item.name} — ${formatBytes(item.bytes)}`;
    wrap.appendChild(img);

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'remove';
    remove.textContent = '✕';
    remove.title = `Remove ${item.name}`;
    remove.setAttribute('aria-label', `Remove ${item.name}`);
    remove.addEventListener('click', () => {
      staged = staged.filter((s) => s.id !== item.id);
      clearAttachError();
      renderAttachments();
    });
    wrap.appendChild(remove);
    attachmentBar.appendChild(wrap);
  }
}

async function addFiles(files) {
  clearAttachError();
  for (const file of files) {
    if (!limits.acceptedTypes.includes((file.type || '').toLowerCase())) {
      showAttachError(`${file.name} is not a supported image (${limits.acceptedTypes.join(', ')}).`);
      continue;
    }
    if (staged.length >= limits.maxImages) {
      showAttachError(`At most ${limits.maxImages} images per message.`);
      break;
    }
    try {
      const dataUrl = await downscaleImage(file);
      const bytes = dataUrlBytes(dataUrl);
      const total = staged.reduce((sum, s) => sum + s.bytes, 0) + bytes;
      if (total > limits.maxTotalImageBytes) {
        showAttachError(
          `Adding ${file.name} would put this message over the ${formatBytes(limits.maxTotalImageBytes)} image limit.`,
        );
        continue;
      }
      staged.push({ id: nextAttachmentId++, name: file.name, dataUrl, bytes });
      renderAttachments();
    } catch (err) {
      showAttachError(err?.message ?? String(err));
    }
  }
  renderAttachments();
}

attachButton.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', async () => {
  await addFiles([...fileInput.files]);
  fileInput.value = ''; // so re-picking the same file fires `change` again
});

// Paste a screenshot straight into the composer.
window.addEventListener('paste', (e) => {
  if (busy) return;
  const files = [...(e.clipboardData?.files ?? [])];
  if (files.length > 0) {
    e.preventDefault();
    addFiles(files);
  }
});

function addMessage(text, who, images = []) {
  const el = document.createElement('div');
  el.className = `msg ${who}`;
  if (images.length > 0) {
    const strip = document.createElement('div');
    strip.className = 'msg-images';
    for (const src of images) {
      const img = document.createElement('img');
      img.src = src;
      img.alt = 'Attached image';
      strip.appendChild(img);
    }
    el.appendChild(strip);
  }
  if (text) {
    // Bot answers go through the LaTeX/code renderer (feat/files); the user's
    // own text is inserted as a plain text node either way.
    if (who === 'bot') {
      renderRichText(el, text);
      if (looksLikeLatex(text)) el.appendChild(buildTexDownload(text));
    } else {
      const body = document.createElement('span');
      body.textContent = text;
      el.appendChild(body);
    }
  }
  thread.appendChild(el);
  thread.scrollTop = thread.scrollHeight;
  return el;
}

function addVisionNote(evt) {
  const el = document.createElement('div');
  el.className = 'vision-note';
  const plural = evt.visionAgentCount === 1 ? '' : 's';
  const basis =
    evt.basis === 'override'
      ? 'from the VISION_MODELS list'
      : evt.basis === 'metadata'
        ? 'as declared by the router'
        : 'inferred from model names — the router does not advertise vision capability';
  el.textContent =
    `🖼 ${evt.visionAgentCount} of ${evt.totalAgentCount} council models can accept images, ` +
    `so only ${evt.visionAgentCount} agent${plural} will see this one (${basis}).` +
    (evt.catalogError ? ` Model catalog unavailable: ${evt.catalogError}.` : '');
  thread.appendChild(el);
  thread.scrollTop = thread.scrollHeight;
}

function addSplash(text) {
  const el = document.createElement('div');
  el.className = 'splash';
  el.innerHTML = `<span class="spinner"></span><span class="txt"></span>`;
  el.querySelector('.txt').textContent = text;
  thread.appendChild(el);
  thread.scrollTop = thread.scrollHeight;
  return el;
}

function addNote(text) {
  const el = document.createElement('div');
  el.className = 'thread-note';
  el.textContent = text;
  thread.appendChild(el);
  thread.scrollTop = thread.scrollHeight;
  return el;
}

function addAgentLog() {
  const el = document.createElement('div');
  el.className = 'agent-log';
  thread.appendChild(el);
  thread.scrollTop = thread.scrollHeight;
  return el;
}

function addRanking(result) {
  const details = document.createElement('details');
  details.className = 'ranking';
  const summary = document.createElement('summary');
  summary.textContent = `Scoring matrix — ${result.respondedCount}/${result.agentCount} agents responded, ranked anonymously`;
  details.appendChild(summary);

  const table = document.createElement('table');
  const critKeys = result.criteria.map((c) => c.key);
  table.innerHTML = `
    <thead>
      <tr>
        <th>Rank</th><th>Agent</th>
        ${critKeys.map((k) => `<th title="${escapeAttr(result.criteria.find((c) => c.key === k).describe)}">${k}</th>`).join('')}
        <th>Total</th>
      </tr>
    </thead>
    <tbody>
      ${result.matrix.map((m) => `
        <tr class="${m.rank === 1 ? 'winner' : ''}">
          <td>#${m.rank}</td>
          <td>Agent ${m.agentNumber}</td>
          ${critKeys.map((k) => `<td>${m.criteriaScores[k]}</td>`).join('')}
          <td><strong>${m.totalScore}</strong></td>
        </tr>
      `).join('')}
    </tbody>
  `;
  details.appendChild(table);
  thread.appendChild(details);
  thread.scrollTop = thread.scrollHeight;
}

// ---------------------------------------------------------------------------
// SEAM (feat/synth): judge synthesis + fast mode rendering.
// ---------------------------------------------------------------------------

/**
 * The text the user actually reads. The ONE place this rule lives on the
 * client, mirroring `finalContent` in server/index.js: a synthesis that was
 * kept supersedes the winner, a synthesis that fell back does not.
 */
function finalAnswer(result) {
  return result.synthesis?.used ? result.synthesis.content : result.winner.content;
}

/**
 * Says whether synthesis happened AND whether it helped — including, loudly,
 * when it did not, because "we spent an extra call and threw the result away"
 * is exactly the thing a user would otherwise never find out about.
 */
function addSynthesisReport(syn) {
  const details = document.createElement('details');
  details.className = 'ranking synthesis';

  const summary = document.createElement('summary');
  if (syn.used) {
    const better = syn.delta > 0 ? `scored ${syn.delta} higher than` : 'scored level with';
    summary.textContent =
      `⚗️ Synthesised from the top ${syn.sources.length} answers — ${better} the best single answer ` +
      `(${syn.synthesisScore} vs ${syn.winnerScore})`;
  } else if (syn.fallback?.reason === 'scored_worse') {
    summary.textContent =
      `⚗️ Synthesis was discarded — it scored ${syn.synthesisScore} against the winner's ${syn.winnerScore}, ` +
      'so you are reading the original best answer';
  } else if (syn.fallback?.reason === 'judge_failed') {
    summary.textContent = '⚗️ The judge could not answer — you are reading the original best answer';
  } else {
    summary.textContent = '⚗️ Synthesis was skipped — you are reading the original best answer';
  }
  details.appendChild(summary);

  const body = document.createElement('div');
  const rows = [
    `Judge model: ${syn.judgeModel}`,
    syn.sources.length
      ? `Combined, anonymously: ${syn.sources.map((s) => `${s.label} = Agent ${s.agentNumber} (rank #${s.rank}, ${s.score})`).join(' · ')}`
      : null,
    syn.fallback ? `Why the fallback fired: ${syn.fallback.detail}` : null,
    'Scored on exactly the criteria the panel was scored on — the same local heuristic, not a second opinion. ' +
      'It measures the shape of an answer, never whether it is correct.',
  ].filter(Boolean);
  // Built with textContent, not innerHTML: `fallback.detail` and the model id
  // are server-supplied strings and must never be parsed as markup.
  for (const r of rows) {
    const p = document.createElement('p');
    p.textContent = r;
    body.appendChild(p);
  }
  details.appendChild(body);

  thread.appendChild(details);
  thread.scrollTop = thread.scrollHeight;
}

/** Fast mode's stand-in for the scoring matrix: there deliberately isn't one. */
function addFastNote(result) {
  const bits = [`⚡ Fast mode — one model, no council, nothing ranked.`];
  if (result.routedVia) bits.push(`Routed via ${result.routedVia}.`);
  if (result.attemptedModels?.length > 1) {
    bits.push(`Asked for ${result.requestedModel}; this router fell back to ${result.attemptedModels.at(-1)}.`);
  }
  if (typeof result.latencyMs === 'number') bits.push(`${(result.latencyMs / 1000).toFixed(1)}s.`);
  addNote(bits.join(' '));
}

// feat/workspace: shows which files the answer was actually grounded in, and
// says so when the budget cut some out. A grounded answer that hides its
// sources is indistinguishable from a confident guess.
function addProvenance(meta) {
  const details = document.createElement('details');
  details.className = 'ranking provenance';
  const summary = document.createElement('summary');
  const bits = [];
  if (meta.workspace) {
    bits.push(`Read ${meta.workspace.files.length} file(s) from ${meta.workspace.name}`);
    if (meta.workspace.omittedFiles > 0) bits.push(`${meta.workspace.omittedFiles} more matched but did not fit`);
  }
  if (meta.skills?.length) bits.push(`${meta.skills.length} skill(s) applied`);
  summary.textContent = bits.join(' · ');
  details.appendChild(summary);

  const ul = document.createElement('ul');
  for (const f of meta.workspace?.files ?? []) {
    const li = document.createElement('li');
    li.textContent = `${f.path} (${f.chunks} excerpt${f.chunks === 1 ? '' : 's'})`;
    ul.appendChild(li);
  }
  for (const s of meta.skills ?? []) {
    const li = document.createElement('li');
    li.textContent = `skill: ${s.name}`;
    ul.appendChild(li);
  }
  details.appendChild(ul);
  thread.appendChild(details);
  thread.scrollTop = thread.scrollHeight;
}

function escapeAttr(s) {
  return String(s).replace(/"/g, '&quot;');
}

/* ------------------------------------------------- AI-writing screening */
//
// Everything below is built with DOM calls rather than innerHTML: the quoted
// contexts come straight out of a model's answer.
//
// The design rule here is that the NUMBER IS NEVER THE HEADLINE ON ITS OWN.
// A percentage with no explanation reads as a verdict, and this is a bundle of
// regexes and a compression ratio — so the band, the caveat and the list of
// phrases that actually tripped it are rendered alongside it, always.

/** A compact "N% — Band" pill plus the standing caveat. */
function screeningHeadline(screening) {
  const row = document.createElement('div');
  row.className = 'screen-headline';

  const pill = document.createElement('span');
  pill.className = 'screen-pill';
  pill.textContent = `${screening.humanConfidencePct}%`;
  pill.title = 'Human-writing confidence from this app\'s own heuristic.';
  row.appendChild(pill);

  const band = document.createElement('span');
  band.className = 'screen-band';
  band.textContent = `${screening.band} AI-signal`;
  row.appendChild(band);

  if (screening.needsReview) {
    const flag = document.createElement('span');
    flag.className = 'screen-review';
    flag.textContent = 'review recommended';
    flag.title = 'At least one exact, documented AI-writing marker was found, whatever the number says.';
    row.appendChild(flag);
  }
  return row;
}

const SCREEN_CAVEAT =
  'This is a heuristic, not a verdict: it counts documented formulaic phrasings and measures ' +
  'sentence rhythm. Formal, technical and non-native English writing score low for reasons that ' +
  'have nothing to do with who wrote them. It is not evidence of authorship, and it predicts ' +
  'nothing about what any other detection tool would say.';

function screeningCaveat() {
  const p = document.createElement('p');
  p.className = 'screen-caveat';
  p.textContent = SCREEN_CAVEAT;
  return p;
}

/** The list of specific phrases/patterns/metrics that fired — the useful part. */
function signalList(signals) {
  const ul = document.createElement('ul');
  ul.className = 'screen-signals';
  if (signals.length === 0) {
    const li = document.createElement('li');
    li.className = 'screen-none';
    li.textContent = 'Nothing on the checklist fired.';
    ul.appendChild(li);
    return ul;
  }
  for (const s of signals) {
    const li = document.createElement('li');
    const label = document.createElement('span');
    label.className = 'sig-label';
    label.textContent = s.count > 1 ? `${s.label} ×${s.count}` : s.label;
    li.appendChild(label);

    const stage = document.createElement('span');
    stage.className = 'sig-stage';
    stage.textContent = ` stage ${s.stage}`;
    li.appendChild(stage);

    for (const ctx of s.contexts.slice(0, 3)) {
      const q = document.createElement('div');
      q.className = 'sig-context';
      q.textContent = ctx;
      li.appendChild(q);
    }
    ul.appendChild(li);
  }
  return ul;
}

/** Screening of the winning answer, plus the per-agent column. */
function addScreening(screening) {
  const details = document.createElement('details');
  details.className = 'ranking screening';
  const summary = document.createElement('summary');
  summary.textContent =
    `Writing screen — ${screening.humanConfidencePct}% human-writing confidence ` +
    `(${screening.band} AI-signal, ${screening.signals.length} signal${screening.signals.length === 1 ? '' : 's'} fired)`;
  details.appendChild(summary);

  details.appendChild(screeningHeadline(screening));
  details.appendChild(screeningCaveat());
  details.appendChild(signalList(screening.signals));

  if (screening.panel?.length > 1) {
    const p = document.createElement('p');
    p.className = 'screen-panel';
    p.textContent =
      'Every panel answer, ranked: ' +
      screening.panel.map((a) => `#${a.rank} agent ${a.agentNumber} ${a.humanConfidencePct}%`).join(' · ');
    details.appendChild(p);
  }

  thread.appendChild(details);
  thread.scrollTop = thread.scrollHeight;
}

/** Rewrite mode's before/after, opened by default — it is the whole point. */
function addRewriteReport(rw) {
  const details = document.createElement('details');
  details.className = 'ranking rewrite-report';
  details.open = true;
  const summary = document.createElement('summary');
  const sign = rw.deltaPct > 0 ? '+' : '';
  summary.textContent =
    `Rewrite — ${rw.before.humanConfidencePct}% → ${rw.after.humanConfidencePct}% ` +
    `(${sign}${rw.deltaPct} on this app's own screen)`;
  details.appendChild(summary);

  const caveat = screeningCaveat();
  details.appendChild(caveat);

  if (rw.shortSample) {
    const note = document.createElement('p');
    note.className = 'screen-caveat';
    note.textContent =
      'The source was short, so the statistical stage declined to score it and these two numbers are ' +
      'mostly noise. The list of phrases below is still meaningful.';
    details.appendChild(note);
  }
  if (rw.truncated) {
    const note = document.createElement('p');
    note.className = 'screen-caveat';
    note.textContent = `Only the first ${rw.sourceChars.toLocaleString()} characters were rewritten.`;
    details.appendChild(note);
  }

  for (const [title, side] of [['Before', rw.before], ['After', rw.after]]) {
    const h = document.createElement('div');
    h.className = 'rewrite-side';
    h.textContent = `${title}: ${side.humanConfidencePct}% — ${side.band} AI-signal`;
    details.appendChild(h);
    details.appendChild(signalList(side.signals));
  }

  thread.appendChild(details);
  thread.scrollTop = thread.scrollHeight;
}

/** Pre-`status` provenance: what is about to be rewritten, and from where. */
function addRewriteSource(evt) {
  const bits = [
    evt.origin === 'attachments'
      ? `Rewriting ${evt.files?.join(', ') ?? 'the attached file(s)'}`
      : 'Rewriting the text you pasted',
    `${evt.chars.toLocaleString()} characters`,
  ];
  if (evt.truncated) bits.push(`truncated to the first ${evt.maxChars.toLocaleString()}`);
  if (evt.shortSample) bits.push('short sample — the before/after numbers will be noisy');
  addNote(`${bits.join(' · ')}.`);
}

function addImageCard(dataUrl, prompt, { mimeType = 'image/png', bytes = 0 } = {}) {
  const ext = (mimeType.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '');
  const meta = `${mimeType} · ${Math.round(bytes / 1024)} KB`;
  const card = document.createElement('div');
  card.className = 'image-card';

  const img = document.createElement('img');
  img.src = dataUrl;
  img.alt = prompt;
  img.loading = 'lazy';
  card.appendChild(img);

  const row = document.createElement('div');
  row.className = 'meta';
  const label = document.createElement('span');
  label.textContent = meta;
  const dl = document.createElement('a');
  dl.className = 'dl';
  dl.href = dataUrl;
  dl.download = `image-${Date.now()}.${ext}`;
  dl.textContent = 'Download';
  row.append(label, dl);
  card.appendChild(row);

  thread.appendChild(card);
  thread.scrollTop = thread.scrollHeight;
  return card;
}

/* ------------------------------------------------------------------ LaTeX */

/**
 * Renders an answer into `el`. Literal text goes in as text nodes, so
 * nothing a model writes can inject markup; only KaTeX's own output is ever
 * inserted as HTML, and only after KaTeX has parsed it.
 */
function renderRichText(el, text) {
  const katexReady = typeof window.katex !== 'undefined';
  for (const seg of splitMath(text)) {
    if (seg.type === 'code') {
      const pre = document.createElement('pre');
      pre.className = 'code-block';
      pre.textContent = codeBody(seg.value);
      el.appendChild(pre);
    } else if (seg.type === 'math' && katexReady) {
      const span = document.createElement('span');
      span.className = seg.display ? 'math-display' : 'math-inline';
      try {
        window.katex.render(seg.value, span, { displayMode: seg.display, throwOnError: false });
      } catch {
        span.textContent = seg.display ? `$$${seg.value}$$` : `$${seg.value}$`;
      }
      el.appendChild(span);
    } else if (seg.type === 'math') {
      // KaTeX failed to load (offline /vendor mount, blocked asset): show
      // the source rather than nothing.
      el.appendChild(document.createTextNode(seg.display ? `$$${seg.value}$$` : `$${seg.value}$`));
    } else {
      el.appendChild(document.createTextNode(seg.value));
    }
  }
}

function buildTexDownload(text) {
  const wrap = document.createElement('div');
  wrap.className = 'msg-actions';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'tex-download';
  button.textContent = '⬇ Download as .tex';
  button.title = 'LaTeX source only — this app does not compile PDFs.';
  button.addEventListener('click', () => {
    const blob = new Blob([toTexDocument(text)], { type: 'application/x-tex' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `council-answer-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.tex`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Revoke on the next tick so the download has definitely started.
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  wrap.appendChild(button);
  return wrap;
}

/* ------------------------------------------------------------------ notes */

// Where the vendored uninotes style is served from; /api/config confirms it.
let notesStyleUrl = '/notes/uninotes.sty';

/**
 * SEAM (feat/memory): this is now the shared download helper. The sidebar's
 * conversation export calls it through window.YanaDownload (exposed at the
 * bottom of this file) rather than adding a third copy — codeview.js has its
 * own for zips, and two was already one too many.
 */
function downloadBlob(content, name, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Notes mode: the server attaches a parsed document to the result (the same
 * pattern code mode uses). The notes body itself is rendered through the
 * shared rich-text renderer, so KaTeX handles any maths exactly as it does
 * everywhere else (public/latex.js) — nothing is reimplemented here.
 */
function renderNotesResult(el, notes) {
  const head = document.createElement('div');
  head.className = 'notes-head';
  const title = document.createElement('strong');
  title.textContent = notes.title || 'Study notes';
  head.appendChild(title);
  const meta = document.createElement('span');
  meta.className = 'notes-meta';
  const missing = (notes.sections ?? []).filter((sec) => !sec.present).map((sec) => sec.heading);
  meta.textContent =
    `${notes.format}${notes.subject ? ` · ${notes.subject}` : ''}` +
    (missing.length ? ` · missing: ${missing.join(', ')}` : ' · all required sections present') +
    (notes.lint && !notes.lint.clean ? ` · ${notes.lint.count} dash line(s) to reword` : '');
  head.appendChild(meta);
  el.appendChild(head);

  renderRichText(el, notes.body);

  const actions = document.createElement('div');
  actions.className = 'msg-actions';
  for (const file of notes.files ?? []) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'tex-download';
    button.textContent = `⬇ ${file.name}`;
    button.addEventListener('click', () => downloadBlob(file.content, file.name, file.mime));
    actions.appendChild(button);
  }
  const style = document.createElement('a');
  style.className = 'notes-style-link';
  style.href = notesStyleUrl;
  style.download = 'uninotes.sty';
  style.textContent = '⬇ uninotes.sty';
  style.title = 'The LaTeX style the .tex loads. This app does not compile PDFs — run pdflatex twice yourself.';
  actions.appendChild(style);
  el.appendChild(actions);
}

/* ------------------------------------------------------------ attachments */

function showDocError(message) {
  docError.textContent = message;
  docError.hidden = false;
}

function clearDocError() {
  docError.hidden = true;
  docError.textContent = '';
}

function formatDocBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function renderChips() {
  docBar.textContent = '';
  docBar.hidden = attached.length === 0;
  for (const file of attached) {
    const chip = document.createElement('span');
    chip.className = 'file-chip';

    const name = document.createElement('span');
    name.className = 'file-chip-name';
    name.textContent = file.name;
    name.title = `${file.name} — ${formatDocBytes(file.bytes)}, ${file.chars.toLocaleString()} characters extracted`;

    const meta = document.createElement('span');
    meta.className = 'file-chip-meta';
    meta.textContent = formatDocBytes(file.bytes);

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'file-chip-remove';
    remove.textContent = '×';
    remove.title = `Remove ${file.name}`;
    remove.setAttribute('aria-label', `Remove ${file.name}`);
    remove.addEventListener('click', () => detach(file.id));

    chip.append(name, meta, remove);
    docBar.appendChild(chip);
  }
}

function addPendingChip(count) {
  const chip = document.createElement('span');
  chip.className = 'file-chip pending';
  chip.textContent = `Uploading ${count} file${count === 1 ? '' : 's'}…`;
  docBar.hidden = false;
  docBar.appendChild(chip);
  return chip;
}

async function detach(id) {
  attached = attached.filter((f) => f.id !== id);
  renderChips();
  // Best-effort: the server sweeps it on TTL anyway.
  fetch(`/api/uploads/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => {});
}

async function uploadFiles(fileList) {
  const files = Array.from(fileList ?? []);
  if (files.length === 0) return;
  clearDocError();

  if (attached.length + files.length > limits.maxUploadFiles) {
    showDocError(
      `You can attach at most ${limits.maxUploadFiles} files to a question (${attached.length} already attached).`,
    );
    return;
  }
  const tooBig = files.find((f) => f.size > limits.maxUploadBytes);
  if (tooBig) {
    showDocError(`"${tooBig.name}" is ${formatDocBytes(tooBig.size)} — the limit is ${formatDocBytes(limits.maxUploadBytes)}.`);
    return;
  }

  const pending = addPendingChip(files.length);
  const body = new FormData();
  for (const file of files) body.append('files', file, file.name);

  try {
    const res = await fetch('/api/upload', { method: 'POST', body });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      showDocError(payload.message || `Upload failed (HTTP ${res.status}).`);
      return;
    }
    attached = attached.concat(payload.uploads ?? []);
  } catch (err) {
    showDocError(`Upload failed: ${err?.message ?? err}`);
  } finally {
    pending.remove();
    renderChips();
  }
}

docAttachButton.addEventListener('click', () => docFileInput.click());
docFileInput.addEventListener('change', async () => {
  await uploadFiles(docFileInput.files);
  docFileInput.value = '';
});

// Drag/drop over the whole page. dragenter/dragleave fire for every child
// element, so count depth rather than toggling on each event.
let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return;
  e.preventDefault();
  dragDepth += 1;
  dropOverlay.hidden = false;
});
window.addEventListener('dragover', (e) => {
  if (!Array.from(e.dataTransfer?.types ?? []).includes('Files')) return;
  e.preventDefault();
});
window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dropOverlay.hidden = true;
});
window.addEventListener('drop', async (e) => {
  if (!e.dataTransfer?.files?.length) return;
  e.preventDefault();
  dragDepth = 0;
  dropOverlay.hidden = true;
  if (busy) return;
  await uploadFiles(e.dataTransfer.files);
});

/**
 * The sources the council was actually given, numbered to match the
 * [Source N] citations in the answer above. Built with DOM calls rather than
 * innerHTML: every string here (titles, URLs) came off a third-party page.
 */
function addSources(evt) {
  const el = document.createElement('div');
  el.className = 'sources';

  const head = document.createElement('div');
  head.className = 'sources-head';
  head.textContent = evt.ok
    ? `Sources${evt.truncated ? ' (truncated to fit the context budget)' : ''}`
    : 'No web sources';
  el.appendChild(head);

  (evt.sources || []).forEach((src, i) => {
    const row = document.createElement('div');
    const num = document.createElement('span');
    num.className = 'src-num';
    num.textContent = `[${i + 1}] `;
    row.appendChild(num);

    const link = document.createElement('a');
    link.href = src.url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer nofollow';
    link.textContent = src.title || src.url;
    link.title = src.url;
    row.appendChild(link);

    if (src.truncated) {
      const note = document.createElement('span');
      note.className = 'src-note';
      note.textContent = ' — partially read';
      row.appendChild(note);
    }
    el.appendChild(row);
  });

  if (!evt.ok) {
    const note = document.createElement('div');
    note.className = 'src-note';
    note.textContent =
      evt.searchStatus === 'unavailable'
        ? 'Web search was unavailable, so this answer is unsourced.'
        : 'Nothing readable came back, so this answer is unsourced.';
    el.appendChild(note);
  }

  thread.appendChild(el);
  thread.scrollTop = thread.scrollHeight;
}

/* ------------------------------------------------------------------- chat */

composer.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (busy) return;
  const raw = input.value.trim();

  // Slash trigger works from either mode, so "/image a red fox" does the right
  // thing without hunting for the toggle first.
  const slash = /^\/(image|img|draw)\s+/i.exec(raw);
  const wantsImage = Boolean(slash) || mode === 'image';
  const text = slash ? raw.slice(slash[0].length).trim() : raw;

  // Staged images and uploaded documents are Council-mode affordances — the
  // image GENERATOR takes a prompt, not references — so both are ignored (and
  // left staged) when this turn is an image request.
  // Rewrite mode takes prose and documents, not pictures.
  const images = wantsImage || mode === 'rewrite' ? [] : staged.map((s) => s.dataUrl);
  const uploadIds = wantsImage ? [] : attached.map((f) => f.id);
  const sentNames = wantsImage ? [] : attached.map((f) => f.name);
  // An image or a document on its own is a legitimate council question; text
  // on its own always was. An image request always needs its prompt.
  if (!text && images.length === 0 && uploadIds.length === 0) return;

  input.value = '';
  if (!wantsImage) {
    staged = [];
    attached = [];
    renderAttachments();
    renderChips();
    clearAttachError();
    clearDocError();
  }
  addMessage(raw, 'user', images);
  if (sentNames.length > 0) addNote(`Attached: ${sentNames.join(', ')}`);
  setBusy(true);
  try {
    await (wantsImage ? runImage(text) : runChat(text, images, uploadIds));
  } catch (err) {
    addMessage(
      wantsImage
        ? `Couldn't generate that image: ${err?.message ?? err}`
        : `Couldn't reach the council: ${err?.message ?? err}`,
      'bot',
    );
  } finally {
    setBusy(false);
  }
});

async function runImage(prompt) {
  const splash = addSplash('Generating image… free image models are slow, this can take a while.');

  const res = await fetch('/api/image', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt }),
  });

  const body = await res.json().catch(() => ({}));

  if (!res.ok) {
    const retryAfter = res.headers.get('Retry-After');
    const detail =
      body.error === 'rate_limited' && retryAfter
        ? `Too many image requests — try again in ${retryAfter}s.`
        : body.message;
    splash.querySelector('.txt').textContent = detail || `Couldn't generate that image (HTTP ${res.status}).`;
    splash.querySelector('.spinner').style.display = 'none';
    return;
  }

  splash.remove();
  addImageCard(body.dataUrl, prompt, { mimeType: body.mimeType, bytes: body.bytes });
}

// MERGE NOTE: the request body follows the server's absent-key convention —
// only the keys this turn actually uses are sent.
async function runChat(message, images = [], uploadIds = []) {
  const splash = addSplash('Thinking…');
  let agentLog = null;
  // Held back until the answer is on screen, so the links read as citations
  // for the message above them rather than a banner nobody connects to it.
  let pendingSources = null;

  // Read here, not in the submit handler, so the toggle stays a one-line
  // concern of the request itself.
  // Web access is a Council-mode affordance, like code mode and attachments.
  // SEAM (feat/synth): fast mode takes context, so the web toggle applies
  // there too — MODE_CONFIG.web is the single source of truth for that.
  const useWeb = configFor(mode).web && Boolean(webCheckbox && webCheckbox.checked);
  // SEAM (feat/synth): gated on the same table entry that decides whether the
  // toggle is even visible, so the UI can never send a flag the server would
  // 400 (fast + synthesize).
  const useSynthesis = configFor(mode).synth && Boolean(synthCheckbox && synthCheckbox.checked);
  // Rewrite mode always screens server-side, so sending the flag there would
  // be noise; in chat mode it is the user's toggle.
  const useScreen = mode === 'chat' && Boolean(screenCheckbox && screenCheckbox.checked);
  // Read once, from the same helper setMode uses, so the affordances on screen
  // and the `mode` on the wire can never disagree.
  const subMode = activeSubMode();

  // SEAM (feat/memory): the sidebar owns which conversation is open and
  // creates one lazily on the first send. When memory is unavailable — no
  // sidebar, no SQLite, server said `enabled: false` — this resolves to null
  // and the request below is byte-identical to what it was before memory
  // existed: no conversationId key at all.
  let conversationId = null;
  try {
    conversationId = (await window.YanaSidebar?.ensureConversation?.(message)) ?? null;
  } catch {
    /* a storage failure must not cost the user their question */
  }

  const res = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message,
      ...(mode === 'rewrite' ? { mode: 'rewrite' } : {}),
      // SEAM (feat/synth)
      ...(mode === 'fast' ? { mode: 'fast' } : {}),
      ...(useSynthesis ? { synthesize: true } : {}),
      ...(subMode === 'code'
        ? { mode: 'code', ...(codeLanguageSelect.value ? { language: codeLanguageSelect.value } : {}) }
        : {}),
      ...(subMode === 'notes'
        ? {
            mode: 'notes',
            ...(notesFormatSelect?.value ? { notesFormat: notesFormatSelect.value } : {}),
            ...(notesSubjectInput?.value.trim() ? { notesSubject: notesSubjectInput.value.trim() } : {}),
          }
        : {}),
      // Orthogonal to `mode`: notes + screen, or code + screen, are both
      // legitimate runs and the server composes the criteria for them.
      ...(useScreen ? { screen: true } : {}),
      ...(images.length > 0 ? { images } : {}),
      ...(uploadIds.length > 0 ? { uploadIds } : {}),
      ...(useWeb ? { web: true } : {}),
      ...(conversationId ? { conversationId } : {}),
      // The workspace/skill picker lives entirely in workspaces.js and
      // contributes optional keys — nothing selected, nothing sent.
      ...(mode === 'chat' ? (window.YanaWorkspaces?.selection() ?? {}) : {}),
    }),
  });

  if (!res.ok || !res.body) {
    const body = await res.json().catch(() => ({}));
    const retryAfter = res.headers.get('Retry-After');
    const detail =
      res.status === 429 && retryAfter
        ? `Too many questions at once — try again in ${retryAfter}s.`
        : body.message;
    splash.querySelector('.txt').textContent = detail || `Something went wrong (HTTP ${res.status}).`;
    splash.querySelector('.spinner').style.display = 'none';
    // An expired/unknown attachment can never succeed on retry — clear the
    // stale chips so the next send isn't rejected for the same reason.
    if (body.error === 'unknown_upload') {
      attached = [];
      renderChips();
    }
    return;
  }

  // The question went through, so the chips have been consumed.
  attached = [];
  renderChips();

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    const events = buffer.split('\n\n');
    buffer = events.pop();

    for (const raw of events) {
      const line = raw.trim();
      if (!line.startsWith('data:')) continue;
      const payload = JSON.parse(line.slice(5).trim());
      handleEvent(payload);
    }
  }

  // SEAM (feat/memory): the turn is now on disk, so the sidebar refreshes —
  // this is what makes a new chat's auto-derived title appear.
  if (conversationId) window.YanaSidebar?.refresh?.();

  function handleEvent(evt) {
    if (evt.type === 'status') {
      splash.querySelector('.txt').textContent = evt.message;
    } else if (evt.type === 'vision') {
      addVisionNote(evt);
      thread.appendChild(splash); // keep the live splash at the bottom
    } else if (evt.type === 'attachments') {
      const cut = evt.files.filter((f) => f.truncated);
      if (cut.length > 0) {
        addNote(
          `Prompt budget is ${evt.budgetChars.toLocaleString()} characters, so ${cut
            .map((f) => `${f.name} (${f.includedChars.toLocaleString()} of ${f.chars.toLocaleString()} chars)`)
            .join(', ')} ${cut.length === 1 ? 'was' : 'were'} truncated. Ask about a narrower part for the full text.`,
        );
      }
      thread.appendChild(splash); // keep the live splash at the bottom
    } else if (evt.type === 'agent') {
      if (!agentLog) agentLog = addAgentLog();
      const chip = document.createElement('span');
      chip.className = `agent-chip ${evt.ok ? 'ok' : 'fail'}`;
      chip.textContent = `Agent ${evt.agentNumber} ${evt.ok ? '✓' : '✗'}`;
      agentLog.appendChild(chip);
      thread.scrollTop = thread.scrollHeight;
    } else if (evt.type === 'memory') {
      // Only worth saying when something was LEFT OUT — "the council can see
      // the last 6 of your 11 turns" is actionable; "it can see all of them"
      // is noise on every single message.
      if (evt.droppedTurns > 0) {
        addNote(
          `Memory: the council was given the last ${evt.includedTurns} of ${evt.turns} turns — ` +
            `${evt.droppedTurns} older one${evt.droppedTurns === 1 ? '' : 's'} did not fit the history budget.`,
        );
        thread.appendChild(splash); // keep the live splash at the bottom
      }
    } else if (evt.type === 'sources') {
      pendingSources = evt;
    } else if (evt.type === 'workspace') {
      addProvenance(evt);
      thread.appendChild(splash); // keep the live splash at the bottom
    } else if (evt.type === 'rewrite-source') {
      addRewriteSource(evt);
      thread.appendChild(splash); // keep the live splash at the bottom
    } else if (evt.type === 'result') {
      splash.remove();
      if (!evt.result.ok) {
        // SEAM (feat/synth): fast mode has no council to blame.
        const what = evt.result.council === false ? 'Fast mode failed' : 'Council failed';
        addMessage(`${what}: ${evt.result.error}`, 'bot');
        if (pendingSources) addSources(pendingSources);
        return;
      }
      // Code mode: the server attaches a parsed { prose, blocks } payload to
      // the result, so render files instead of one wall of markdown.
      if (evt.result.notes) {
        const el = addMessage('', 'bot');
        el.classList.add('notes-result');
        renderNotesResult(el, evt.result.notes);
        thread.scrollTop = thread.scrollHeight;
      } else if (evt.result.code && window.CouncilCode) {
        const el = addMessage('', 'bot');
        el.classList.add('code-result');
        window.CouncilCode.renderCodeResult(el, evt.result.code);
        thread.scrollTop = thread.scrollHeight;
      } else {
        // SEAM (feat/synth): the same rule the server uses — a synthesised
        // answer is what the user reads, otherwise the pick-best winner. The
        // notes/code branches above are already built from the same text
        // server-side, so only this branch needs to choose.
        addMessage(finalAnswer(evt.result), 'bot');
      }
      if (pendingSources) addSources(pendingSources);
      // Rewrite mode's before/after supersedes the plain screening card — it
      // contains the same "after" data plus the comparison.
      if (evt.result.rewrite) addRewriteReport(evt.result.rewrite);
      else if (evt.result.screening) addScreening(evt.result.screening);
      // SEAM (feat/synth): what the judge did, and whether it helped.
      if (evt.result.synthesis) addSynthesisReport(evt.result.synthesis);
      // A single-model answer was never ranked, so there is no matrix to show.
      if (evt.result.council === false) addFastNote(evt.result);
      else addRanking(evt.result);
    } else if (evt.type === 'error') {
      splash.querySelector('.txt').textContent = `Error: ${evt.message}`;
      splash.querySelector('.spinner').style.display = 'none';
    }
  }
}

// Boot check
fetch('/api/config').then((r) => r.json()).then((cfg) => {
  if (!cfg.configured) {
    addMessage(
      'Heads up: FreeLLMAPI is not configured yet (FREELLMAPI_BASE_URL / FREELLMAPI_API_KEY). See the README setup steps.',
      'bot',
    );
  } else {
    addMessage(
      `Council of ${cfg.agentCount} agents is ready. Ask anything — or switch to 🎨 Image (or type /image …) to generate a picture.`,
      'bot',
    );
  }
  if (cfg.maxMessageChars) maxChars.chat = maxChars.fast = cfg.maxMessageChars;
  if (cfg.maxImagePromptChars) maxChars.image = cfg.maxImagePromptChars;
  setMode(mode); // re-apply so the input picks up the server's real cap
  if (Array.isArray(cfg.notesFormats) && notesFormatSelect) {
    notesFormatSelect.innerHTML = '';
    for (const fmt of cfg.notesFormats) {
      const opt = document.createElement('option');
      opt.value = fmt.id;
      opt.textContent = fmt.label;
      if (fmt.id === cfg.defaultNotesFormat) opt.selected = true;
      notesFormatSelect.appendChild(opt);
    }
  }
  if (cfg.notesStyleUrl) notesStyleUrl = cfg.notesStyleUrl;
  if (Array.isArray(cfg.codeLanguages) && codeLanguageSelect) {
    window.CouncilCode?.setLanguageCatalog(cfg.codeLanguages);
    for (const lang of cfg.codeLanguages) {
      const opt = document.createElement('option');
      opt.value = lang.id;
      opt.textContent = lang.label;
      codeLanguageSelect.appendChild(opt);
    }
  }
  // (maxMessageChars is applied via maxChars/setMode above.)
  if (cfg.vision) {
    Object.assign(limits, cfg.vision);
    if (Array.isArray(cfg.vision.acceptedTypes)) {
      fileInput.accept = cfg.vision.acceptedTypes.join(',');
    }
  }
  if (cfg.maxUploadFiles) limits.maxUploadFiles = cfg.maxUploadFiles;
  if (cfg.maxUploadBytes) limits.maxUploadBytes = cfg.maxUploadBytes;
  if (Array.isArray(cfg.allowedExtensions)) {
    limits.allowedExtensions = cfg.allowedExtensions;
    docFileInput.accept = cfg.allowedExtensions.map((e) => `.${e}`).join(',');
  }
  // Only offer screening if the server has it. setMode is still the single
  // writer for the affordance — this only records that it exists.
  if (screenToggle && cfg.screening?.enabled) {
    screenToggle.dataset.enabled = '1';
    setMode(mode);
  }
  // SEAM (feat/synth). An older server that does not list `fast` among its
  // modes would 400 the request, so do not offer the button at all.
  if (Array.isArray(cfg.modes) && !cfg.modes.includes('fast')) {
    document.getElementById('mode-fast')?.remove();
  }
  // SEAM (feat/synth). Only offer synthesis if the server has it, and honour
  // the operator's global default as the checkbox's initial state so what the
  // box shows is what the request will actually do.
  if (synthToggle && cfg.synthesis?.enabled) {
    synthToggle.dataset.enabled = '1';
    if (synthCheckbox && cfg.synthesis.defaultOn) synthCheckbox.checked = true;
    if (cfg.synthesis.judgeModel) {
      synthToggle.title =
        `Judge: ${cfg.synthesis.judgeModel}. It reads the top ${cfg.synthesis.topN} answers anonymously and writes one ` +
        `combined answer — ${cfg.synthesis.extraModelCallsPerQuestion} extra model call per question. If the combined ` +
        'answer scores worse than the winner, the winner is kept.';
    }
    setMode(mode); // setMode is the single writer for the affordance
  }
  // Only offer the toggle if the server will honour it. When no search
  // provider is reachable it still has a job: pasted links are read.
  if (webToggle && cfg.webEnabled) {
    webToggle.dataset.enabled = '1';
    setMode(mode); // setMode is the single writer for the affordance
    if (cfg.webSearchProvider === 'none') {
      webToggle.title = 'No search provider is configured — pasting a link still reads that page.';
    }
  }
}).catch(() => {});

setMode('chat');

/* --------------------------------------------------------------- memory seam
 * SEAM (feat/memory). public/sidebar.js is a classic script (like settings.js)
 * and this is a module, so the two meet on `window` — the same arrangement
 * workspaces.js already uses. app.js keeps ownership of the thread DOM; the
 * sidebar only asks it to clear or to repaint a stored conversation.
 */
window.YanaDownload = downloadBlob;
window.YanaChat = {
  /** Empty the thread for a brand-new chat. */
  clear() {
    thread.innerHTML = '';
    staged = [];
    attached = [];
    renderAttachments();
    renderChips();
  },
  /** Repaint a stored conversation. Winners only — that is what was stored. */
  load(conversation) {
    thread.innerHTML = '';
    const runs = new Map((conversation.runs ?? []).map((r) => [r.turn, r]));
    for (const m of conversation.messages ?? []) {
      if (m.role === 'user') {
        addMessage(m.content, 'user');
        if (m.meta?.attachments?.length) addNote(`Attached: ${m.meta.attachments.join(', ')}`);
      } else {
        addMessage(m.content, 'bot');
        const run = runs.get(m.turn);
        if (run?.winnerAgent) {
          addNote(
            `Agent ${run.winnerAgent} won this turn, out of ${run.respondedCount} that answered.` +
              (run.failedCount ? ` ${run.failedCount} failed.` : ''),
          );
        }
      }
    }
    thread.scrollTop = thread.scrollHeight;
  },
  isBusy: () => busy,
  addNote,
};
