import { createMiddleware } from 'hono/factory';
import * as HttpStatusCodes from 'stoker/http-status-codes';

import type { AppPolicyUser } from '@/lib/types';
import type { AppEnv } from '@/server/context.types';

import { getHttpStatus } from '@/lib/types';

import type { ProjectAction, ProjectWithLanguageNames } from './projects.types';

import { ProjectPolicy } from './project.policy';
import * as projectService from './projects.service';
import { PROJECT_ACTIONS } from './projects.types';
import { resolveIsProjectMember } from './users/project-users.service';

// ProjectPolicy.read, with the membership lookup only when project:view doesn't already decide.
async function canReadProject(user: AppPolicyUser, project: ProjectWithLanguageNames) {
  if (ProjectPolicy.read(user, project)) return true;
  return ProjectPolicy.read(user, project, await resolveIsProjectMember(project.id, user.id));
}

// Loads a project, evaluates ProjectPolicy, and injects the entity into context.
export function requireProjectAccess(action: ProjectAction, paramName = 'id') {
  return createMiddleware<AppEnv>(async (c, next) => {
    const user = c.get('user')!;
    const policyUser = { id: user.id, grants: user.grants };

    if (action === PROJECT_ACTIONS.LIST) {
      if (!ProjectPolicy.list(policyUser)) {
        return c.json({ message: 'Forbidden' }, HttpStatusCodes.FORBIDDEN);
      }
      return next();
    }

    const projectId = Number(c.req.param(paramName));
    if (!projectId || Number.isNaN(projectId)) {
      return c.json({ message: 'Missing project ID' }, HttpStatusCodes.BAD_REQUEST);
    }

    const result = await projectService.getProjectById(projectId);
    if (!result.ok) {
      return c.json({ message: result.error.message }, getHttpStatus(result.error) as never);
    }

    const project = result.data;
    let allowed = false;
    let isProjectMember = false;

    switch (action) {
      case PROJECT_ACTIONS.READ:
        isProjectMember = await resolveIsProjectMember(projectId, user.id);
        allowed = ProjectPolicy.read(policyUser, project, isProjectMember);
        break;

      case PROJECT_ACTIONS.UPDATE:
        allowed = ProjectPolicy.update(policyUser, project);
        break;

      case PROJECT_ACTIONS.DELETE:
        allowed = ProjectPolicy.delete(policyUser, project);
        break;
    }

    if (!allowed) {
      // FA-R4: a denied update or delete is a 403 for a caller who can read the project.
      // Anyone else gets the same 404 as a missing project.
      if (action !== PROJECT_ACTIONS.READ && (await canReadProject(policyUser, project))) {
        return c.json({ message: 'Forbidden' }, HttpStatusCodes.FORBIDDEN);
      }
      return c.json({ message: 'Project not found' }, HttpStatusCodes.NOT_FOUND);
    }

    c.set('project', project);
    if (action === PROJECT_ACTIONS.READ) {
      c.set('projectAuthContext', { isProjectMember });
    }
    return next();
  });
}
