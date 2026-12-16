import { queueDashboardHandler } from '@/lib/queue-dashboard';
import { authenticateUser, requireSuperAdmin } from '@/middlewares/role-auth';
import { server } from '@/server/server';

for (const path of ['/admin/queues', '/admin/queues.data', '/admin/queues/*']) {
  server.all(path, authenticateUser, requireSuperAdmin, (c) => queueDashboardHandler(c.req.raw));
}
