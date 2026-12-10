// Keep this dashboard release paired with PG_BOSS_RUNTIME_SCHEMA_VERSION; see CONTRIBUTING.md.
import { createDashboardHandler } from '@pg-boss/dashboard/handler';

import env from '@/env';
import { authenticateUser, requireSuperAdmin } from '@/middlewares/role-auth';
import { server } from '@/server/server';

const dashboard = createDashboardHandler({
  databases: [{ url: env.DATABASE_URL, schema: 'pgboss' }],
  basePath: '/admin/queues',
  siteUrl: new URL(env.BETTER_AUTH_URL).origin,
});

for (const path of ['/admin/queues', '/admin/queues.data', '/admin/queues/*']) {
  server.all(path, authenticateUser, requireSuperAdmin, (c) => dashboard(c.req.raw));
}

export async function closeQueueDashboard(): Promise<void> {
  await dashboard.close();
}
