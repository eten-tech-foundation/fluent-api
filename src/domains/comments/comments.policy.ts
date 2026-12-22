import type { PolicyChapterAssignment } from '@/domains/chapter-assignments/chapter-assignments.policy';
import type { AppPolicyUser } from '@/lib/types';

import { ChapterAssignmentPolicy } from '@/domains/chapter-assignments/chapter-assignments.policy';
import { CHAPTER_ASSIGNMENT_STATUS } from '@/domains/chapter-assignments/chapter-assignments.types';
import { PERMISSIONS } from '@/lib/permissions';
import { authorize } from '@/lib/services/permissions/authorize';

import type { CommentAuthorRole } from './comments.types';

import { COMMENT_AUTHOR_ROLE } from './comments.types';

function assignmentScope(
  assignment: Pick<PolicyChapterAssignment, 'organizationId' | 'projectId'>
) {
  return { orgId: assignment.organizationId, projectId: assignment.projectId };
}

export function isCommentableStage(status: string | null | undefined): boolean {
  return (
    status != null &&
    status !== CHAPTER_ASSIGNMENT_STATUS.NOT_STARTED &&
    status !== CHAPTER_ASSIGNMENT_STATUS.DRAFT &&
    status !== CHAPTER_ASSIGNMENT_STATUS.COMPLETE
  );
}

export function canResolveOrDeleteThreadRole(
  user: AppPolicyUser,
  assignment: Pick<PolicyChapterAssignment, 'organizationId' | 'projectId' | 'assignedUserId'>
): boolean {
  const scope = assignmentScope(assignment);
  return (
    authorize(user, PERMISSIONS.CONTENT_ASSIGN, scope) ||
    (assignment.assignedUserId === user.id && authorize(user, PERMISSIONS.CONTENT_UPDATE, scope))
  );
}

export function resolveCommentAuthorRole(
  user: AppPolicyUser,
  assignment: Pick<
    PolicyChapterAssignment,
    'organizationId' | 'projectId' | 'assignedUserId' | 'peerCheckerId' | 'status'
  >
): CommentAuthorRole {
  const scope = assignmentScope(assignment);
  if (authorize(user, PERMISSIONS.CONTENT_ASSIGN, scope)) {
    return COMMENT_AUTHOR_ROLE.PROJECT_MANAGER;
  }
  if (authorize(user, PERMISSIONS.CONTENT_UPDATE, scope)) {
    if (assignment.peerCheckerId === user.id) {
      return COMMENT_AUTHOR_ROLE.PEER_CHECKER;
    }
    if (
      assignment.status === CHAPTER_ASSIGNMENT_STATUS.PEER_CHECK &&
      assignment.peerCheckerId == null &&
      assignment.assignedUserId != null &&
      assignment.assignedUserId !== user.id
    ) {
      return COMMENT_AUTHOR_ROLE.PEER_CHECKER;
    }
    return COMMENT_AUTHOR_ROLE.TRANSLATOR;
  }
  return COMMENT_AUTHOR_ROLE.OBSERVER;
}

export const CommentPolicy = {
  view(
    user: AppPolicyUser,
    assignment: PolicyChapterAssignment,
    isProjectMember: boolean
  ): boolean {
    return ChapterAssignmentPolicy.view(user, assignment, isProjectMember);
  },

  canCommentInChapter(
    user: AppPolicyUser,
    assignment: PolicyChapterAssignment,
    isProjectMember: boolean
  ): boolean {
    return (
      ChapterAssignmentPolicy.view(user, assignment, isProjectMember) &&
      isCommentableStage(assignment.status)
    );
  },

  create(
    user: AppPolicyUser,
    targetAssignment: PolicyChapterAssignment,
    isProjectMember: boolean
  ): boolean {
    return CommentPolicy.canCommentInChapter(user, targetAssignment, isProjectMember);
  },

  reply(
    user: AppPolicyUser,
    owningAssignment: PolicyChapterAssignment,
    isProjectMember: boolean,
    threadWorkflowStage: string
  ): boolean {
    return (
      CommentPolicy.canCommentInChapter(user, owningAssignment, isProjectMember) &&
      threadWorkflowStage === owningAssignment.status
    );
  },

  resolve(
    user: AppPolicyUser,
    owningAssignment: PolicyChapterAssignment,
    isProjectMember: boolean,
    threadWorkflowStage: string
  ): boolean {
    return (
      CommentPolicy.reply(user, owningAssignment, isProjectMember, threadWorkflowStage) &&
      canResolveOrDeleteThreadRole(user, owningAssignment)
    );
  },

  reopen(
    user: AppPolicyUser,
    owningAssignment: PolicyChapterAssignment,
    isProjectMember: boolean,
    threadWorkflowStage: string,
    hasCommentedInThread: boolean
  ): boolean {
    return (
      CommentPolicy.reply(user, owningAssignment, isProjectMember, threadWorkflowStage) &&
      hasCommentedInThread
    );
  },

  deleteThread(
    user: AppPolicyUser,
    owningAssignment: PolicyChapterAssignment,
    isProjectMember: boolean,
    threadWorkflowStage: string
  ): boolean {
    return CommentPolicy.resolve(user, owningAssignment, isProjectMember, threadWorkflowStage);
  },

  deleteComment(
    user: AppPolicyUser,
    owningAssignment: PolicyChapterAssignment,
    isProjectMember: boolean,
    comment: { authorId: number; isTopLevel: boolean },
    threadWorkflowStage: string,
    replyCount: number
  ): boolean {
    return (
      CommentPolicy.reply(user, owningAssignment, isProjectMember, threadWorkflowStage) &&
      comment.authorId === user.id &&
      (!comment.isTopLevel || replyCount === 0)
    );
  },
};
