# Integration clients

**Audience:** developers adding integration endpoints, and operators issuing keys.
**Status:** authentication implemented. No data endpoints yet; the ProgressBible
chapter-completions endpoint comes next.
**Related:** [`docs/permissions.md`](../../permissions.md#integration-clients) (auth chain and scopes),
`src/domains/integration-clients/`, `src/middlewares/integration-auth.ts`.

## What it is

Outside systems call the API under `/integrations/*` with their own API keys instead of a
user session. ProgressBible is the first client and Rev79 the second. Each client has:

- **Scopes** that decide which integration endpoints it may call (`completions:read`, …).
- **Org grants**: the organizations whose data it may read.
- **One or more keys.** Several can be active at once, so a key is rotated by issuing a new
  one, moving the client over, then revoking the old one.

`/integrations/*` is exempt from the session `authenticate` middleware. Each route uses
`requireIntegrationClient(scope)` instead, which puts the client on `c.var.integrationClient`.
`GET /integrations/v1/whoami` takes no scope and returns the caller's slug, scopes and allowed
org IDs, so a client can check its credentials.

## Tables

| Table                     | Holds                                                                                                                                                                        |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `integration_clients`     | One row per client: `slug` (unique, e.g. `progressbible`), `name`, `scopes text[]`, `external_org_id_source`, `disabled_at`. Disabling a client rejects all its keys.        |
| `integration_client_keys` | Keys: `key_hash` (SHA-256 hex, unique), `key_prefix` (first 12 characters, for logs), `created_by`, `last_used_at`, `expires_at`, `revoked_at`. The raw key is never stored. |
| `integration_client_orgs` | Org grants, primary key `(client_id, org_id)`: `external_org_id` (the client's own ID for the org, e.g. a ProgressBible org ID), `granted_by`, `granted_at`.                 |

Valid scopes are the `INTEGRATION_SCOPES` constant in `integration-clients.types.ts`, not a
Postgres enum. Adding a scope is a code change; no migration is needed.

`last_used_at` is written at most once a minute per key. A failed write is logged at warn
and doesn't block the request.

## Key format

`flk_` followed by base64url of 32 random bytes: 47 characters, e.g.
`flk_3q2-7wXyZ…`. Clients send it as `Authorization: Bearer flk_…`.

- Only the SHA-256 hash is stored. The full key is shown once, when it is issued.
- The first 12 characters (`flk_` + 8) are kept as `key_prefix`. Logs identify a key by
  this prefix and never contain the full key. Every accepted request logs the client slug,
  key prefix and route, so during a rotation you can see when the old key stops being used.

## Issue a key

```sh
npm run db:create-integration-key -- --client progressbible --name ProgressBible \
  --scopes completions:read --external-org-ids progressbible --orgs 3,7 --external-org-id 3=1234
```

- Creates the client if `--client` doesn't exist yet (`--name` defaults to the slug).
- `--name`, `--scopes` and `--external-org-ids`, when given, replace an existing client's
  settings. When omitted they are left alone, so issuing a second key doesn't change the
  client.
- `--orgs` adds org grants; existing grants are kept. `--external-org-id <orgId>=<id>` may
  be repeated, and each org must also be in `--orgs`.
- Client, grants and key are written in one transaction. An unknown org ID, or an
  external org ID that fails its check (below), fails the whole command.

### External org IDs

`--external-org-ids progressbible` records that the client's external org IDs are
ProgressBible organization IDs (`integration_clients.external_org_id_source`). From then on,
every `--external-org-id` given for that client is checked against the synced ProgressBible
list (`progressbible_orgs`; see
[organization sync](../progressbible-sync/reference/organization-sync.md)):

- It must be a positive whole number that is in the list. Anything else is refused, and the
  error names the IDs. On a fresh database, run `npm run db:sync-progressbible-orgs` first.
- An organization ProgressBible has since dropped (marked removed) is accepted, and the
  script prints a warning naming it.

`--external-org-ids none` turns the check off. A client without a source accepts any ID
scheme, so clients with their own IDs are unaffected. Grants made before a client was
flagged are not re-checked.

The script prints the key once, with a warning. Copy it straight into the client's secret
store, and don't paste it into tickets, chat or commits.

## Revoke a key

```sh
npm run db:revoke-integration-key -- --prefix flk_3q2-7wXy
```

The prefix is printed when the key is issued and appears in logs. If no unrevoked key has
that prefix, or more than one does, the script changes nothing and says why.

Not covered yet: an admin API or UI for clients, disabling a client (set `disabled_at` in
the database for now), and key expiry from the script (`expires_at` is checked but not set).
