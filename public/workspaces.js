// Workspaces & skills panel.
//
// Kept in its own file, and reaching into app.js through exactly one global
// (window.YanaWorkspaces), because four sibling branches are editing app.js at
// the same time. The smaller the footprint there, the smaller the merge.

(() => {
  const panel = document.getElementById('ws-panel');
  if (!panel) return;

  const urlForm = document.getElementById('ws-form');
  const urlInput = document.getElementById('ws-url');
  const fileInput = document.getElementById('ws-file');
  const statusEl = document.getElementById('ws-status');
  const wsList = document.getElementById('ws-list');
  const skillList = document.getElementById('skill-list');
  const skillForm = document.getElementById('skill-form');
  const skillName = document.getElementById('skill-name');
  const skillDesc = document.getElementById('skill-desc');

  const selection = { workspaceId: null, skillIds: new Set() };
  let busy = false;

  function setStatus(text, kind = '') {
    statusEl.textContent = text || '';
    statusEl.className = `ws-status ${kind}`;
  }

  function setBusy(next, label) {
    busy = next;
    for (const el of panel.querySelectorAll('input, button')) el.disabled = next;
    if (next && label) setStatus(label, 'working');
  }

  async function readJson(res) {
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.message || `HTTP ${res.status}`);
    return body;
  }

  function renderWorkspaces(items) {
    wsList.textContent = '';
    if (items.length === 0) {
      wsList.innerHTML = '<li class="ws-empty">None yet.</li>';
      return;
    }
    for (const ws of items) {
      const li = document.createElement('li');
      const label = document.createElement('label');
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'ws-pick';
      radio.value = ws.id;
      radio.checked = selection.workspaceId === ws.id;
      radio.addEventListener('change', () => {
        selection.workspaceId = radio.checked ? ws.id : null;
      });
      label.appendChild(radio);
      // textContent, never innerHTML: a repo name comes from a URL the user
      // pasted, and a language list comes from file extensions in a cloned
      // third-party tree. Neither is trusted markup.
      const text = document.createElement('span');
      text.textContent = ` ${ws.name} — ${ws.fileCount} files (${ws.languages.slice(0, 4).join(', ')})`;
      label.appendChild(text);
      li.appendChild(label);

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'ws-del';
      del.textContent = '✕';
      del.title = 'Forget this workspace';
      del.addEventListener('click', async () => {
        await fetch(`/api/workspace/${encodeURIComponent(ws.id)}`, { method: 'DELETE' }).catch(() => {});
        if (selection.workspaceId === ws.id) selection.workspaceId = null;
        refresh();
      });
      li.appendChild(del);
      wsList.appendChild(li);
    }
  }

  function renderSkills(items) {
    skillList.textContent = '';
    if (items.length === 0) {
      skillList.innerHTML = '<li class="ws-empty">None yet.</li>';
      return;
    }
    for (const skill of items) {
      const li = document.createElement('li');
      const label = document.createElement('label');
      const box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = selection.skillIds.has(skill.id);
      box.addEventListener('change', () => {
        if (box.checked) selection.skillIds.add(skill.id);
        else selection.skillIds.delete(skill.id);
      });
      label.appendChild(box);
      const text = document.createElement('span');
      text.textContent = ` ${skill.name} — ${skill.description}`;
      label.appendChild(text);
      li.appendChild(label);
      skillList.appendChild(li);
    }
  }

  async function refresh() {
    try {
      const [w, s] = await Promise.all([
        fetch('/api/workspaces').then(readJson),
        fetch('/api/skills').then(readJson),
      ]);
      // Drop selections whose entry expired out of the registry, so a stale
      // radio can't send a workspaceId the server will 404 on.
      const liveWs = new Set(w.workspaces.map((x) => x.id));
      if (selection.workspaceId && !liveWs.has(selection.workspaceId)) selection.workspaceId = null;
      const liveSkills = new Set(s.skills.map((x) => x.id));
      for (const id of [...selection.skillIds]) if (!liveSkills.has(id)) selection.skillIds.delete(id);

      renderWorkspaces(w.workspaces);
      renderSkills(s.skills);
    } catch {
      /* the panel is optional; a failed refresh must not break chat */
    }
  }

  urlForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    const gitUrl = urlInput.value.trim();
    if (!gitUrl) return;
    setBusy(true, 'Indexing repo…');
    try {
      const body = await readJson(
        await fetch('/api/workspace', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ gitUrl }),
        }),
      );
      selection.workspaceId = body.workspace.id;
      urlInput.value = '';
      setStatus(`Indexed ${body.workspace.name}: ${body.workspace.fileCount} files.`, 'ok');
    } catch (err) {
      setStatus(err.message, 'err');
    } finally {
      setBusy(false);
      refresh();
    }
  });

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    if (!file || busy) return;
    setBusy(true, `Indexing ${file.name}…`);
    try {
      const body = await readJson(
        await fetch(`/api/workspace?name=${encodeURIComponent(file.name)}`, {
          method: 'POST',
          // Not application/json, which is what routes this to the raw-body
          // parser on the server instead of express.json().
          headers: { 'Content-Type': 'application/octet-stream' },
          body: file,
        }),
      );
      selection.workspaceId = body.workspace.id;
      setStatus(`Indexed ${body.workspace.name}: ${body.workspace.fileCount} files.`, 'ok');
    } catch (err) {
      setStatus(err.message, 'err');
    } finally {
      fileInput.value = '';
      setBusy(false);
      refresh();
    }
  });

  skillForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    const name = skillName.value.trim();
    const description = skillDesc.value.trim();
    if (!name || !description) return setStatus('A skill needs a name and a description.', 'err');
    if (!selection.workspaceId) return setStatus('Pick a workspace to distil the skill from.', 'err');
    setBusy(true, 'Distilling a skill — this runs one full council round…');
    try {
      const body = await readJson(
        await fetch('/api/skill', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name, description, workspaceId: selection.workspaceId }),
        }),
      );
      selection.skillIds.add(body.skill.id);
      skillName.value = '';
      skillDesc.value = '';
      setStatus(`Distilled skill "${body.skill.name}".`, 'ok');
    } catch (err) {
      setStatus(err.message, 'err');
    } finally {
      setBusy(false);
      refresh();
    }
  });

  // The single seam app.js consumes.
  window.YanaWorkspaces = {
    selection() {
      return {
        ...(selection.workspaceId ? { workspaceId: selection.workspaceId } : {}),
        ...(selection.skillIds.size > 0 ? { skillIds: [...selection.skillIds] } : {}),
      };
    },
    refresh,
  };

  refresh();
})();
