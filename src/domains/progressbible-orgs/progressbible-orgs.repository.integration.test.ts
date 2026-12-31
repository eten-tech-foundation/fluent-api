import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import * as schema from '@/db/schema';
import { err, ErrorCode, ok } from '@/lib/types';

import * as repo from './progressbible-orgs.repository';
import { syncProgressBibleOrgs } from './progressbible-orgs.service';
import { buildOrgList, buildPbOrg } from './progressbible-orgs.test-fixtures';

const databaseState = vi.hoisted(() => ({ db: undefined as unknown }));
vi.mock('@/db', () => ({
  get db() {
    return databaseState.db;
  },
}));

// Real queries, but markRemoved can be made to fail once to prove the sync rolls back.
vi.mock('./progressbible-orgs.repository', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./progressbible-orgs.repository')>();
  return { ...actual, markRemoved: vi.fn(actual.markRemoved) };
});

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

let client: PGlite;

interface OrgRow {
  pb_org_id: number;
  name: string;
  first_seen_at: Date;
  last_seen_at: Date;
  removed_at: Date | null;
}

async function rows(): Promise<OrgRow[]> {
  const result = await client.query<OrgRow>(
    'SELECT pb_org_id, name, first_seen_at, last_seen_at, removed_at FROM progressbible_orgs ORDER BY pb_org_id'
  );
  return result.rows;
}

beforeAll(async () => {
  client = new PGlite();
  databaseState.db = drizzle(client, { schema });
  await migrate(drizzle(client), {
    migrationsFolder: fileURLToPath(new URL('../../db/migrations', import.meta.url)),
  });
}, 60000);

beforeEach(async () => {
  await client.exec('TRUNCATE progressbible_orgs');
});

afterAll(async () => client.close());

describe('progressbible-orgs repository (PGlite)', () => {
  it('inserts new organizations and refreshes existing ones without touching first_seen_at', async () => {
    const day1 = new Date('2026-12-01T00:00:00Z');
    const day2 = new Date('2026-12-02T00:00:00Z');
    await repo.upsertSeenOrgs([buildPbOrg(1), buildPbOrg(2)], day1);
    await repo.markRemoved([2], day1);

    await repo.upsertSeenOrgs([buildPbOrg(2, { name: 'Renamed' }), buildPbOrg(3)], day2);

    const stored = await rows();
    expect(stored.map((r) => [r.pb_org_id, r.name, r.removed_at])).toEqual([
      [1, 'Organization 1', null],
      [2, 'Renamed', null], // seen again: renamed and restored
      [3, 'Organization 3', null],
    ]);
    const two = stored.find((r) => r.pb_org_id === 2)!;
    expect(two.first_seen_at).toEqual(stored.find((r) => r.pb_org_id === 1)!.first_seen_at);
    expect(two.last_seen_at.getTime()).toBeGreaterThan(two.first_seen_at.getTime());
  });

  it('lists every organization, removed ones included, in ID order', async () => {
    await repo.upsertSeenOrgs([buildPbOrg(5), buildPbOrg(1)], new Date());
    await repo.markRemoved([5], new Date());

    const result = await repo.listOrgs();

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.map((o) => [o.pbOrgId, o.removedAt !== null])).toEqual([
        [1, false],
        [5, true],
      ]);
    }
  });

  it('writes lists larger than one statement chunk', async () => {
    const many = Array.from({ length: 2_500 }, (_, i) => buildPbOrg(i + 1));

    expect((await repo.upsertSeenOrgs(many, new Date())).ok).toBe(true);
    expect(
      (
        await repo.markRemoved(
          many.slice(0, 1_500).map((o) => o.id),
          new Date()
        )
      ).ok
    ).toBe(true);

    const counts = await client.query<{ total: number; removed: number }>(
      'SELECT count(*)::int AS total, count(removed_at)::int AS removed FROM progressbible_orgs'
    );
    expect(counts.rows[0]).toEqual({ total: 2_500, removed: 1_500 });
  });
});

describe('syncProgressBibleOrgs against a real database (PGlite)', () => {
  it('loads the list, then marks a dropped org removed and restores it when it returns', async () => {
    const first = await syncProgressBibleOrgs(async () =>
      ok(buildOrgList([buildPbOrg(1), buildPbOrg(2), buildPbOrg(3)]))
    );
    expect(first).toEqual(
      ok({ received: 3, added: 3, renamed: 0, restored: 0, removed: 0, skipped: 0 })
    );

    const second = await syncProgressBibleOrgs(async () =>
      ok(buildOrgList([buildPbOrg(1), buildPbOrg(3, { name: 'Org Three' })]))
    );
    expect(second).toEqual(
      ok({ received: 2, added: 0, renamed: 1, restored: 0, removed: 1, skipped: 0 })
    );
    expect((await rows()).map((r) => [r.pb_org_id, r.removed_at !== null])).toEqual([
      [1, false],
      [2, true], // kept, not deleted
      [3, false],
    ]);

    const third = await syncProgressBibleOrgs(async () =>
      ok(buildOrgList([buildPbOrg(1), buildPbOrg(2), buildPbOrg(3, { name: 'Org Three' })]))
    );
    expect(third).toEqual(
      ok({ received: 3, added: 0, renamed: 0, restored: 1, removed: 0, skipped: 0 })
    );
    expect((await rows()).every((r) => r.removed_at === null)).toBe(true);
  });

  it('leaves the stored list untouched when ProgressBible sends nothing valid', async () => {
    await syncProgressBibleOrgs(async () => ok(buildOrgList([buildPbOrg(1), buildPbOrg(2)])));
    const before = await rows();

    const result = await syncProgressBibleOrgs(async () => ok(buildOrgList([], 5)));

    expect(result.ok).toBe(false);
    expect(await rows()).toEqual(before);
  });

  it('rolls the whole sync back if a write fails part-way', async () => {
    await syncProgressBibleOrgs(async () => ok(buildOrgList([buildPbOrg(1), buildPbOrg(2)])));
    const before = await rows();
    vi.mocked(repo.markRemoved).mockResolvedValueOnce(err(ErrorCode.INTERNAL_ERROR));

    // Org 1 renamed and org 2 dropped: the rename is written, then marking 2 removed fails.
    const result = await syncProgressBibleOrgs(async () =>
      ok(buildOrgList([buildPbOrg(1, { name: 'New' })]))
    );

    expect(result).toEqual(err(ErrorCode.INTERNAL_ERROR));
    expect(await rows()).toEqual(before);
  });
});
