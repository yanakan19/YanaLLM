/* A stub of the app's API, used ONLY to look at the front end.
 *
 * Not a test double for the server's behaviour — it exists so a browser can be
 * pointed at the real public/ and driven through every mode and every mid-run
 * state without a FreeLLMAPI key or 28 live model calls. See tools/shots.mjs.
 */
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, '..', 'public');

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use(express.static(publicDir));
try {
  const katexDist = path.join(path.dirname(require.resolve('katex/package.json')), 'dist');
  app.use('/vendor/katex', express.static(katexDist));
} catch { /* math renders as source */ }

app.get('/api/config', (req, res) => {
  res.json({
    agentCount: 28,
    configured: true,
    maxMessageChars: 4000,
    maxImagePromptChars: 1000,
    codeLanguages: [
      { id: 'python', label: 'Python', prism: 'python' },
      { id: 'javascript', label: 'JavaScript', prism: 'javascript' },
      { id: 'rust', label: 'Rust', prism: 'rust' },
    ],
    notesFormats: [
      { id: 'markdown', label: 'Markdown' },
      { id: 'latex', label: 'LaTeX (uninotes)' },
    ],
    defaultNotesFormat: 'markdown',
    notesStyleUrl: '/notes/uninotes.sty',
    vision: {
      maxImageEdge: 1024,
      maxImageBytes: 1200000,
      maxTotalImageBytes: 3000000,
      maxImages: 4,
      acceptedTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    },
    maxUploadBytes: 10485760,
    maxUploadFiles: 5,
    allowedExtensions: ['pdf', 'docx', 'txt', 'md'],
    webEnabled: true,
    webSearchProvider: 'brave',
    workspacesEnabled: true,
    screening: { enabled: true },
  });
});

app.get('/api/workspaces', (req, res) =>
  res.json({
    workspaces: [
      { id: 'w1', name: 'yanakan19/YanaLLM', fileCount: 214, languages: ['js', 'css', 'html', 'md'] },
      { id: 'w2', name: 'notes-archive.zip', fileCount: 38, languages: ['md', 'tex'] },
    ],
  }));
app.get('/api/skills', (req, res) =>
  res.json({
    skills: [
      { id: 's1', name: 'Express route review', description: 'Check a route for validation and error handling gaps.' },
      { id: 's2', name: 'Lecture notes', description: 'Turn a transcript into revision notes with worked examples.' },
    ],
  }));

const CRITERIA = [
  { key: 'accuracy', describe: 'Is it factually right?' },
  { key: 'depth', describe: 'Does it go beyond the obvious?' },
  { key: 'clarity', describe: 'Can a reader follow it?' },
  { key: 'naturalness', describe: 'Does it read like a person wrote it?' },
];

function matrix(n) {
  return Array.from({ length: n }, (_, i) => ({
    rank: i + 1,
    agentNumber: ((i * 7) % 28) + 1,
    criteriaScores: Object.fromEntries(CRITERIA.map((c, j) => [c.key, 10 - i - (j % 2)])),
    totalScore: 40 - i * 3,
  }));
}

const SIGNALS = [
  { label: '"it\'s not just X, it\'s Y"', stage: 1, count: 2, contexts: ['It is not just faster, it is fundamentally different.', 'Not merely a tool, but a partner.'] },
  { label: 'em-dash density above baseline', stage: 2, count: 9, contexts: ['— and this matters — because the council'] },
  { label: 'low sentence-length variance', stage: 3, count: 1, contexts: ['σ = 3.1 words across 42 sentences'] },
];

const SCREENING = {
  humanConfidencePct: 61,
  band: 'Moderate',
  needsReview: true,
  signals: SIGNALS,
  panel: [
    { rank: 1, agentNumber: 8, humanConfidencePct: 61 },
    { rank: 2, agentNumber: 3, humanConfidencePct: 55 },
    { rank: 3, agentNumber: 19, humanConfidencePct: 48 },
  ],
};

const ANSWER =
  'The council converged on the same answer from three directions.\n\n' +
  'The decisive step is the change of variable $u = x^2 + 1$, which turns the integral into\n\n' +
  '$$\\int_{0}^{1} \\frac{2x}{x^2+1}\\,dx = \\ln 2$$\n\n' +
  'and the rest is bookkeeping. Here is the check, if you want one:\n\n' +
  '```python\nfrom math import log\nprint(abs(quad(lambda x: 2*x/(x*x+1), 0, 1)[0] - log(2)) < 1e-12)\n```\n\n' +
  'See [Source 1] for the standard treatment.';

