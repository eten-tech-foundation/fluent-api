# ProgressBible organization sync

Fluent keeps a copy of ProgressBible's authoritative organization list in the
`progressbible_orgs` table. ProgressBible owns the IDs and names; Fluent only reads them.

## Settings

| Variable                             | Required | Default                      | Notes                                                            |
| ------------------------------------ | -------- | ---------------------------- | ---------------------------------------------------------------- |
| `PROGRESSBIBLE_API_KEY`              | No       | —                            | Secret. Blank or unset turns the sync off; the API still starts. |
| `PROGRESSBIBLE_API_URL`              | No       | `https://api.progress.bible` | Must be HTTPS, or every sync fails without sending the key.      |
| `PROGRESSBIBLE_API_KEY_HEADER`       | No       | `X-DreamFactory-API-Key`     | ProgressBible's API runs on DreamFactory.                        |
| `PROGRESSBIBLE_ORG_SYNC_INTERVAL_MS` | No       | `86400000` (24 hours)        | How often each API instance refreshes the list.                  |

The list comes from `GET /api/v2/fluent/_table/view_api_Organization_v1`, one unpaged
request (about 1,450 organizations, roughly 105 KB, in December 2026).

## When it runs

- **API startup:** in the background, right after the server starts listening. It never
  delays or fails startup (see "Degraded startup" in `CONTEXT.md`).
- **Then every `PROGRESSBIBLE_ORG_SYNC_INTERVAL_MS`.** After a failure it retries in
  15 minutes instead (or the interval, if that is shorter). Runs never overlap.
- **On demand:** `npm run db:sync-progressbible-orgs` runs one sync and prints what changed.
  Use it to load the list into a database without starting the API.

Each API instance runs its own schedule. That is harmless: the writes give the same result
however often they run, and rows are written in ID order so concurrent runs don't deadlock.

## What a sync does

1. Fetches the list. Rows that fail validation (a non-numeric ID, a blank name) are skipped
   and logged at warn; a repeated ID keeps its first row and logs the repeat.
2. In one transaction:
   - inserts new organizations;
   - refreshes known ones (`name`, `last_seen_at`) and clears `removed_at` if they had
     been removed;
   - sets `removed_at` on stored organizations missing from the list. Rows are never
     deleted, so ProgressBible IDs stored elsewhere (such as
     `integration_client_orgs.external_org_id`) still resolve.
3. Logs a summary: received, added, renamed, restored, removed, skipped.

If ProgressBible can't be reached, answers with an error, or sends no valid organizations,
nothing is changed and the last good copy stays. The error is logged at warn, with the key
redacted. A failure part-way through rolls back the whole sync.

## Things to know

- **Names are not unique.** Six names were shared by more than one organization in
  December 2026, so only `pb_org_id` identifies an organization. Don't match ProgressBible
  organizations to Fluent organizations by name.
- **IDs are integers** (up to 7 digits), while `integration_client_orgs.external_org_id` is
  text, because it is shared by every integration client. Comparing them needs a cast.
- **Used to check external org IDs.** For integration clients flagged
  `--external-org-ids progressbible`, every external org ID granted must be in this table;
  removed organizations are accepted with a warning. See
  [external org IDs](../../integration-clients/README.md#external-org-ids).
