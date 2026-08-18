const thread = document.getElementById('thread');
const composer = document.getElementById('composer');
const input = document.getElementById('input');
const sendButton = composer.querySelector('button[type="submit"]');
const modeButtons = [...document.querySelectorAll('.mode')];
const codeModeToggle = document.getElementById('code-mode');
const codeLanguageSelect = document.getElementById('code-language');
const codeRow = document.querySelector('.code-controls');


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

function setBusy(next) {
  busy = next;
  input.disabled = next;
  sendButton.disabled = next;
  for (const b of modeButtons) b.disabled = next;
  if (!next) input.focus();
}

function addMessage(text, who) {
  const el = document.createElement('div');
  el.className = `msg ${who}`;
  el.textContent = text;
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
  if (!raw) return;

  // Slash trigger works from either mode, so "/image a red fox" does the right
  // thing without hunting for the toggle first.
  const slash = /^\/(image|img|draw)\s+/i.exec(raw);
  const wantsImage = Boolean(slash) || mode === 'image';
  const text = slash ? raw.slice(slash[0].length).trim() : raw;
  if (!text) return;

  input.value = '';
  addMessage(raw, 'user');
  setBusy(true);
  try {
    await (wantsImage ? runImage(text) : runChat(text));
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

async function runChat(message) {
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
}).catch(() => {});

setMode('chat');
