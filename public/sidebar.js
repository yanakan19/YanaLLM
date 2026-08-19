/* Conversation sidebar (feat/memory).
 *
 * Its own classic script and its own global, exactly like settings.js and for
 * the same reason: several branches edit app.js at once, and a conversation
 * list has no business inside the chat controller. app.js owns the thread DOM;
 * this file owns which conversation is open and asks app.js (window.YanaChat)
 * to clear or repaint it.
 *
 * THE ONE SETTINGS SYSTEM. The "…" menu's Settings item opens the EXISTING
 * <dialog id="settings-dialog"> by clicking the existing #settings-open
 * button. There is no second settings implementation here, on purpose.
 */
(function () {
  'use strict';

  var root = document.getElementById('sidebar');
  if (!root) return;

  var listEl = document.getElementById('conv-list');
  var newButton = document.getElementById('conv-new');
  var toggleButton = document.getElementById('sidebar-toggle');
  var scrim = document.getElementById('sidebar-scrim');
  var accountMenuButton = document.getElementById('account-menu-button');
  var accountMenu = document.getElementById('account-menu');
  var settingsItem = document.getElementById('account-settings');
  var usageItem = document.getElementById('account-usage');
  var usageDialog = document.getElementById('usage-dialog');
  var usageBody = document.getElementById('usage-body');
  var storageNote = document.getElementById('sidebar-storage-note');

  var enabled = false; // server-side memory available?
  var persistent = false; // …and backed by a volume?
  var currentId = null;
  var conversations = [];
  var creating = null; // in-flight create, so a double send makes one chat

  function api(path, options) {
    return fetch(path, options).then(function (res) {
      if (res.status === 204) return null;
      return res.json().then(
        function (body) {
          if (!res.ok) throw new Error(body && body.message ? body.message : 'HTTP ' + res.status);
          return body;
        },
        function () {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          return null;
        },
      );
    });
  }

  /* ---------------------------------------------------------------- drawer */

  function openDrawer(open) {
    root.classList.toggle('open', open);
    if (scrim) scrim.hidden = !open;
    if (toggleButton) toggleButton.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
  // Only ever a drawer on a narrow screen; on a wide one the sidebar is a
  // permanent column and this class does nothing.
  if (toggleButton) {
    toggleButton.addEventListener('click', function () {
      openDrawer(!root.classList.contains('open'));
    });
  }
  if (scrim) scrim.addEventListener('click', function () { openDrawer(false); });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') { openDrawer(false); closeMenu(); }
  });
  var narrow = window.matchMedia ? window.matchMedia('(max-width: 860px)') : null;
  function autoClose() { if (narrow && narrow.matches) openDrawer(false); }

  /* ------------------------------------------------------------- rendering */

  function relative(ms) {
    var mins = Math.round((Date.now() - ms) / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return mins + 'm ago';
    if (mins < 60 * 24) return Math.round(mins / 60) + 'h ago';
    return Math.round(mins / 1440) + 'd ago';
  }

  function render() {
    listEl.innerHTML = '';
    if (!enabled) {
      var off = document.createElement('li');
      off.className = 'conv-empty';
      off.textContent = 'Conversation memory is unavailable on this server. Chat still works — nothing is saved.';
      listEl.appendChild(off);
      return;
    }
    if (conversations.length === 0) {
      var empty = document.createElement('li');
      empty.className = 'conv-empty';
      empty.textContent = 'No conversations yet.';
      listEl.appendChild(empty);
      return;
    }
    conversations.forEach(function (conv) {
      var li = document.createElement('li');
      li.className = 'conv-item' + (conv.id === currentId ? ' active' : '');
      li.dataset.id = conv.id;

      var open = document.createElement('button');
      open.type = 'button';
      open.className = 'conv-open';
      // textContent, never innerHTML: a title is the user's own words.
      var name = document.createElement('span');
      name.className = 'conv-title';
      name.textContent = conv.title || 'Untitled';
      var meta = document.createElement('span');
      meta.className = 'conv-meta';
      meta.textContent = (conv.messageCount || 0) + ' msg · ' + relative(conv.updatedAt);
      open.appendChild(name);
      open.appendChild(meta);
      open.addEventListener('click', function () { select(conv.id); });
      li.appendChild(open);

      var actions = document.createElement('div');
      actions.className = 'conv-actions';
      actions.appendChild(action('✏️', 'Rename', function () { rename(conv); }));
      actions.appendChild(action('⬇', 'Export as Markdown', function () { exportConv(conv, 'md'); }, 'md'));
      actions.appendChild(action('🗑', 'Delete', function () { remove(conv); }));
      li.appendChild(actions);
      listEl.appendChild(li);
    });
  }

  function action(glyph, label, onClick, extra) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'conv-action' + (extra ? ' conv-action-' + extra : '');
    b.title = label;
    b.setAttribute('aria-label', label);
    b.textContent = glyph;
    b.addEventListener('click', function (e) {
      e.stopPropagation();
      onClick();
    });
    return b;
  }

  /* --------------------------------------------------------------- actions */

  function refresh() {
    return api('/api/conversations')
      .then(function (body) {
        enabled = Boolean(body && body.enabled);
        persistent = Boolean(body && body.storage && body.storage.persistent);
        conversations = (body && body.conversations) || [];
        if (storageNote) {
          storageNote.textContent = !enabled
            ? 'Not saved on this server.'
            : persistent
              ? 'Saved — survives restarts.'
              : 'Saved in memory only — a restart clears these.';
        }
        render();
      })
      .catch(function () {
        enabled = false;
        render();
      });
  }

  function select(id) {
    if (window.YanaChat && window.YanaChat.isBusy && window.YanaChat.isBusy()) return;
    return api('/api/conversations/' + encodeURIComponent(id)).then(function (body) {
      currentId = id;
      if (window.YanaChat) window.YanaChat.load(body.conversation);
      render();
      autoClose();
    });
  }

  function startNew() {
    if (window.YanaChat && window.YanaChat.isBusy && window.YanaChat.isBusy()) return;
    // Deliberately does NOT create a row: an empty conversation the user never
    // sends anything into would litter the list. The row appears on the first
    // send, via ensureConversation below.
    currentId = null;
    if (window.YanaChat) window.YanaChat.clear();
    render();
    autoClose();
  }

  function rename(conv) {
    var next = window.prompt('Rename conversation', conv.title || '');
    if (next === null) return;
    if (!next.trim()) return;
    api('/api/conversations/' + encodeURIComponent(conv.id), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: next.trim() }),
    }).then(refresh);
  }

  function remove(conv) {
    if (!window.confirm('Delete “' + (conv.title || 'this conversation') + '”? This cannot be undone.')) return;
    api('/api/conversations/' + encodeURIComponent(conv.id), { method: 'DELETE' }).then(function () {
      if (currentId === conv.id) startNew();
      return refresh();
    });
  }

  /**
   * Export. The SERVER renders the file (server/conversationExport.js) so the
   * API and the browser can never disagree about the format; the download
   * itself reuses app.js's one download helper.
   */
  function exportConv(conv, format) {
    var url = '/api/conversations/' + encodeURIComponent(conv.id) + '/export?format=' + format;
    fetch(url)
      .then(function (res) { return res.text(); })
      .then(function (text) {
        var mime = format === 'json' ? 'application/json' : format === 'md' ? 'text/markdown' : 'text/plain';
        var name = (conv.title || 'conversation').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        var download = window.YanaDownload;
        if (download) download(text, (name || 'conversation') + '.' + format, mime + ';charset=utf-8');
      })
      .catch(function () {});
  }

  /* ------------------------------------------------------- account "3 dots" */

  function closeMenu() {
    if (accountMenu) accountMenu.hidden = true;
    if (accountMenuButton) accountMenuButton.setAttribute('aria-expanded', 'false');
  }
  if (accountMenuButton && accountMenu) {
    accountMenuButton.addEventListener('click', function (e) {
      e.stopPropagation();
      var open = accountMenu.hidden;
      accountMenu.hidden = !open;
      accountMenuButton.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    document.addEventListener('click', function (e) {
      if (accountMenu.hidden) return;
      if (!accountMenu.contains(e.target) && e.target !== accountMenuButton) closeMenu();
    });
  }
  if (settingsItem) {
    settingsItem.addEventListener('click', function () {
      closeMenu();
      // THE existing settings dialog. See the header comment.
      var opener = document.getElementById('settings-open');
      if (opener) opener.click();
    });
  }

  /* ------------------------------------------------------------------ usage */

  function row(label, value) {
    var tr = document.createElement('tr');
    var th = document.createElement('th');
    th.textContent = label;
    var td = document.createElement('td');
    td.textContent = value;
    tr.appendChild(th);
    tr.appendChild(td);
    return tr;
  }

  function renderUsage(u) {
    usageBody.innerHTML = '';

    var note = document.createElement('p');
    note.className = 'usage-note';
    // The honest boundary, stated first rather than buried: this app cannot
    // see the router's quotas, so it shows none.
    note.textContent = u.quotaNote || '';
    usageBody.appendChild(note);

    if (!u.enabled) {
      var off = document.createElement('p');
      off.className = 'usage-note';
      off.textContent = 'Nothing is recorded on this server, so there is nothing to report.';
      usageBody.appendChild(off);
      return;
    }

    var table = document.createElement('table');
    table.className = 'usage-table';
    table.appendChild(row('Conversations', u.conversations));
    table.appendChild(row('Council runs', u.runs));
    table.appendChild(row('Messages stored', u.messages));
    table.appendChild(row('Agent answers received', u.agentResponses));
    table.appendChild(row('Agent failures', u.agentFailures));
    table.appendChild(
      row('Storage', u.storage.persistent ? 'volume (survives restarts)' : u.storage.mode + ' (lost on restart)'),
    );
    usageBody.appendChild(table);

    var modes = Object.keys(u.modes || {});
    if (modes.length) {
      var h = document.createElement('h3');
      h.textContent = 'Modes used';
      usageBody.appendChild(h);
      var mt = document.createElement('table');
      mt.className = 'usage-table';
      modes.sort().forEach(function (m) { mt.appendChild(row(m, u.modes[m])); });
      usageBody.appendChild(mt);
    }

    var codes = Object.keys(u.failureCounts || {});
    if (codes.length) {
      var fh = document.createElement('h3');
      fh.textContent = 'Why agents failed';
      usageBody.appendChild(fh);
      var ft = document.createElement('table');
      ft.className = 'usage-table';
      codes.sort().forEach(function (c) { ft.appendChild(row(c, u.failureCounts[c])); });
      usageBody.appendChild(ft);
    }

    if ((u.agents || []).length) {
      var ah = document.createElement('h3');
      ah.textContent = 'Agents (answers ranked, and wins)';
      usageBody.appendChild(ah);
      var at = document.createElement('table');
      at.className = 'usage-table';
      u.agents.forEach(function (a) {
        at.appendChild(row('Agent ' + a.agentNumber, a.wins + ' win' + (a.wins === 1 ? '' : 's') + ' / ' + a.answered));
      });
      usageBody.appendChild(at);
    }
  }

  if (usageItem && usageDialog) {
    usageItem.addEventListener('click', function () {
      closeMenu();
      usageBody.textContent = 'Loading…';
      if (typeof usageDialog.showModal === 'function') usageDialog.showModal();
      else usageDialog.setAttribute('open', '');
      api('/api/usage').then(renderUsage, function () {
        usageBody.textContent = 'Usage could not be loaded.';
      });
    });
    usageDialog.addEventListener('click', function (e) {
      if (e.target === usageDialog) usageDialog.close();
    });
  }

  if (newButton) newButton.addEventListener('click', startNew);

  /* ---------------------------------------------------------------- exports */

  window.YanaSidebar = {
    /**
     * Called by app.js on every send. Returns the id to attach to the request,
     * creating a conversation on the FIRST send of a new chat — so a chat that
     * is never sent never becomes a row. Resolves to null when memory is
     * unavailable, which is what keeps the request identical to pre-memory.
     */
    ensureConversation: function () {
      if (!enabled) return Promise.resolve(null);
      if (currentId) return Promise.resolve(currentId);
      if (creating) return creating;
      creating = api('/api/conversations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
        .then(function (body) {
          currentId = body.conversation.id;
          creating = null;
          return currentId;
        })
        .catch(function () {
          creating = null;
          return null;
        });
      return creating;
    },
    refresh: refresh,
    select: select,
    newChat: startNew,
    current: function () { return currentId; },
    isEnabled: function () { return enabled; },
  };

  refresh();
})();
