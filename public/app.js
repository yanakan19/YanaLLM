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

// A council run is one fan-out to every agent, so let only one be in flight
// at a time — otherwise an impatient double-click burns free-tier quota and
// trips the server's rate limit. Image generation is rate-limited far harder
// server-side, so the same guard matters more there, not less.
let busy = false;
let mode = 'chat';
const PLACEHOLDERS = { chat: 'Ask something…', image: 'Describe an image… (or type /image … in either mode)' };
let maxChars = { chat: 4000, image: 1000 };

function setMode(next) {
  mode = next;
  for (const b of modeButtons) {
    const on = b.dataset.mode === next;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  }
  // MERGE NOTE: two independent mode systems land on the same input — the
  // Council/Image switch (feat/imagegen) and the Code-mode checkbox
  // (feat/code). setMode is the single writer for placeholder/maxLength so
  // they cannot clobber each other; code mode only exists inside Council mode,
  // so its row is hidden (and its flag ignored) while Image mode is selected.
  // Notes mode is the third mode sharing this composer (feat/notes). It is
  // mutually exclusive with code mode — the server takes ONE `mode` per
  // request — so ticking either one unticks the other, and setMode stays the
  // single writer for placeholder/maxLength/affordances.
  const codeOn = next === 'chat' && codeModeToggle?.checked;
  const notesOn = next === 'chat' && !codeOn && notesModeToggle?.checked;
  if (notesModeToggle && codeOn) notesModeToggle.checked = false;
  input.placeholder = codeOn
    ? 'Describe the code you need…'
    : notesOn
      ? 'What notes do you need? Attach the source material first…'
      : PLACEHOLDERS[next];
  input.maxLength = maxChars[next];
  if (codeRow) codeRow.hidden = next !== 'chat';
  // Attaching an image to look at only makes sense for the council; the image
  // generator takes a prompt.
  if (attachButton) attachButton.hidden = next !== 'chat';
  if (attachmentBar && next !== 'chat') attachmentBar.hidden = true;
  if (webToggle && webToggle.dataset.enabled === '1') webToggle.hidden = next !== 'chat';
  if (codeLanguageSelect) codeLanguageSelect.disabled = !codeOn;
  if (notesFormatSelect) notesFormatSelect.disabled = !notesOn;
  if (notesSubjectInput) notesSubjectInput.disabled = !notesOn;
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
  const images = wantsImage ? [] : staged.map((s) => s.dataUrl);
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
  const useWeb = mode === 'chat' && Boolean(webCheckbox && webCheckbox.checked);

  const res = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message,
      ...(mode === 'chat' && codeModeToggle?.checked
        ? { mode: 'code', ...(codeLanguageSelect.value ? { language: codeLanguageSelect.value } : {}) }
        : {}),
      ...(mode === 'chat' && !codeModeToggle?.checked && notesModeToggle?.checked
        ? {
            mode: 'notes',
            ...(notesFormatSelect?.value ? { notesFormat: notesFormatSelect.value } : {}),
            ...(notesSubjectInput?.value.trim() ? { notesSubject: notesSubjectInput.value.trim() } : {}),
          }
        : {}),
      ...(images.length > 0 ? { images } : {}),
      ...(uploadIds.length > 0 ? { uploadIds } : {}),
      ...(useWeb ? { web: true } : {}),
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
    } else if (evt.type === 'sources') {
      pendingSources = evt;
    } else if (evt.type === 'workspace') {
      addProvenance(evt);
      thread.appendChild(splash); // keep the live splash at the bottom
    } else if (evt.type === 'result') {
      splash.remove();
      if (!evt.result.ok) {
        addMessage(`Council failed: ${evt.result.error}`, 'bot');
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
        addMessage(evt.result.winner.content, 'bot');
      }
      if (pendingSources) addSources(pendingSources);
      addRanking(evt.result);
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
  if (cfg.maxMessageChars) maxChars.chat = cfg.maxMessageChars;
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
  // Only offer the toggle if the server will honour it. When no search
  // provider is reachable it still has a job: pasted links are read.
  if (webToggle && cfg.webEnabled) {
    webToggle.dataset.enabled = '1';
    webToggle.hidden = mode !== 'chat';
    if (cfg.webSearchProvider === 'none') {
      webToggle.title = 'No search provider is configured — pasting a link still reads that page.';
    }
  }
}).catch(() => {});

setMode('chat');