app.post('/api/chat', (req, res) => {
  const mode = req.body?.mode ?? 'chat';
  const screen = Boolean(req.body?.screen) || mode === 'rewrite';
  const web = Boolean(req.body?.web);
  const stage = String(req.query.stage ?? 'full');

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.flushHeaders?.();
  const send = (o) => res.write(`data: ${JSON.stringify(o)}\n\n`);

  send({ type: 'status', message: 'Fanning out to 28 agents…' });
  if (req.body?.workspaceId) {
    send({
      type: 'workspace',
      workspace: {
        name: 'yanakan19/YanaLLM',
        files: [{ path: 'server/council.js', chunks: 3 }, { path: 'public/app.js', chunks: 2 }],
        omittedFiles: 4,
      },
      skills: [{ name: 'Express route review' }],
    });
  }
  if (mode === 'rewrite') {
    send({ type: 'rewrite-source', origin: 'paste', chars: 2841, truncated: false, shortSample: false });
  }
  for (let i = 1; i <= 22; i += 1) send({ type: 'agent', agentNumber: i, ok: i % 6 !== 0 });

  if (stage === 'agents') {
    // Leave the run mid-flight: splash still spinning, chips landing.
    send({ type: 'status', message: 'Scoring 22 answers anonymously against 4 criteria…' });
    return; // deliberately never ends
  }

  if (web) {
    send({
      type: 'sources',
      ok: true,
      truncated: true,
      sources: [
        { url: 'https://en.wikipedia.org/wiki/Natural_logarithm', title: 'Natural logarithm — Wikipedia' },
        { url: 'https://dlmf.nist.gov/4.2', title: 'DLMF 4.2 Logarithm', truncated: true },
      ],
    });
  }

  const result = {
    ok: true,
    agentCount: 28,
    respondedCount: 22,
    criteria: CRITERIA,
    matrix: matrix(8),
    winner: { content: ANSWER },
  };

  if (mode === 'code') {
    result.code = {
      prose: 'Two files. The parser is deliberately boring; the tests are where the interesting cases live.',
      blocks: [
        {
          fileName: 'parser.py',
          language: 'python',
          code: 'import re\n\nTOKEN = re.compile(r"[A-Za-z_][A-Za-z0-9_]*|\\d+")\n\n\ndef tokenize(src: str) -> list[str]:\n    """Split *src* into identifiers and integers."""\n    return TOKEN.findall(src)\n\n\nif __name__ == "__main__":\n    print(tokenize("alpha 42 beta_7"))\n',
        },
        {
          fileName: 'test_parser.py',
          language: 'python',
          unterminated: true,
          code: 'from parser import tokenize\n\n\ndef test_mixed():\n    assert tokenize("a 1 b") == ["a", "1", "b"]\n',
        },
      ],
    };
  }
  if (mode === 'notes') {
    result.notes = {
      title: 'Integration by substitution',
      format: 'markdown',
      subject: 'MATH1051',
      sections: [
        { heading: 'Definitions', present: true },
        { heading: 'Worked examples', present: true },
        { heading: 'Common mistakes', present: false },
      ],
      lint: { clean: false, count: 3 },
      body:
        '## Definitions\n\nA substitution replaces the variable of integration.\n\n' +
        '$$\\int f(g(x))g\'(x)\\,dx = \\int f(u)\\,du$$\n\n' +
        '## Worked examples\n\nTake $u = x^2+1$, so $du = 2x\\,dx$ and the integral collapses.\n\n' +
        '```text\nu = x^2 + 1\ndu = 2x dx\n```\n',
      files: [
        { name: 'notes.md', mime: 'text/markdown', content: '# notes' },
        { name: 'notes.tex', mime: 'application/x-tex', content: '\\documentclass{article}' },
      ],
    };
  }
  if (mode === 'rewrite') {
    result.rewrite = {
      deltaPct: 24,
      shortSample: false,
      truncated: true,
      sourceChars: 2841,
      before: { humanConfidencePct: 37, band: 'High', signals: SIGNALS },
      after: { humanConfidencePct: 61, band: 'Moderate', signals: [SIGNALS[2]] },
    };
  } else if (screen) {
    result.screening = SCREENING;
  }

  send({ type: 'result', result });
  res.end();
});

app.post('/api/image', (req, res) => {
  // A 2x2 red/black PNG, scaled up by the card — enough to prove the layout.
  const dataUrl =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAHUlEQVR42mP8z8BQz0AEYBxVSF+FAAOMHo0jUyEAeh4Hu1el5AwAAAAASUVORK5CYII=';
  res.json({ dataUrl, mimeType: 'image/png', bytes: 118 });
});

app.post('/api/upload', (req, res) =>
  res.json({ uploads: [{ id: 'u1', name: 'lecture-07.pdf', kind: 'pdf', bytes: 482113, chars: 18422 }] }));

const port = Number(process.env.PORT) || 4173;
app.listen(port, () => console.log(`stub on http://127.0.0.1:${port}`));
