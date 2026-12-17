// Keep this dashboard release paired with PG_BOSS_RUNTIME_SCHEMA_VERSION; see CONTRIBUTING.md.
import { createDashboardHandler } from '@pg-boss/dashboard/handler';
import * as HttpStatusCodes from 'stoker/http-status-codes';

import env from '@/env';
import { PG_BOSS_SCHEMA } from '@/lib/pg-boss-schema';
import { QUEUE_NAMES } from '@/lib/queue-names';

// Only the project route can bind the export recipient to an authorized user.
// pg-boss's internal scheduler queue can forward arbitrary payloads to that queue.
const restrictedDestinations = new Set<string>([QUEUE_NAMES.USFM_EXPORT, '__pgboss__send-it']);

async function allowsDashboardRequest(request: Request): Promise<boolean> {
  if (request.method === 'GET' || request.method === 'HEAD') return true;
  // Inspect the same form fields as dashboard 1.13.1 regardless of how React
  // Router spells the action URL (including .data and encoded paths). Retry,
  // cancel, resume and delete use only job IDs and never supply a new payload.
  const form = await request
    .clone()
    .formData()
    .catch(() => null);
  if (!form) return false;
  for (const key of ['queueName', 'name', 'deadLetter']) {
    const values = form.getAll(key);
    if (values.length === 0) continue;
    const [value] = values;
    if (values.length !== 1 || typeof value !== 'string') return false;
    if (restrictedDestinations.has(value.trim())) return false;
  }
  return true;
}

const dashboard = createDashboardHandler({
  databases: [{ url: env.DATABASE_URL, schema: PG_BOSS_SCHEMA }],
  basePath: '/admin/queues',
  siteUrl: new URL(env.BETTER_AUTH_URL).origin,
});

export async function queueDashboardHandler(request: Request): Promise<Response> {
  if (!(await allowsDashboardRequest(request))) {
    return new Response(
      'Dashboard submission denied. Request USFM exports through the project unit.',
      {
        status: HttpStatusCodes.FORBIDDEN,
      }
    );
  }
  return dashboard(request);
}

export async function closeQueueDashboard(): Promise<void> {
  await dashboard.close();
}
