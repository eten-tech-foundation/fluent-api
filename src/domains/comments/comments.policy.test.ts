import { describe, expect, it } from 'vitest';

import type { Permission } from '@/lib/permissions';

import { PERMISSIONS } from '@/lib/permissions';

import { CommentPolicy, resolveCommentAuthorRole } from './comments.policy';
import { COMMENT_AUTHOR_ROLE } from './comments.types';

function makeUser(id: number, permissions: Permission[], orgId = 1, projectId: number | null = 10) {
  return {
    id,
    grants: [
      {
        roleId: id,
        roleName: 'Role',
        orgId,
        projectId,
        permissions: new Set<Permission>(permissions),
      },
    ],
  };
}

const baseAssignment = {
  organizationId: 1,
  projectId: 10,
  assignedUserId: 101,
  peerCheckerId: 102,
  status: 'community_review',
};

describe('comments.policy', () => {
  describe('resolveCommentAuthorRole', () => {
    it('maps content:assign holders to project_manager', () => {
      const pm = makeUser(200, [
        PERMISSIONS.PROJECT_VIEW,
        PERMISSIONS.CONTENT_VIEW,
        PERMISSIONS.CONTENT_ASSIGN,
        PERMISSIONS.CONTENT_UPDATE,
      ]);
      expect(resolveCommentAuthorRole(pm, baseAssignment)).toBe(
        COMMENT_AUTHOR_ROLE.PROJECT_MANAGER
      );
    });

    it('maps assigned peer checker to peer_checker and chapter translator to translator', () => {
      const translator = makeUser(101, [PERMISSIONS.CONTENT_VIEW, PERMISSIONS.CONTENT_UPDATE]);
      const peerChecker = makeUser(102, [PERMISSIONS.CONTENT_VIEW, PERMISSIONS.CONTENT_UPDATE]);

      expect(resolveCommentAuthorRole(translator, baseAssignment)).toBe(
        COMMENT_AUTHOR_ROLE.TRANSLATOR
      );
      expect(resolveCommentAuthorRole(peerChecker, baseAssignment)).toBe(
        COMMENT_AUTHOR_ROLE.PEER_CHECKER
      );
    });

    it('treats non-assigned content:update user during unassigned peer_check as peer_checker', () => {
      const secondTranslator = makeUser(103, [
        PERMISSIONS.CONTENT_VIEW,
        PERMISSIONS.CONTENT_UPDATE,
      ]);
      expect(
        resolveCommentAuthorRole(secondTranslator, {
          ...baseAssignment,
          peerCheckerId: null,
          status: 'peer_check',
        })
      ).toBe(COMMENT_AUTHOR_ROLE.PEER_CHECKER);
    });

    it('maps viewers without content:update or content:assign to observer', () => {
      const observer = makeUser(104, [PERMISSIONS.PROJECT_VIEW, PERMISSIONS.CONTENT_VIEW]);
      expect(resolveCommentAuthorRole(observer, baseAssignment)).toBe(COMMENT_AUTHOR_ROLE.OBSERVER);
    });
  });

  describe('create, reply, resolve, reopen, and delete rules', () => {
    const pm = makeUser(200, [PERMISSIONS.CONTENT_VIEW, PERMISSIONS.CONTENT_ASSIGN]);
    const chapterTranslator = makeUser(101, [PERMISSIONS.CONTENT_VIEW, PERMISSIONS.CONTENT_UPDATE]);
    const peerChecker = makeUser(102, [PERMISSIONS.CONTENT_VIEW, PERMISSIONS.CONTENT_UPDATE]);
    const otherTranslator = makeUser(103, [PERMISSIONS.CONTENT_VIEW, PERMISSIONS.CONTENT_UPDATE]);
    const observer = makeUser(104, [PERMISSIONS.PROJECT_VIEW, PERMISSIONS.CONTENT_VIEW]);
    const outsider = makeUser(105, [PERMISSIONS.PROJECT_VIEW, PERMISSIONS.CONTENT_VIEW], 2, 99);

    it('allows all project members including observers to create and reply in an active stage', () => {
      for (const user of [pm, chapterTranslator, peerChecker, otherTranslator, observer]) {
        expect(CommentPolicy.create(user, baseAssignment, true)).toBe(true);
        expect(CommentPolicy.reply(user, baseAssignment, true, 'community_review')).toBe(true);
      }
      expect(CommentPolicy.create(outsider, baseAssignment, false)).toBe(false);
    });

    it.each(['not_started', 'draft', 'complete'])('blocks posting and replies in %s', (status) => {
      const assignment = { ...baseAssignment, status };
      for (const user of [pm, chapterTranslator, observer]) {
        expect(CommentPolicy.view(user, assignment, true)).toBe(true);
        expect(CommentPolicy.create(user, assignment, true)).toBe(false);
        expect(CommentPolicy.reply(user, assignment, true, status)).toBe(false);
      }
    });

    it('allows Peer Check while current and locks it after advancing', () => {
      const assignment = { ...baseAssignment, status: 'peer_check' };
      expect(CommentPolicy.create(observer, assignment, true)).toBe(true);
      expect(CommentPolicy.reply(observer, assignment, true, 'peer_check')).toBe(true);
      expect(CommentPolicy.reply(pm, baseAssignment, true, 'peer_check')).toBe(false);
    });

    it('restricts resolve and deleteThread strictly to chapter translator and project manager', () => {
      expect(CommentPolicy.resolve(pm, baseAssignment, true, 'community_review')).toBe(true);
      expect(
        CommentPolicy.resolve(chapterTranslator, baseAssignment, true, 'community_review')
      ).toBe(true);
      expect(CommentPolicy.resolve(peerChecker, baseAssignment, true, 'community_review')).toBe(
        false
      );
      expect(CommentPolicy.resolve(otherTranslator, baseAssignment, true, 'community_review')).toBe(
        false
      );
      expect(CommentPolicy.resolve(observer, baseAssignment, true, 'community_review')).toBe(false);

      expect(CommentPolicy.deleteThread(pm, baseAssignment, true, 'community_review')).toBe(true);
      expect(
        CommentPolicy.deleteThread(chapterTranslator, baseAssignment, true, 'community_review')
      ).toBe(true);
      expect(
        CommentPolicy.deleteThread(peerChecker, baseAssignment, true, 'community_review')
      ).toBe(false);
      expect(CommentPolicy.deleteThread(observer, baseAssignment, true, 'community_review')).toBe(
        false
      );
    });

    it('allows reopen for any user who commented in the thread on the current stage only', () => {
      expect(CommentPolicy.reopen(observer, baseAssignment, true, 'community_review', true)).toBe(
        true
      );
      expect(CommentPolicy.reopen(observer, baseAssignment, true, 'community_review', false)).toBe(
        false
      );
      expect(CommentPolicy.reopen(pm, baseAssignment, true, 'community_review', false)).toBe(false);
      expect(CommentPolicy.reopen(observer, baseAssignment, true, 'peer_check', true)).toBe(false);
    });

    it('allows authors to delete own replies anytime and own top-level comments only without replies', () => {
      expect(
        CommentPolicy.deleteComment(
          observer,
          baseAssignment,
          true,
          { authorId: observer.id, isTopLevel: true },
          'community_review',
          0
        )
      ).toBe(true);

      expect(
        CommentPolicy.deleteComment(
          observer,
          baseAssignment,
          true,
          { authorId: observer.id, isTopLevel: true },
          'community_review',
          1
        )
      ).toBe(false);

      expect(
        CommentPolicy.deleteComment(
          observer,
          baseAssignment,
          true,
          { authorId: observer.id, isTopLevel: false },
          'community_review',
          2
        )
      ).toBe(true);

      expect(
        CommentPolicy.deleteComment(
          pm,
          baseAssignment,
          true,
          { authorId: observer.id, isTopLevel: false },
          'community_review',
          2
        )
      ).toBe(false);
    });
  });
});
