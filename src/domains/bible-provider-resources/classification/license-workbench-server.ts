import type { Server } from 'node:http';

import { getRequestListener } from '@hono/node-server';
import { Hono } from 'hono';
import { Buffer } from 'node:buffer';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

import type { LicenseCommandOptions } from './license-command-options';
import type { LicenseReviewerContainer } from './license-reviewer-container';
import type { LicenseWorkflowDependencies } from './license-workflow.types';

import { draftCommandSchema } from './license-review-drafts';
import { describeLicenseReportPath } from './license-reviewer-container';
import { LicenseWorkbenchDatabaseError } from './license-workbench-database-error';
import { DatabaseTestUnavailableError } from './license-workbench-database-tests';
import { licenseWorkbenchBrowserError } from './license-workbench-error';
import { registerReportViews } from './license-workbench-reports';
import { reviewQuerySchema } from './license-workbench-review';
import {
  databaseConnectionSchema,
  estimateSettingsSchema,
  inspectOperationSchema,
  operationSchema,
  paidOperationSchema,
  setupSchema,
} from './license-workbench-schema';
import { LicenseWorkbenchSession } from './license-workbench-session';
import { registerSourceReconciliation } from './license-workbench-source';

const assetDirectory = join(dirname(fileURLToPath(import.meta.url)), 'assets');
const assets = new Map<string, readonly [string, string]>([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/save.css', ['save.css', 'text/css; charset=utf-8']],
  ['/app.css', ['app.css', 'text/css; charset=utf-8']],
  ['/estimate-refresh.js', ['estimate-refresh.js', 'text/javascript; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/paid-controls.js', ['paid-controls.js', 'text/javascript; charset=utf-8']],
  ['/analysis-progress.js', ['analysis-progress.js', 'text/javascript; charset=utf-8']],
  ['/database-test.js', ['database-test.js', 'text/javascript; charset=utf-8']],
  ['/download-action.js', ['download-action.js', 'text/javascript; charset=utf-8']],
  ['/preview-ui.js', ['preview-ui.js', 'text/javascript; charset=utf-8']],
  ['/guide.js', ['guide.js', 'text/javascript; charset=utf-8']],
  ['/interaction-intent.js', ['interaction-intent.js', 'text/javascript; charset=utf-8']],
  ['/help.js', ['help.js', 'text/javascript; charset=utf-8']],
  ['/report-controls.js', ['report-controls.js', 'text/javascript; charset=utf-8']],
  ['/review-evidence.js', ['review-evidence.js', 'text/javascript; charset=utf-8']],
  ['/review.css', ['review.css', 'text/css; charset=utf-8']],
  ['/review.js', ['review.js', 'text/javascript; charset=utf-8']],
  ['/review-edit-feedback.js', ['review-edit-feedback.js', 'text/javascript; charset=utf-8']],
  ['/review-pagination.js', ['review-pagination.js', 'text/javascript; charset=utf-8']],
  ['/review-address.js', ['review-address.js', 'text/javascript; charset=utf-8']],
  ['/review-navigation.js', ['review-navigation.js', 'text/javascript; charset=utf-8']],
  ['/review-rerun.js', ['review-rerun.js', 'text/javascript; charset=utf-8']],
  ['/save-change-diff.js', ['save-change-diff.js', 'text/javascript; charset=utf-8']],
  ['/save-changes.js', ['save-changes.js', 'text/javascript; charset=utf-8']],
  ['/save-settings.js', ['save-settings.js', 'text/javascript; charset=utf-8']],
  ['/save.js', ['save.js', 'text/javascript; charset=utf-8']],
  ['/source-ui.js', ['source-ui.js', 'text/javascript; charset=utf-8']],
  ['/settings-draft.js', ['settings-draft.js', 'text/javascript; charset=utf-8']],
  ['/settings-fields.js', ['settings-fields.js', 'text/javascript; charset=utf-8']],
  ['/preview-text.js', ['preview-text.js', 'text/javascript; charset=utf-8']],
] as const);

function sameToken(actual: string | undefined, expected: string) {
  if (!actual) return false;
  const received = Buffer.from(actual);
  const secret = Buffer.from(expected);
  return received.length === secret.length && timingSafeEqual(received, secret);
}

function reviewEditError(issues: z.ZodIssue[]) {
  const hasField = (field: string) =>
    issues.some(({ path }) => path.length === 2 && path[0] === 'edit' && path[1] === field);
  if (hasField('reviewedBy')) return 'Enter a human reviewer name of 1 to 200 characters.';
  if (hasField('reason')) return 'Enter a reason for the decision.';
  if (hasField('note')) return 'Enter a note before updating the unknown note.';
  if (hasField('unknownNote')) return 'Enter an unknown note or leave it out of the decision.';
  if (hasField('status')) return 'Choose an allowed, forbidden or unknown decision.';
  return 'Invalid review edit. Check the row and try again.';
}

function createLicenseWorkbenchApp(
  session: LicenseWorkbenchSession,
  getPort: () => number,
  token: string,
  localProxyUrl?: string,
  container?: LicenseReviewerContainer
) {
  const app = new Hono();
  app.use('*', async (c, next) => {
    const host = c.req.header('host') ?? '';
    if (!allowedHost(host, getPort(), localProxyUrl)) return c.text('Invalid local Host', 403);
    c.header('Cache-Control', 'no-store');
    c.header('X-Content-Type-Options', 'nosniff');
    const index = c.req.path === '/';
    // Navigation POSTs need a same-origin referrer policy to send a usable Origin.
    c.header('Referrer-Policy', index ? 'same-origin' : 'no-referrer');
    c.header(
      'Content-Security-Policy',
      `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; ${index ? "frame-src 'self'; form-action 'self'" : "form-action 'none'"}`
    );
    if (c.req.path.startsWith('/api/')) {
      if (!sameToken(c.req.header('x-workbench-token'), token))
        return c.text('Session token required', 403);
      if (c.req.method !== 'GET' && c.req.header('origin') !== `http://${host}`)
        return c.text('Local Origin required', 403);
    }
    await next();
  });
  app.get('/api/setup', (c) => c.json(session.visible));
  app.get('/api/review', (c) => {
    const parsed = reviewQuerySchema.safeParse(c.req.query());
    if (!parsed.success) return c.text('Invalid review query', 400);
    try {
      return c.json(session.listReview(parsed.data));
    } catch (error) {
      return c.text(error instanceof Error ? error.message : 'Review unavailable', 409);
    }
  });
  app.get('/api/review/:id', (c) => {
    const parsed = reviewQuerySchema.safeParse(c.req.query());
    if (!parsed.success) return c.text('Invalid review query', 400);
    try {
      return c.json(session.reviewDetail(c.req.param('id'), parsed.data));
    } catch (error) {
      return c.text(error instanceof Error ? error.message : 'Review unavailable', 404);
    }
  });
  app.get('/api/operations/:id', (c) => {
    const operation = session.operation(c.req.param('id'));
    return operation ? c.json(operation) : c.text('Unknown operation', 404);
  });
  app.post('/api/ai/estimate', async (c) => {
    const parsed = estimateSettingsSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.text('Check the model, sample count and cache settings.', 400);
    try {
      return c.json(await session.refreshEstimate(parsed.data));
    } catch (error) {
      return c.text(licenseWorkbenchBrowserError(error), 409);
    }
  });
  app.post('/api/setup', async (c) => {
    const parsed = setupSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.text('Invalid setup fields', 400);
    try {
      return c.json(await session.configure(parsed.data));
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      return c.text(
        message === 'Configuration changed; reload setup before applying' ||
          message.includes('revision') ||
          message.includes('discard') ||
          message.includes('Cannot configure')
          ? message
          : 'Could not apply settings; check server configuration',
        409
      );
    }
  });
  app.post('/api/database/test', async (c) => {
    const parsed = z
      .object({
        configurationRevision: z.number().int().positive(),
        role: z.enum(['source', 'destination']).optional(),
        databaseConnection: databaseConnectionSchema.optional(),
      })
      .strict()
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success)
      return c.text('Check the entered database host, port, database and username.', 400);
    try {
      const { configurationRevision, databaseConnection, role } = parsed.data;
      return c.json(await session.testDatabase(configurationRevision, databaseConnection, role));
    } catch (error) {
      return c.text(
        error instanceof LicenseWorkbenchDatabaseError ||
          error instanceof DatabaseTestUnavailableError
          ? error.message
          : 'Connection failed. Check the selected host, credentials and TLS setting',
        409
      );
    }
  });
  for (const kind of ['inspect', 'analysis', 'paid'] as const) {
    app.post(`/api/${kind}`, async (c) => {
      const schema = {
        inspect: inspectOperationSchema,
        analysis: operationSchema,
        paid: paidOperationSchema,
      }[kind];
      const parsed = schema.safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.text('Invalid operation fields', 400);
      try {
        return c.json(session.start(kind, parsed.data), 202);
      } catch (error) {
        return c.text(error instanceof Error ? error.message : 'Operation failed', 409);
      }
    });
  }
  app.post('/api/stop', (c) => {
    // Stop has no configuration or path fields to override.
    if (c.req.header('content-length') && c.req.header('content-length') !== '0')
      return c.text('Stop does not accept a request body', 400);
    try {
      session.stop();
      return c.json({ stopped: true });
    } catch (error) {
      return c.text(error instanceof Error ? error.message : 'Stop failed', 409);
    }
  });
  const revisionSchema = z
    .object({
      configurationRevision: z.number().int().positive(),
      contentRevision: z.number().int().positive(),
    })
    .strict();
  app.post('/api/review/draft', async (c) => {
    const parsed = draftCommandSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.text('Invalid draft command', 400);
    try {
      const result = session.mutateDraft(parsed.data);
      return c.json(result, result.conflict ? 409 : 200);
    } catch {
      return c.text('Review row unavailable', 409);
    }
  });
  app.post('/api/review/edit', async (c) => {
    const parsed = revisionSchema
      .extend({
        id: z.string().regex(/^[a-f0-9]{64}$/),
        acknowledgeWarning: z.boolean(),
        edit: z.discriminatedUnion('kind', [
          z
            .object({
              kind: z.literal('disposition'),
              normalizedText: z.string(),
              status: z.enum(['allowed', 'forbidden', 'unknown']),
              reason: z.string().trim().min(1),
              reviewedBy: z.string().trim().min(1).max(200),
              unknownNote: z.string().trim().min(1).optional(),
            })
            .strict(),
          z
            .object({
              kind: z.literal('unknown-note'),
              normalizedText: z.string(),
              note: z.string().trim().min(1),
            })
            .strict(),
        ]),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.text(reviewEditError(parsed.error.issues), 400);
    try {
      const result = session.editReview(parsed.data);
      return c.json({ setup: session.visible, warning: result.warning });
    } catch (error) {
      return c.text(error instanceof Error ? error.message : 'Edit failed', 409);
    }
  });
  app.post('/api/review/rerun', async (c) => {
    const parsed = z
      .object({
        configurationRevision: z.number().int().positive(),
        contentRevision: z.number().int().nonnegative(),
        id: z.string().regex(/^[a-f0-9]{64}$/),
        kind: z.enum(['rule', 'model']),
        estimateRevision: z.number().int().nonnegative().optional(),
        operationId: z.string().uuid().optional(),
        cancel: z.literal(true).optional(),
        confirmation: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
        discardReviewedState: z.boolean().optional(),
      })
      .strict()
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.text('Invalid reassessment selection', 400);
    try {
      return c.json(await session.selectRerun(parsed.data));
    } catch (error) {
      return c.text(error instanceof Error ? error.message : 'Reassessment unavailable', 409);
    }
  });
  for (const practice of [false, true]) {
    app.post(practice ? '/api/practice/preview' : '/api/preview', async (c) => {
      const parsed = revisionSchema
        .extend({
          reviewedBy: z.string().max(500).optional(),
          expectedPreviewToken: z.string().uuid().nullable().optional(),
        })
        .safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return c.text('Invalid preview revision', 400);
      try {
        await session.preview(
          parsed.data.configurationRevision,
          parsed.data.contentRevision,
          practice,
          parsed.data.reviewedBy,
          parsed.data.expectedPreviewToken
        );
        return c.json(session.visible);
      } catch (error) {
        return c.text(error instanceof Error ? error.message : 'Preview failed', 409);
      }
    });
  }
  app.post('/api/attest', async (c) => {
    const parsed = revisionSchema
      .extend({
        reviewContentHash: z.string().regex(/^[a-f0-9]{64}$/),
        reviewedBy: z.string().trim().min(1).max(200),
        reviewReason: z.string().trim().min(1).max(2000),
        responsibility: z.literal(true),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.text('Invalid attestation fields', 400);
    try {
      session.attest(parsed.data);
      return c.json(session.visible);
    } catch (error) {
      return c.text(error instanceof Error ? error.message : 'Attestation failed', 409);
    }
  });
  app.post('/api/report/inspect', async (c) => {
    const parsed = revisionSchema
      .extend({
        previewToken: z.string().uuid(),
        format: z.enum(['html', 'markdown']),
        path: z.string().trim().min(1).max(4096),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.text('Invalid report target', 400);
    try {
      const { parent, ...plan } = await session.inspectReport(parsed.data);
      return c.json({
        ...plan,
        displayPath: container
          ? await describeLicenseReportPath(plan.path, container, { parent })
          : plan.path,
      });
    } catch (error) {
      return c.text(error instanceof Error ? error.message : 'Report inspection failed', 409);
    }
  });
  app.post('/api/report/export', async (c) => {
    const parsed = z
      .object({
        planId: z.string().uuid(),
        operationId: z.string().uuid(),
        agreeToOverwrite: z.boolean(),
      })
      .strict()
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.text('Invalid report export', 400);
    try {
      const { bytes: _bytes, parent, ...report } = await session.exportReport(parsed.data);
      return c.json({
        ...report,
        filename: basename(report.path),
        displayPath: container
          ? await describeLicenseReportPath(report.path, container, { parent })
          : report.path,
      });
    } catch (error) {
      return c.text(error instanceof Error ? error.message : 'Report export failed', 409);
    }
  });
  registerReportViews(app, session, (value) => sameToken(value, token));
  app.post('/api/practice/save', async (c) => {
    const parsed = revisionSchema
      .extend({ previewToken: z.string().uuid(), operationId: z.string().uuid() })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.text('Invalid practice save', 400);
    try {
      return c.json(await session.savePractice(parsed.data), 202);
    } catch (error) {
      return c.text(error instanceof Error ? error.message : 'Save failed', 409);
    }
  });
  registerSourceReconciliation(app, session);
  app.post('/api/save/reconcile', async (c) => {
    const parsed = z
      .object({ operationId: z.string().uuid() })
      .strict()
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.text('Invalid Save operation ID', 400);
    try {
      return c.json(await session.reconcileSave(parsed.data.operationId));
    } catch {
      return c.text('The requested Save is unavailable for reconciliation', 409);
    }
  });
  app.post('/api/save', async (c) => {
    const parsed = revisionSchema
      .extend({
        previewToken: z.string().uuid(),
        operationId: z.string().uuid(),
        agreeToReplace: z.boolean(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.text('Invalid Save fields', 400);
    try {
      if (session.visible.practice) return c.text('Practice cannot use normal Save', 409);
      return c.json(session.save(parsed.data), 202);
    } catch (error) {
      return c.text(error instanceof Error ? error.message : 'Save failed', 409);
    }
  });
  app.get('/api/ping', (c) => c.json({ ok: true }));
  app.post('/api/ping', (c) => c.json({ ok: true }));
  app.get('*', async (c) => {
    const asset = assets.get(c.req.path);
    if (!asset) return c.text('Not found', 404);
    c.header('Content-Type', asset[1]);
    return c.body(new Uint8Array(await readFile(join(assetDirectory, asset[0]))));
  });
  return app;
}

function allowedHost(host: string, port: number, localProxyUrl?: string) {
  return (
    host === `localhost:${port}` ||
    host === `127.0.0.1:${port}` ||
    (port === 80 && (host === 'localhost' || host === '127.0.0.1')) ||
    (localProxyUrl !== undefined && host === new URL(localProxyUrl).host)
  );
}

export async function startLicenseWorkbenchServer(
  options: LicenseCommandOptions,
  requestedPort: number,
  practice = false,
  localProxyUrl?: string,
  injected?: Pick<
    LicenseWorkflowDependencies,
    'apiKey' | 'database' | 'destinationDatabase' | 'transport' | 'fs' | 'now'
  >,
  container?: LicenseReviewerContainer
) {
  if (container && (requestedPort === 0 || localProxyUrl))
    throw new Error('Container mode requires a fixed port and direct loopback forwarding');
  if (localProxyUrl) {
    const proxy = new URL(localProxyUrl);
    if (
      requestedPort === 0 ||
      proxy.protocol !== 'http:' ||
      !['localhost', '127.0.0.1'].includes(proxy.hostname) ||
      !proxy.port ||
      proxy.username ||
      proxy.password ||
      proxy.search ||
      proxy.hash ||
      proxy.pathname !== `/proxy/${requestedPort}/` ||
      proxy.href !== localProxyUrl
    )
      throw new Error('Invalid loopback CodeServer proxy URL');
  }
  const token = randomBytes(32).toString('base64url');
  const session = new LicenseWorkbenchSession(options, practice, injected);
  let selectedPort = requestedPort;
  const listen = () =>
    new Promise<Server>((resolve, reject) => {
      const app = createLicenseWorkbenchApp(
        session,
        () => selectedPort,
        token,
        localProxyUrl,
        container
      );
      const listener = getRequestListener(app.fetch);
      const candidate = createServer((request, response) => {
        if (!allowedHost(request.headers.host ?? '', selectedPort, localProxyUrl)) {
          response.writeHead(403, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' });
          response.end('Invalid local Host');
          return;
        }
        void listener(request, response);
      });
      candidate.once('error', reject);
      candidate.listen(requestedPort, container ? '0.0.0.0' : '127.0.0.1', () => {
        const address = candidate.address();
        if (!address || typeof address === 'string')
          return reject(new Error('Unable to allocate a local port'));
        selectedPort = address.port;
        resolve(candidate);
      });
    });
  const server = await listen().catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'EADDRINUSE')
      throw new Error(`Local port ${requestedPort} is in use; select another --port`);
    throw error;
  });
  return {
    server,
    port: selectedPort,
    url: `${localProxyUrl ?? `http://127.0.0.1:${selectedPort}/`}#${token}`,
    close: async () => {
      await session.close();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve()))
      );
    },
  };
}
