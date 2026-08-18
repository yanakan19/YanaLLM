/* Code-mode rendering: highlighted blocks, per-block copy, per-file download,
 * and "download all" as a zip.
 *
 * Highlighting is Prism, vendored under /vendor/prism (see
 * scripts/vendor-prism.mjs) — self-hosted, not a CDN, so the app still works
 * behind an egress policy and no third party executes in the user's browser.
 *
 * The zip writer below is hand-rolled and STORE-only (no compression, no
 * native binaries, no dependency). A council answer is a handful of small
 * text files; compressing them is not worth a deflate implementation.
 *
 * NOTE: nothing here runs the code. It is rendered, copied and downloaded.
 */
(function () {
  'use strict';

  // ---- zip (STORE method) -------------------------------------------------

  const CRC_TABLE = (function () {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i += 1) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  /** files: [{ name, content }] -> Blob (application/zip). */
  function makeZip(files) {
    const encoder = new TextEncoder();
    const chunks = [];
    const central = [];
    let offset = 0;

    const u16 = (v) => [v & 0xff, (v >>> 8) & 0xff];
    const u32 = (v) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff];

    for (const file of files) {
      const nameBytes = encoder.encode(file.name);
      const data = encoder.encode(file.content);
      const crc = crc32(data);

      // Fixed timestamp: reproducible zips, and the real mtime is meaningless
      // for text a model just produced.
      const dosTime = 0;
      const dosDate = 33; // 1980-01-01

      const local = [
        ...u32(0x04034b50),
        ...u16(20), // version needed
        ...u16(0x0800), // UTF-8 filename flag
        ...u16(0), // STORE
        ...u16(dosTime),
        ...u16(dosDate),
        ...u32(crc),
        ...u32(data.length),
        ...u32(data.length),
        ...u16(nameBytes.length),
        ...u16(0),
      ];
      chunks.push(new Uint8Array(local), nameBytes, data);

      central.push({
        nameBytes, crc, size: data.length, offset, dosTime, dosDate,
      });
      offset += local.length + nameBytes.length + data.length;
    }

    const centralChunks = [];
    let centralSize = 0;
    for (const e of central) {
      const header = [
        ...u32(0x02014b50),
        ...u16(20), ...u16(20),
        ...u16(0x0800),
        ...u16(0),
        ...u16(e.dosTime), ...u16(e.dosDate),
        ...u32(e.crc), ...u32(e.size), ...u32(e.size),
        ...u16(e.nameBytes.length),
        ...u16(0), ...u16(0), ...u16(0), ...u16(0),
        ...u32(0),
        ...u32(e.offset),
      ];
      centralChunks.push(new Uint8Array(header), e.nameBytes);
      centralSize += header.length + e.nameBytes.length;
    }

    const end = new Uint8Array([
      ...u32(0x06054b50),
      ...u16(0), ...u16(0),
      ...u16(central.length), ...u16(central.length),
      ...u32(centralSize), ...u32(offset),
      ...u16(0),
    ]);

    return new Blob([...chunks, ...centralChunks, end], { type: 'application/zip' });
  }

  function download(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  // ---- rendering ----------------------------------------------------------

  let languageCatalog = [];
  function setLanguageCatalog(list) {
    languageCatalog = Array.isArray(list) ? list : [];
  }

  function prismIdFor(languageId) {
    const entry = languageCatalog.find((l) => l.id === languageId);
    return entry ? entry.prism : null;
  }

  const loadedGrammars = new Set();

  /** Lazily pull in the Prism grammar for a language, once. */
  function ensureGrammar(prismId) {
    if (!prismId || loadedGrammars.has(prismId)) return Promise.resolve();
    if (window.Prism && window.Prism.languages[prismId]) {
      loadedGrammars.add(prismId);
      return Promise.resolve();
    }
    loadedGrammars.add(prismId);
    return new Promise((resolve) => {
      const s = document.createElement('script');
      s.src = `/vendor/prism/components/prism-${prismId}.min.js`;
      s.onload = () => resolve();
      s.onerror = () => resolve(); // highlighting is a nicety, never a blocker
      document.head.appendChild(s);
    });
  }

  function button(label, className, onClick) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = className;
    b.textContent = label;
    b.addEventListener('click', onClick);
    return b;
  }

  async function copyText(text, btn) {
    try {
      await navigator.clipboard.writeText(text);
      const old = btn.textContent;
      btn.textContent = 'Copied';
      setTimeout(() => { btn.textContent = old; }, 1200);
    } catch {
      btn.textContent = 'Copy failed';
    }
  }

  /**
   * Render a code-mode result into `container`.
   * `code` is the `result.code` payload the server attaches: { prose, blocks }.
   */
  function renderCodeResult(container, code) {
    const blocks = (code && code.blocks) || [];

    if (code && code.prose) {
      const p = document.createElement('div');
      p.className = 'code-prose';
      p.textContent = code.prose;
      container.appendChild(p);
    }

    if (blocks.length === 0) {
      const note = document.createElement('div');
      note.className = 'code-note';
      note.textContent = 'The winning answer contained no fenced code blocks.';
      container.appendChild(note);
      return;
    }

    if (blocks.length > 1) {
      const bar = document.createElement('div');
      bar.className = 'code-toolbar';
      const count = document.createElement('span');
      count.className = 'code-count';
      count.textContent = `${blocks.length} files`;
      bar.appendChild(count);
      bar.appendChild(
        button('Download all (.zip)', 'code-btn', () => {
          download(
            makeZip(blocks.map((b) => ({ name: b.fileName, content: b.code }))),
            'council-code.zip',
          );
        }),
      );
      container.appendChild(bar);
    }

    for (const block of blocks) {
      container.appendChild(renderBlock(block));
    }
  }

  function renderBlock(block) {
    const wrap = document.createElement('figure');
    wrap.className = 'code-block';

    const head = document.createElement('figcaption');
    head.className = 'code-head';

    const name = document.createElement('span');
    name.className = 'code-name';
    name.textContent = block.fileName;
    head.appendChild(name);

    const lang = document.createElement('span');
    lang.className = 'code-lang';
    lang.textContent = block.language || block.rawLanguage || 'text';
    head.appendChild(lang);

    if (block.unterminated) {
      const warn = document.createElement('span');
      warn.className = 'code-warn';
      warn.title = 'The answer ended without closing this code fence — it may be truncated.';
      warn.textContent = 'unterminated fence';
      head.appendChild(warn);
    }

    const actions = document.createElement('span');
    actions.className = 'code-actions';
    actions.appendChild(button('Copy', 'code-btn', (e) => copyText(block.code, e.currentTarget)));
    actions.appendChild(
      button('Download', 'code-btn', () => {
        download(new Blob([block.code], { type: 'text/plain;charset=utf-8' }), block.fileName);
      }),
    );
    head.appendChild(actions);
    wrap.appendChild(head);

    const pre = document.createElement('pre');
    const codeEl = document.createElement('code');
    codeEl.textContent = block.code; // textContent, never innerHTML
    const prismId = prismIdFor(block.language);
    if (prismId) {
      codeEl.className = `language-${prismId}`;
      ensureGrammar(prismId).then(() => {
        if (window.Prism && window.Prism.languages[prismId]) window.Prism.highlightElement(codeEl);
      });
    }
    pre.appendChild(codeEl);
    wrap.appendChild(pre);
    return wrap;
  }

  window.CouncilCode = { renderCodeResult, makeZip, download, setLanguageCatalog };
})();
