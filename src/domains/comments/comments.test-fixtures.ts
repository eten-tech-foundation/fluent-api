import type { PgliteDatabase } from 'drizzle-orm/pglite';

import type { AppPolicyUser } from '@/lib/types';

import * as schema from '@/db/schema';
import { PERMISSIONS } from '@/lib/permissions';

export async function seedCommentChapters(db: PgliteDatabase) {
  const [lang] = await db
    .insert(schema.languages)
    .values({ langName: 'English', langCodeIso6393: 'eng' })
    .returning();
  const [org] = await db.insert(schema.organizations).values({ name: 'Test Org' }).returning();
  const [translator, observer, pm] = await db
    .insert(schema.users)
    .values([
      {
        username: 'trans1',
        email: 'trans1@example.com',
        firstName: 'Translator',
        lastName: 'One',
      },
      { username: 'obs1', email: 'obs1@example.com', firstName: 'Observer', lastName: 'One' },
      { username: 'pm1', email: 'pm1@example.com', firstName: 'Manager', lastName: 'One' },
    ])
    .returning();

  const [tRole, oRole, pmRole] = await db
    .insert(schema.roles)
    .values([
      { name: 'Project Translator' },
      { name: 'Project Observer' },
      { name: 'Project Manager' },
    ])
    .returning();

  const [book] = await db
    .insert(schema.books)
    .values({ code: 'LUK', eng_display_name: 'Luke' })
    .returning();
  const [bible] = await db
    .insert(schema.bibles)
    .values({ languageId: lang.id, name: 'Source', abbreviation: 'SRC' })
    .returning();
  const [pericopeSet] = await db.insert(schema.pericope_sets).values({ name: 'FIA' }).returning();
  const [project] = await db
    .insert(schema.projects)
    .values({
      name: 'Luke Project',
      sourceLanguage: lang.id,
      targetLanguage: lang.id,
      organization: org.id,
      sourceBibleId: bible.id,
      pericopeSetId: pericopeSet.id,
      createdBy: pm.id,
    })
    .returning();

  await db.insert(schema.user_roles).values([
    { userId: translator.id, orgId: org.id, projectId: project.id, roleId: tRole.id },
    { userId: observer.id, orgId: org.id, projectId: project.id, roleId: oRole.id },
    { userId: pm.id, orgId: org.id, projectId: project.id, roleId: pmRole.id },
  ]);

  await db.insert(schema.project_workflow_stages).values([
    {
      projectId: project.id,
      defaultName: 'not_started',
      displayName: 'Not Started',
      position: 0,
      isFixed: true,
    },
    {
      projectId: project.id,
      defaultName: 'draft',
      displayName: 'Drafting',
      position: 1,
      isFixed: true,
    },
    {
      projectId: project.id,
      defaultName: 'peer_check',
      displayName: 'Peer Check',
      position: 2,
      isFixed: true,
    },
    {
      projectId: project.id,
      defaultName: 'community_review',
      displayName: 'Community Check',
      position: 3,
      isFixed: false,
    },
    {
      projectId: project.id,
      defaultName: 'complete',
      displayName: 'Complete',
      position: 4,
      isFixed: true,
    },
  ]);

  const [unit] = await db
    .insert(schema.project_units)
    .values({ projectId: project.id, name: 'Unit 1', type: 'text' })
    .returning();

  await db.insert(schema.bible_books).values({ bibleId: bible.id, bookId: book.id });
  await db
    .insert(schema.project_unit_bible_books)
    .values({ projectUnitId: unit.id, bibleId: bible.id, bookId: book.id });

  await db.insert(schema.bible_texts).values([
    { bibleId: bible.id, bookId: book.id, chapterNumber: 4, verseNumber: 3, text: 'V4:3' },
    { bibleId: bible.id, bookId: book.id, chapterNumber: 4, verseNumber: 44, text: 'V4:44' },
    { bibleId: bible.id, bookId: book.id, chapterNumber: 5, verseNumber: 1, text: 'V5:1' },
  ]);

  await db.insert(schema.pericope_verses).values([
    {
      pericopeSetId: pericopeSet.id,
      bookId: book.id,
      chapterNumber: 4,
      verseNumber: 44,
      section: null,
      pericopeNumber: 'p4_38',
      pericopeTitle: 'Jesus by the Lake',
    },
    {
      pericopeSetId: pericopeSet.id,
      bookId: book.id,
      chapterNumber: 5,
      verseNumber: 1,
      section: null,
      pericopeNumber: 'p4_38',
      pericopeTitle: 'Jesus by the Lake',
    },
  ]);

  const [ch4, ch5] = await db
    .insert(schema.chapter_assignments)
    .values([
      {
        projectUnitId: unit.id,
        bibleId: bible.id,
        bookId: book.id,
        chapterNumber: 4,
        status: 'community_review',
        assignedUserId: translator.id,
      },
      {
        projectUnitId: unit.id,
        bibleId: bible.id,
        bookId: book.id,
        chapterNumber: 5,
        status: 'draft',
        assignedUserId: translator.id,
      },
    ])
    .returning();

  const translatorUser: AppPolicyUser = {
    id: translator.id,
    grants: [
      {
        orgId: org.id,
        projectId: project.id,
        permissions: new Set([PERMISSIONS.CONTENT_VIEW, PERMISSIONS.CONTENT_UPDATE]),
      },
    ],
  };
  const observerUser: AppPolicyUser = {
    id: observer.id,
    grants: [
      {
        orgId: org.id,
        projectId: project.id,
        permissions: new Set([PERMISSIONS.PROJECT_VIEW, PERMISSIONS.CONTENT_VIEW]),
      },
    ],
  };
  const pmUser: AppPolicyUser = {
    id: pm.id,
    grants: [
      {
        orgId: org.id,
        projectId: project.id,
        permissions: new Set([
          PERMISSIONS.PROJECT_VIEW,
          PERMISSIONS.CONTENT_VIEW,
          PERMISSIONS.CONTENT_ASSIGN,
        ]),
      },
    ],
  };

  return { ch4Id: ch4.id, ch5Id: ch5.id, translatorUser, observerUser, pmUser };
}
