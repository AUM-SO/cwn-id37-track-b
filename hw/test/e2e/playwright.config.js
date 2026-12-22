// Runs inside the multi-account container (Chromium in /ms-playwright) against the mock web on the host.
const { defineConfig } = require('@playwright/test');

module.exports = defineConfig({
  testDir: '.',
  workers: 1,
  timeout: 120000,
  retries: 0,
  reporter: [['list'], ['json', { outputFile: 'results.json' }]],
  use: {
    baseURL: process.env.BASE_URL || 'http://host.docker.internal:3430',
    viewport: { width: 960, height: 600 },
    video: { mode: 'on', size: { width: 960, height: 600 } },
    trace: 'off',
  },
  outputDir: 'test-output',
});
