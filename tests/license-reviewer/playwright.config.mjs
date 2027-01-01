import { defineConfig } from '@playwright/test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Both Chromium and Playwright's route.fetch must connect directly to the fixture.
process.env.NO_PROXY = '127.0.0.1';
process.env.no_proxy = '127.0.0.1';
// Omit Playwright's automatic DOM snapshot from failure reports.
process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1';

export default defineConfig({
  testDir: './scenarios',
  testMatch: '**/*.browser.mjs',
  outputDir: join(tmpdir(), `fluent-license-reviewer-results-${process.pid}`),
  reporter: 'list',
  preserveOutput: 'never',
  workers: 1,
  retries: 0,
  timeout: 35_000,
  expect: { timeout: 5_000 },
  use: {
    browserName: 'chromium',
    headless: true,
    launchOptions: { args: ['--no-proxy-server'] },
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
});
