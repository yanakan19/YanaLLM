const thread = document.getElementById('thread');
const composer = document.getElementById('composer');
const input = document.getElementById('input');
const sendButton = composer.querySelector('button[type="submit"]');
const modeButtons = [...document.querySelectorAll('.mode')];
const codeModeToggle = document.getElementById('code-mode');
const codeLanguageSelect = document.getElementById('code-language');
const codeRow = document.querySelector('.code-controls');
const attachButton = document.getElementById('attach');
const fileInput = document.getElementById('file-input');
const attachmentBar = document.getElementById('attachments');
const attachError = document.getElementById('attach-error');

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
  const codeOn = next === 'chat' && codeModeToggle?.checked;
  input.placeholder = codeOn ? 'Describe the code you need…' : PLACEHOLDERS[next];
  input.maxLength = maxChars[next];
  if (codeRow) codeRow.hidden = next !== 'chat';
  // Attaching an image to look at only makes sense for the council; the image
  // generator takes a prompt.
  if (attachButton) attachButton.hidden = next !== 'chat';
  if (attachmentBar && next !== 'chat') attachmentBar.hidden = true;
  if (codeLanguageSelect) codeLanguageSelect.disabled = !codeOn;
}

// The language picker is meaningless outside code mode, and the server rejects
// `language` without `mode: "code"` — so it stays in lockstep via setMode.
codeModeToggle?.addEventListener('change', () => setMode(mode));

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

function setBusy(next) {
  busy = next;
  input.disabled = next;
  sendButton.disabled = next;
  for (const b of modeButtons) b.disabled = next;
  attachButton.disabled = next;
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
    const body = document.createElement('span');
    body.textContent = text;
    el.appendChild(body);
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

composer.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (busy) return;
  const raw = input.value.trim();

  // Slash trigger works from either mode, so "/image a red fox" does the right
  // thing without hunting for the toggle first.
  const slash = /^\/(image|img|draw)\s+/i.exec(raw);
  const wantsImage = Boolean(slash) || mode === 'image';
  const text = slash ? raw.slice(slash[0].length).trim() : raw;

  // Staged images are a Council-mode affordance — the image GENERATOR takes a
  // prompt, not a reference picture — so they are ignored (and left staged)
  // when this turn is an image request.
  const images = wantsImage ? [] : staged.map((s) => s.dataUrl);
  // An image on its own is a legitimate council question; text on its own
  // always was. An image request always needs its prompt.
  if (!text && images.length === 0) return;

  input.value = '';
  if (!wantsImage) {
    staged = [];
    renderAttachments();
    clearAttachError();
  }
  addMessage(raw, 'user', images);
  setBusy(true);
  try {
    await (wantsImage ? runImage(text) : runChat(text, images));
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
async function runChat(message, images = []) {
  const splash = addSplash('Thinking…');
  let agentLog = null;

  const res = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message,
      ...(mode === 'chat' && codeModeToggle?.checked
        ? { mode: 'code', ...(codeLanguageSelect.value ? { language: codeLanguageSelect.value } : {}) }
        : {}),
      ...(images.length > 0 ? { images } : {}),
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
    return;
  }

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
    } else if (evt.type === 'agent') {
      if (!agentLog) agentLog = addAgentLog();
      const chip = document.createElement('span');
      chip.className = `agent-chip ${evt.ok ? 'ok' : 'fail'}`;
      chip.textContent = `Agent ${evt.agentNumber} ${evt.ok ? '✓' : '✗'}`;
      agentLog.appendChild(chip);
      thread.scrollTop = thread.scrollHeight;
    } else if (evt.type === 'result') {
      splash.remove();
      if (!evt.result.ok) {
        addMessage(`Council failed: ${evt.result.error}`, 'bot');
        return;
      }
      // Code mode: the server attaches a parsed { prose, blocks } payload to
      // the result, so render files instead of one wall of markdown.
      if (evt.result.code && window.CouncilCode) {
        const el = addMessage('', 'bot');
        el.classList.add('code-result');
        window.CouncilCode.renderCodeResult(el, evt.result.code);
        thread.scrollTop = thread.scrollHeight;
      } else {
        addMessage(evt.result.winner.content, 'bot');
      }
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
}).catch(() => {});

setMode('chat');
