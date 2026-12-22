// Runs next to the mock stack (same machine as docker compose): npx playwright test
const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: '.',
  workers: 1,
  timeout: 120000,
  retries: 0,
  reporter: [['list'], ['json', { outputFile: 'results.json' }]],
  use: {
    baseURL: process.env.BASE_URL || 'http://127.0.0.1:3430',
    viewport: { width: 960, height: 600 },
    video: { mode: 'on', size: { width: 960, height: 600 } },
    trace: 'off',
  },
  outputDir: 'test-output',
});
