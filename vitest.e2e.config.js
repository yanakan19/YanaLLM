import { defineConfig } from 'vitest/config';

// The end-to-end suite is deliberately NOT part of `npm test`: it needs
// Chromium, and CI plus contributors without a browser must stay green.
export default defineConfig({
  test: {
    include: ['e2e/**/*.e2e.js'],
    // Real page loads and a real council fan-out are slower than unit tests.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // One browser and one app instance at a time: contexts cost real memory.
    fileParallelism: false,
  },
});
