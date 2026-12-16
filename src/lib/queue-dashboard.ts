// Keep this dashboard release paired with PG_BOSS_RUNTIME_SCHEMA_VERSION; see CONTRIBUTING.md.
import { createDashboardHandler } from '@pg-boss/dashboard/handler';

import env from '@/env';

export const queueDashboardHandler = createDashboardHandler({
  databases: [{ url: env.DATABASE_URL, schema: 'pgboss' }],
  basePath: '/admin/queues',
  siteUrl: new URL(env.BETTER_AUTH_URL).origin,
});

export async function closeQueueDashboard(): Promise<void> {
  await queueDashboardHandler.close();
}
