import { splitMath, codeBody, looksLikeLatex, toTexDocument } from './latex.js';

const thread = document.getElementById('thread');
const composer = document.getElementById('composer');
const input = document.getElementById('input');
const sendButton = composer.querySelector('button[type="submit"]');
const attachButton = document.getElementById('attach-button');
const fileInput = document.getElementById('file-input');
const attachmentsBar = document.getElementById('attachments');
const attachError = document.getElementById('attach-error');
const dropOverlay = document.getElementById('drop-overlay');

// A council run is one fan-out to every agent, so let only one be in flight
// at a time — otherwise an impatient double-click burns free-tier quota and
// trips the server's rate limit.
let busy = false;

// Files the server has accepted and extracted, as { id, name, kind, chars }.
// The bytes themselves never come back here — only an id and its metadata.
let attached = [];
let limits = { maxUploadFiles: 5, maxUploadBytes: 10 * 1024 * 1024, allowedExtensions: [] };

function setBusy(next) {
  busy = next;
  input.disabled = next;
  sendButton.disabled = next;
  attachButton.disabled = next;
  if (!next) input.focus();
}

function addMessage(text, who) {
  const el = document.createElement('div');
  el.className = `msg ${who}`;
  if (who === 'bot') {
    renderRichText(el, text);
    if (looksLikeLatex(text)) el.appendChild(buildTexDownload(text));
  } else {
    el.textContent = text;
  }
  thread.appendChild(el);
  thread.scrollTop = thread.scrollHeight;
  return el;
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

function escapeAttr(s) {
  return String(s).replace(/"/g, '&quot;');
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

/* ------------------------------------------------------------ attachments */

function showAttachError(message) {
  attachError.textContent = message;
  attachError.hidden = false;
}

function clearAttachError() {
  attachError.hidden = true;
  attachError.textContent = '';
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

function renderChips() {
  attachmentsBar.textContent = '';
  attachmentsBar.hidden = attached.length === 0;
  for (const file of attached) {
    const chip = document.createElement('span');
    chip.className = 'file-chip';

    const name = document.createElement('span');
    name.className = 'file-chip-name';
    name.textContent = file.name;
    name.title = `${file.name} — ${formatBytes(file.bytes)}, ${file.chars.toLocaleString()} characters extracted`;

    const meta = document.createElement('span');
    meta.className = 'file-chip-meta';
    meta.textContent = formatBytes(file.bytes);

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'file-chip-remove';
    remove.textContent = '×';
    remove.title = `Remove ${file.name}`;
    remove.setAttribute('aria-label', `Remove ${file.name}`);
    remove.addEventListener('click', () => detach(file.id));

    chip.append(name, meta, remove);
    attachmentsBar.appendChild(chip);
  }
}

function addPendingChip(count) {
  const chip = document.createElement('span');
  chip.className = 'file-chip pending';
  chip.textContent = `Uploading ${count} file${count === 1 ? '' : 's'}…`;
  attachmentsBar.hidden = false;
  attachmentsBar.appendChild(chip);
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
  clearAttachError();

  if (attached.length + files.length > limits.maxUploadFiles) {
    showAttachError(
      `You can attach at most ${limits.maxUploadFiles} files to a question (${attached.length} already attached).`,
    );
    return;
  }
  const tooBig = files.find((f) => f.size > limits.maxUploadBytes);
  if (tooBig) {
    showAttachError(`"${tooBig.name}" is ${formatBytes(tooBig.size)} — the limit is ${formatBytes(limits.maxUploadBytes)}.`);
    return;
  }

  const pending = addPendingChip(files.length);
  const body = new FormData();
  for (const file of files) body.append('files', file, file.name);

  try {
    const res = await fetch('/api/upload', { method: 'POST', body });
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      showAttachError(payload.message || `Upload failed (HTTP ${res.status}).`);
      return;
    }
    attached = attached.concat(payload.uploads ?? []);
  } catch (err) {
    showAttachError(`Upload failed: ${err?.message ?? err}`);
  } finally {
    pending.remove();
    renderChips();
  }
}

attachButton.addEventListener('click', () => fileInput.click());
fileInput.addEventListener('change', async () => {
  await uploadFiles(fileInput.files);
  fileInput.value = '';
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

/* ------------------------------------------------------------------- chat */

composer.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (busy) return;
  const message = input.value.trim();
  if (!message) return;
  const uploadIds = attached.map((f) => f.id);
  const sentNames = attached.map((f) => f.name);
  input.value = '';
  addMessage(message, 'user');
  if (sentNames.length > 0) addNote(`Attached: ${sentNames.join(', ')}`);
  setBusy(true);
  try {
    await runChat(message, uploadIds);
  } catch (err) {
    addMessage(`Couldn't reach the council: ${err?.message ?? err}`, 'bot');
  } finally {
    setBusy(false);
  }
});

async function runChat(message, uploadIds) {
  const splash = addSplash('Thinking…');
  let agentLog = null;

  const res = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, uploadIds }),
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
    } else if (evt.type === 'attachments') {
      const cut = evt.files.filter((f) => f.truncated);
      if (cut.length > 0) {
        addNote(
          `Prompt budget is ${evt.budgetChars.toLocaleString()} characters, so ${cut
            .map((f) => `${f.name} (${f.includedChars.toLocaleString()} of ${f.chars.toLocaleString()} chars)`)
            .join(', ')} ${cut.length === 1 ? 'was' : 'were'} truncated. Ask about a narrower part for the full text.`,
        );
      }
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
  if (cfg.maxUploadFiles) limits.maxUploadFiles = cfg.maxUploadFiles;
  if (cfg.maxUploadBytes) limits.maxUploadBytes = cfg.maxUploadBytes;
  if (Array.isArray(cfg.allowedExtensions)) {
    limits.allowedExtensions = cfg.allowedExtensions;
    fileInput.accept = cfg.allowedExtensions.map((e) => `.${e}`).join(',');
  }
}).catch(() => {});
