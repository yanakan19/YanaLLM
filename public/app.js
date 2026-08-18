const thread = document.getElementById('thread');
const composer = document.getElementById('composer');
const input = document.getElementById('input');
const sendButton = composer.querySelector('button[type="submit"]');
const attachButton = document.getElementById('attach');
const fileInput = document.getElementById('file-input');
const attachmentBar = document.getElementById('attachments');
const attachError = document.getElementById('attach-error');

// A council run is one fan-out to every agent, so let only one be in flight
// at a time — otherwise an impatient double-click burns free-tier quota and
// trips the server's rate limit.
let busy = false;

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

composer.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (busy) return;
  const message = input.value.trim();
  const images = staged.map((s) => s.dataUrl);
  // An image on its own is a legitimate question; text on its own always was.
  if (!message && images.length === 0) return;

  input.value = '';
  staged = [];
  renderAttachments();
  clearAttachError();
  addMessage(message, 'user', images);
  setBusy(true);
  try {
    await runChat(message, images);
  } catch (err) {
    addMessage(`Couldn't reach the council: ${err?.message ?? err}`, 'bot');
  } finally {
    setBusy(false);
  }
});

async function runChat(message, images = []) {
  const splash = addSplash('Thinking…');
  let agentLog = null;

  const res = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(images.length > 0 ? { message, images } : { message }),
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
      addMessage(evt.result.winner.content, 'bot');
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
    addMessage(`Council of ${cfg.agentCount} agents is ready. Ask anything.`, 'bot');
  }
  if (cfg.maxMessageChars) input.maxLength = cfg.maxMessageChars;
  if (cfg.vision) {
    Object.assign(limits, cfg.vision);
    if (Array.isArray(cfg.vision.acceptedTypes)) {
      fileInput.accept = cfg.vision.acceptedTypes.join(',');
    }
  }
}).catch(() => {});
