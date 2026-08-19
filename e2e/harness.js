// Shared boot for the browser-driven end-to-end suite.
//
// Two servers come up:
//
//   1. A STUB FreeLLMAPI ROUTER. It answers GET /v1/models and POST
//      /v1/chat/completions, so the real council, the real scorer and the real
//      SSE endpoint all run — nothing about the server is mocked out. What the
//      "models" say is scripted, which is what makes an assertion about the
//      rendered result meaningful.
//   2. The REAL express app from server/index.js, pointed at that stub.
//
// Nothing here touches the network.

import http from 'node:http';

/** The winning answer used for the notes+screening case. */
export const NOTES_ANSWER = [
  '# Photosynthesis',
  '',
  '## Key Summary',
  '',
  'Photosynthesis converts light energy into chemical energy stored as glucose.',
  'The light-dependent reactions occur in the thylakoid membrane and produce ATP and NADPH.',
  '',
  '## Worked Examples Q&A',
  '',
  '**Q.** Where do the light-dependent reactions happen?',
  '',
  '**A.** In the thylakoid membranes of the chloroplast.',
  '',
  '## Revision Questions and Answers',
  '',
  '1. Name the two stages of photosynthesis. — Light-dependent reactions and the Calvin cycle.',
  '2. What gas is released? — Oxygen.',
].join('\n');

export const PLAIN_ANSWER =
  'The capital of France is Paris, which has been the seat of government since the tenth century.';

export async function startStubRouter({ answer = PLAIN_ANSWER } = {}) {
  const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url.startsWith('/v1/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(
        JSON.stringify({
          data: [
            { id: 'stub-model-a', available: true },
            { id: 'stub-model-b', available: true },
            { id: 'stub-model-c', available: true },
          ],
        }),
      );
    }
    if (req.method === 'POST' && req.url.startsWith('/v1/chat/completions')) {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      return req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: answer } }],
          }),
        );
      });
    }
    res.writeHead(404).end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

/**
 * Boots the real app against a stub router. Import of server/index.js is
 * deferred until after the env vars are set, because the module reads them at
 * import time.
 */
export async function startApp({ answer = PLAIN_ANSWER, env = {} } = {}) {
  const router = await startStubRouter({ answer });
  process.env.FREELLMAPI_BASE_URL = router.url;
  process.env.FREELLMAPI_API_KEY = 'stub-key';
  process.env.SEARCH_PROVIDER = 'none';
  // SEAM (feat/synth). The whole browser suite shares one server and one
  // client IP, so every `it` that submits the composer spends from the SAME
  // chat rate-limit bucket (default 10 per 60s). The suite was already at 9
  // sends — one test away from a 429 that surfaces not as a rate-limit
  // assertion but as an unrelated "the answer never rendered" timeout, which
  // is exactly how it showed up when this branch added more. Raised here
  // rather than per-test so the next feature branch does not rediscover it.
  // `env` still overrides, so a test that WANTS to hit the limit can.
  process.env.RATE_LIMIT_MAX = '1000';
  for (const [key, value] of Object.entries(env)) process.env[key] = value;

  const { app } = await import('../server/index.js');
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  return {
    base,
    router,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      await new Promise((resolve) => router.server.close(resolve));
    },
  };
}

/** Loads Chromium, or skips the suite with a clear message when it is absent. */
export async function launchChromium() {
  const { chromium } = await import('playwright-core');
  return chromium.launch({
    headless: true,
    args: process.env.WEB_BROWSER_NO_SANDBOX === 'true' ? ['--no-sandbox'] : [],
  });
}
