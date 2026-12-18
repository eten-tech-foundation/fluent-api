import { test as base, expect } from '@playwright/test';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

import { responseGate } from './response-gate.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const assets = new URL(
  '../../src/domains/bible-provider-resources/classification/assets/',
  import.meta.url
);
const getRoutes = new Set([
  '/',
  '/api/setup',
  '/api/review',
  ...(await readdir(assets)).filter((name) => /\.(?:css|js)$/.test(name)).map((name) => `/${name}`),
]);
const postRoutes = new Set([
  '/api/inspect',
  '/api/setup',
  '/api/preview',
  '/api/review/draft',
  '/api/ai/estimate',
]);
const itemRoute =
  /^\/api\/(?:review\/[a-f0-9]{64}|(?:operations|changes)\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/;

function allowed(method, target, origin) {
  if (target.origin !== origin) return false;
  if (method === 'GET') return getRoutes.has(target.pathname) || itemRoute.test(target.pathname);
  // The real database test route bypasses injected adapters. Never forward it.
  return method === 'POST' && postRoutes.has(target.pathname);
}

export const test = base.extend({
  settingsSources: [false, { option: true }],
  navigationRows: [false, { option: true }],
  reviewer: async ({ browser, settingsSources, navigationRows }, use, testInfo) => {
    const directory = await mkdtemp(join(tmpdir(), 'fluent-license-reviewer-'));
    const events = [];
    const unexpected = [];
    const gates = [];
    const record = (event) => {
      events.push(event);
      if (events.length > 30) events.shift();
    };
    const child = fork(
      new URL('./server.mjs', import.meta.url),
      [
        directory,
        ...(settingsSources ? ['settings'] : []),
        ...(navigationRows ? ['navigation'] : []),
      ],
      {
        cwd: root,
        env: { NODE_ENV: 'test' },
        execArgv: ['--import', 'tsx'],
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      }
    );
    const exited = once(child, 'exit').catch(() => [1]);
    const ready = Promise.withResolvers();
    const previewRead = Promise.withResolvers();
    child.on('message', ({ url, effect, previewReadHeld }) => {
      if (previewReadHeld) previewRead.resolve();
      if (url) ready.resolve(url);
      if (effect) unexpected.push(effect);
    });
    let context;
    let closing = false;
    let started = false;
    try {
      const url = await Promise.race([
        ready.promise,
        exited.then(() => {
          throw new Error(
            'Reviewer fixture exited during startup. Install the root API dependencies.'
          );
        }),
        setTimeout(12_000, null, { ref: false }),
      ]);
      if (!url) throw new Error('Timed out waiting for the reviewer fixture to start.');
      started = true;
      record('server ready');
      const { origin, hash } = new URL(url);
      context = await browser.newContext({
        serviceWorkers: 'block',
        viewport: { width: 1280, height: 840 },
      });
      context.setDefaultTimeout(5_000);
      await context.route('**/*', async (route) => {
        const request = route.request();
        const target = new URL(request.url());
        if (!allowed(request.method(), target, origin)) {
          unexpected.push(
            target.origin !== origin
              ? 'off-origin browser request'
              : target.pathname === '/api/database/test'
                ? 'direct database test'
                : 'unplanned browser request'
          );
          await route.abort();
          return;
        }
        const gate = gates.find((candidate) => candidate.claim(request, target));
        try {
          if (gate) await gate.hold(route);
          else await route.continue();
        } catch {
          if (!closing) {
            unexpected.push('browser request handling failed');
            await route.abort().catch(() => {});
          }
        }
      });
      const page = await context.newPage();
      page.on('pageerror', () => unexpected.push('uncaught reviewer browser error'));
      await use({
        page,
        record,
        previewReadHeld: previewRead.promise,
        releasePreviewRead: () => child.send('release preview read'),
        holdRequest(method, path, matches) {
          if (!allowed(method, new URL(path, origin), origin))
            throw new Error('Cannot hold a blocked reviewer request');
          const gate = responseGate(method, path, matches, record, true);
          gates.push(gate);
          return gate;
        },
        async open() {
          await page.goto(url).catch(() => {
            throw new Error('Reviewer page did not load');
          });
        },
        async readSetup() {
          // Fixed same-origin read, using the same allowlist as intercepted requests.
          const target = new URL('/api/setup', origin);
          if (!allowed('GET', target, origin)) throw new Error('Setup read is blocked');
          const response = await context.request
            .get(target.href, {
              headers: { 'x-workbench-token': hash.slice(1) },
              maxRedirects: 0,
              timeout: 5_000,
            })
            .catch(() => {
              throw new Error('Reviewer setup read failed');
            });
          try {
            expect(response.status()).toBe(200);
            return await response.json();
          } finally {
            await response.dispose();
          }
        },
        holdResponse(method, path, matches) {
          if (!allowed(method, new URL(path, origin), origin)) {
            throw new Error('Cannot hold a blocked reviewer request');
          }
          const gate = responseGate(method, path, matches, record);
          gates.push(gate);
          return gate;
        },
      });
    } finally {
      closing = true;
      for (const gate of gates) gate.release();
      try {
        await context?.close();
      } finally {
        if (child.connected) child.disconnect();
        const result = await Promise.race([exited, setTimeout(5_000, null, { ref: false })]);
        if (!result) {
          unexpected.push('fixture server shutdown timed out');
          child.kill('SIGKILL');
          await exited;
        } else if (started && result[0] !== 0) {
          unexpected.push('fixture server exited unsuccessfully');
        }
        await rm(directory, { recursive: true, force: true });
        if (testInfo.status !== testInfo.expectedStatus || unexpected.length) {
          const diagnostics = JSON.stringify({ chromium: browser.version(), events, unexpected });
          process.stderr.write(`Reviewer diagnostics for ${testInfo.title} ${diagnostics}\n`);
        }
        expect(unexpected, 'unexpected reviewer requests or fixture effects').toEqual([]);
      }
    }
  },
});
