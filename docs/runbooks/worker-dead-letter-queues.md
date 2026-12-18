# Worker dead-letter queues

Issue [#256](https://github.com/eten-tech-foundation/fluent-api/issues/256) follows
the retry handling added in [#212](https://github.com/eten-tech-foundation/fluent-api/pull/212).

## Decision

Keep dead-letter queues unconsumed and report their depth on API startup and every
60 seconds. A warning with `event=worker_dlq_depth` and `depth > 0` confirms that
retained jobs exist in a DLQ. Ordinary retry attempts remain in the source queue
and do not produce this signal. This is a backlog gauge, not an exactly-once
per-job event or a count of new failures.

The API runs the monitor because the export WebJob refuses to boot without R2.
Monitoring therefore continues when that worker cannot start. It uses the existing
Pino/Application Insights logger, needs no new service or fluent-platform change,
and stops its timer and waits up to five seconds for an active sweep. Shutdown
closes the HTTP listener first and drains that sweep concurrently, so the wait
never delays rejecting new connections, and pg-boss stops after it. A timeout logs
`worker_dlq_monitor_shutdown_timeout`; it does not cancel the database query.
Slow sweeps never overlap. Discovery failures and individual queue read failures
emit `worker_dlq_monitor_error`; a failure in one queue does not skip the others.
Queue reads run concurrently so one slow target does not delay healthy samples.

Every API replica reports independently. Treat depth as a gauge and use the latest
sample, not a sum of samples or instances. Production Application Insights requires
the existing `APPLICATIONINSIGHTS_CONNECTION_STRING`; without it, logs are local
only. The code emits telemetry; alert rules are provisioned per environment using
`infra/alerts/provision-queue-alerts.sh` — see
[Queue Monitoring & Alerts](queue-monitoring-alerts.md) for the rule set and
notification configuration.

### Shutdown timing

The API allows five seconds for the HTTP listener, active responses and DLQ
sweep to drain together. It then closes the dashboard pool (five seconds) and
stops pg-boss (45 seconds) in parallel. Allow **more than 50 seconds** from
signal delivery for both stages and process exit. A timeout or failure in
either pool logs an error and exits with status 1, even if only the dashboard
failed. Check the effective App Service grace period during hosted rollout.
For custom containers, the [App Service settings reference](https://learn.microsoft.com/en-us/azure/app-service/reference-app-settings#custom-containers)
lists a five-second default for `WEBSITES_CONTAINER_STOP_TIME_LIMIT`.

The continuous WebJob handles `SIGTERM`, `SIGINT` and creation of
`WEBJOBS_SHUTDOWN_FILE`. The worker checks the file on startup and watches
for changes at one-second intervals. Once notified, it waits up to five seconds
for USFM import recovery and up to 45 seconds for pg-boss to stop. That
45-second deadline includes pg-boss's 30-second grace for active handlers.
pg-boss stops polling before it drains those handlers.

The packaged `settings.job` requests 60 seconds via `stopping_wait_time`,
leaving about ten seconds for notification and exit. This setting applies
only to the worker. [Kudu shutdown behavior](https://github.com/projectkudu/kudu/wiki/WebJobs#graceful-shutdown)
depends on the type of restart. During hosted rollout, confirm the effective
limits and check for `Worker shut down` and `Shutdown completed` in the logs
before the host terminates either process.

## Queue convention

Use `ensureWorkerQueue(boss, name, options)` before sending or consuming jobs.
It preserves an existing source's custom `deadLetter` destination so retained
jobs in that queue remain visible to the monitor. Sources without a destination
use `<name>-dlq`. The destination is created or updated before enabling routing.
Export and AI retry settings stay at three retries with 60-second exponential
backoff. DBL queues keep their current retry settings (pg-boss defaults for new
queues). `usfm-import-materialize` retries reconciliation ten times with
60-second exponential backoff, then retains the job in its dead-letter queue
for inspection and replay. Replaying it does not fetch source Bible text again.

The USFM import recovery sweep runs at worker startup and every 60 seconds. It
recovers pending imports whose initial enqueue failed, but skips each Bible/book
pair with a queued/running materialization job or a retained entry in the source
queue's configured DLQ. This also applies after worker restarts. Other Bible/book
pairs continue normally. A failed queue inspection skips that sweep and retries
on the next interval; it never assumes an unreadable DLQ is empty.

After fixing the cause, an operator can replay the selected source job or enqueue
the reviewed payload, verify that the import completed, and then resolve the
retained failure as described below. The recovery sweep does not consume or remove
DLQ entries. If the import is still pending when an operator removes its retained
entry, or when pg-boss maintenance removes it after its retention expires, the
next sweep can start one more normal retry cycle. New DLQ entries retain the
existing minimum of 30 days; this is a cooldown based on retained evidence, not a
permanent attempt counter.

This applies to `usfm-export`, `ai-suggestions` (formerly
`ai-suggestion-trigger`), `usfm-import-materialize`, both `dbl-ingest-text`
queues, and `dbl-sync` when its
optional worker is registered. This change does not enable the DBL sync worker or
add a schedule. The monitor discovers all configured dead-letter targets plus
all existing `*-dlq` queues, including orphaned legacy queues. Future queues using
the helper are included on the next sweep.

The monitor only reads names, counts and the oldest creation time. It never fetches
jobs, acknowledges them, logs payloads, replays them, or deletes them. Each sample
has flat `event`, `queueName`, `depth`, `queuedCount`, `activeCount`,
`deferredCount`, and `oldestCreatedOn` dimensions. Depth counts every retained row,
including a row accidentally consumed by another process. Deferred jobs are also
queued, so adding those two counts would count them twice.

The query reads the `pgboss.job` parent table (including partitions) through the
existing pg-boss connection. It remains the exact live count; dashboard queue
statistics are periodically recorded snapshots and can lag a drain. A SQL
aggregate without `GROUP BY` reliably reports zero. Keep the integration test
when upgrading pg-boss or changing its configured schema.

## Retention and rollout

New DLQ entries have at least **30 days** of retention from arrival. Longer existing
queue retention is preserved. pg-boss maintenance removes unconsumed jobs after
`keep_until`; completed/cancelled/failed jobs are removed after
`completed_on + deletion_seconds`. Both DLQ settings have a 30-day minimum.
This corrects the assumption in the issue that pg-boss keeps jobs indefinitely.

### pg-boss schema upgrade and dashboard rollout

The API and WebJob use pg-boss **12.38.2**, paired with
`@pg-boss/dashboard` **1.13.1** (schema 46). The dashboard package must move
with pg-boss whenever its schema version changes. The API and worker set
`createSchema: false` and `migrate: false`; schema installation (`db:setup`) and
schema upgrades (`queue:migrate-schema`) both run out of band as the `pgboss`
owner (`api_user`) so upgrade timing and `CREATE INDEX CONCURRENTLY` index
builds stay operator-controlled rather than running during startup. With
`persistQueueStats: true` and `persistWarnings: true`, the runtime writes
periodic queue snapshots and warning events to PostgreSQL for dashboard
history. Both histories have 30-day retention. Allow for extra writes and
storage as the number of queues and warnings grows.

**Fresh databases:** `db:provision:<env>` (Dev/QA) or `npm run db:bootstrap`
(local) creates roles and an empty `pgboss` namespace owned by `api_user`;
`npm run db:setup` (and `db:setup:dev` / `db:setup:qa`, or Compose startup via
`docker-entrypoint.sh`) then installs `pgboss` schema 46 automatically when the
schema is empty, leaves an existing schema 46 untouched, and refuses to
auto-upgrade schema 26 or overwrite partial objects.

**Existing schema-26 databases:** Set `WORKER_QUEUE_MIGRATION_DATABASE_URL`
explicitly to a connection that logs in as the **`api_user` owner of `pgboss`**.
The migration command verifies the connected role matches the schema owner on
apply, runs `pg-boss doctor --schema pgboss` after apply and when re-run against
schema 46 (failing non-zero with rebuild SQL if any post-commit
`CREATE INDEX CONCURRENTLY` build was interrupted), and accepts only source
schema 26 or target schema 46. It does not validate ownership of every
pre-existing object or enforce the role name itself. Before applying, verify
that the schema and existing pg-boss relations, partitions, sequences, types, and
routines are also owned by `api_user`. If ownership differs, stop and reconcile
it through the approved provisioning process before migration so runtime
queue-stat partition maintenance succeeds. The detailed ownership query is in
the [database setup guide](../db-provisioning-and-setup.md#pg-boss-schema-lifecycle).
Do not rely on ambient config or fall back to `DATABASE_URL`; use the dedicated
variable only for the controlled migration command.

#### Schema cutover

1. Coordinate the maintenance window before merging to Development, cutting
   a QA tag or promoting to Production. Confirm the owner URL points to the
   target API and WebJob database. Run the [ownership preflight](../db-provisioning-and-setup.md#pg-boss-schema-lifecycle)
   and inspect the policies of any existing `usfm-export` and `ai-suggestions`
   queues. Hold deployments until the database is ready. The workflow does
   not enforce this check.
2. Block live traffic on every replica and hostname. Pause other producers,
   schedules, callbacks and dashboard writes. Drain queued, active, deferred
   and retrying business jobs and resolve pending imports. Stop all API, worker
   and maintenance processes. Record job IDs, states, acknowledgments and
   downstream activity, then take a restorable snapshot of the application
   and queue data together. Keep live admission closed through acceptance.
3. Complete any [legacy policy migration](#migrate-a-legacy-exclusive-policy)
   on schema 26. Keep processes stopped. With the owner URL exported as
   `WORKER_QUEUE_MIGRATION_DATABASE_URL`, inspect and apply the upgrade.
   Require a clean doctor report on the target before deployment.

   ```sh
   npm run queue:migrate-schema
   npm run queue:migrate-schema -- --apply
   npm run queue:migrate-schema
   ```

4. Validate the matching API and worker with disposable data, a test account
   and isolated storage. Startup enables scheduling, import recovery and
   cleanup even with HTTP traffic blocked. If live work or external effects
   cannot be excluded, run this validation on an isolated copy with production
   integrations disconnected and keep the target processes stopped.
   Check `/health`, open `/admin/queues` and follow one authorized test job
   from submission to completion by ID. A heartbeat alone cannot prove this.
5. Compare the inventory and external effects with the snapshot. Record
   acceptance and the UTC time before enabling live processing. Treat any
   startup with access to live work as reopening, even behind closed ingress.
   Start the matching build, verify both processes on the target, then
   restore traffic and producers. Confirm an authorized job completes on
   the target before promoting to another environment.

#### Schema rollback

Never run pg-boss 12.1.1 against schema 46. **If validation fails before
reopening**, stop both processes and verify that only disposable validation
work occurred. Remove test artifacts, restore the snapshot, verify schema 26
and start the previous build under the traffic freeze. If any live activity
is possible, use the procedure below.

**After reopening or if uncertain**, prefer a schema-46-compatible hotfix.
If reverting the schema is unavoidable, keep traffic blocked until reconciled.

1. Freeze producers again, stop processing and preserve a second snapshot,
   job history and provider receipts. Restore the original snapshot in
   isolation with workers disabled. Never overwrite the live database.
2. Compare application writes, source and DLQ jobs by ID, business key and
   attempt across the interval. Suppress restored jobs already completed or
   cancelled. Recover missing pending work once through authorized producers.
   Quarantine uncertain outcomes instead of blindly replaying them.
3. Match R2 objects (`export-<jobId>.zip`), issued download links and provider
   calls to authorized requests, including uploads before acknowledgment.
   A restore cannot undo them. Restrict orphaned objects, review cleanup and
   confirm downstream effects before retrying. Require operator sign-off on
   the reconciled database and a compatible build before reopening.

See [Accessing the queue dashboard](../../CONTRIBUTING.md#accessing-the-queue-dashboard)
for the sign-in steps and canonical URL. Check cookies, proxy headers, client
navigation, sparklines and actions in a real browser during rollout. Allow for
authentication and session lookups on every dashboard request, including assets
and data endpoints.

#### Dev rollout checklist (#394, #401, #402)

Record the build, date and outcome in the rollout issue for each check.
Keep payloads and credentials out of the evidence.

- [x] **Verified locally at `f795e56` (#401)** — API and worker started on
      schema 46 and processed a job end to end.
- [x] **Verified locally at `f795e56` (#402)** — A fluent-web SuperAdmin session
      carried over when navigating directly to `/admin/queues` and the dashboard worked.

Complete the following checks on hosted Dev before QA or Prod.

- [ ] Upgrade the Dev database from schema 26 to 46, confirm a clean doctor
      report, start both API and worker and verify an end-to-end job completes.
- [ ] Sign in to fluent-web as a SuperAdmin and navigate directly to
      `/admin/queues` on the canonical API origin. Verify the `.fluent.bible`
      cookie crosses subdomains. Check assets, data requests, history and form actions.
- [ ] Exhaust retries on a disposable non-export job. Check source and root
      lineage, then retry the failed source or send a reviewed replacement to the source
      queue. Verify completion before deleting the retained DLQ entry and
      confirm the next depth sample returns to baseline.

**Accepted audit gap:** Dashboard write actions (`Retry`, `Cancel`, `Resume`,
`Delete`, and `Send`) are gated by SuperAdmin authentication but are not
audited per acting user. Attribution of manual queue interventions relies on
operator incident notes until purpose-built audited endpoints are added.

#### pg-boss 12.1.1 → 12.38.2 upgrade review notes

- **`work()` options and queue defaults:** Worker registrations pass only
  `batchSize` and `pollingIntervalSeconds` (no deprecated `priority` fetch
  option). Default queue settings remain `partition: false`,
  `expire_seconds: 900`, `retention_seconds: 1209600` (14d), and
  `deletion_seconds: 604800` (7d); `ensureWorkerQueue` keeps the >=30-day DLQ
  floor.
- **`getQueueStats` behavior vs. live counts:** In pg-boss `12.38.2`, enabling
  `persistQueueStats: true` makes `getQueueStats(name)` return recorded 60s
  snapshot history from `pgboss.queue_stats` rather than live job counts, and
  with persistence disabled it serves TTL-cached counters (`pgboss.queue`, 1h TTL
  or 60s on `{ force: true }`, plus vacuum-backoff fallback). The 12.1.1 stale-counter
  bug is fixed. Previously a grouped query returned no row for a drained
  queue, leaving cached values intact. In 12.38.2 the query starts with all
  requested queue names, left joins the counts and substitutes zero for
  missing groups. Snapshots can still lag, so heartbeat and DLQ gauges use
  live `COUNT(*)` queries on `pgboss.job`.
- **Data and retention effects:** Existing rows keep their `keep_until` and
  `deletion_seconds` settings; the schema upgrade does not extend retention or
  re-enqueue jobs. Historical `queue_stats` trends and `warning` entries start
  accumulating only after the updated runtime starts.

Queue settings are copied into jobs when they are inserted. Updating the queue
does **not** rewrite existing source or DLQ rows, reset their clocks, recover
previous failures, or move old jobs to a new DLQ. In particular:

- Existing DLQ rows retain their original deadline (normally 14 days). Export
  evidence needed beyond that deadline to approved restricted storage before it
  expires. Do not assume rollout grants those rows another 30 days.
- AI/DBL jobs sent before their source had `deadLetter` still have no DLQ target.
  Inspect their failed source rows and per-attempt logs during rollout.
- Legacy export or AI queues with a different immutable policy are preserved, including
  completed/failed history. Resolve `worker_queue_policy_mismatch` on schema 26
  before upgrading. If discovered on schema 46, escalate for a reviewed repair.
  The legacy policy script refuses schema 46. New export and AI queues use
  `exclusive` as before.

There is no automated replay or application cleanup. pg-boss's existing maintenance
schedule controls when expired entries are removed. Preserve all queues during
rollback because existing jobs still need their DLQ destinations. An application-only
rollback requires a build compatible with the installed schema.

### Migrate a legacy exclusive policy

Inspect existing queues during cutover or when `worker_queue_policy_mismatch`
is reported. Apply only to queues still using `standard`. The script is pinned to pg-boss
**schema 26** (the schema used by pg-boss 12.1.1) and refuses another schema
version or queue name. It is a raw-SQL one-time migration and does not depend on
the installed pg-boss package version. It must run before upgrading schema 26
to 46. It uses `WORKER_QUEUE_MIGRATION_DATABASE_URL` explicitly, never `.env` or
the application's `DATABASE_URL`. Use the approved environment connection and
pg-boss schema owner.
Do not paste the connection string into logs or commit it.

1. With the owner URL exported as `WORKER_QUEUE_MIGRATION_DATABASE_URL`,
   inspect each existing queue with `npm run queue:migrate-policy -- usfm-export`
   or `npm run queue:migrate-policy -- ai-suggestions`.
   The result contains only the policy and retained/pending counts, not payloads.
2. Pause producers, including API replicas, scheduled producers and administrative
   scripts. Let queued, deferred and active jobs finish, or have an operator review
   and cancel specific jobs if appropriate. Then stop **all** workers and pg-boss
   maintenance processes for the maintenance window. Keep producers stopped.
3. Run `npm run queue:migrate-policy -- usfm-export --apply`.
   Repeat for `ai-suggestions` if its inspection showed a mismatch.
4. Inspect again and confirm `exclusive`. During a [schema cutover](#schema-cutover),
   keep all processes stopped and continue with the schema upgrade. For a
   standalone policy migration, restart workers and API replicas.
   Restarting clears pg-boss's cached policy. Verify a normal request completes
   and the mismatch warning no longer appears.

Both modes read the queue's current policy before locking, so an inspection and a
re-run after success take no lock at all. Only an apply that still has work to do
locks the queue and job tables, including partitions; it then re-reads the policy
under the lock and refuses any queued, deferred, retrying or active work. Lock
acquisition is limited to five seconds and statements to thirty seconds; an error
rolls back the whole migration. The maintenance window affects all queues because
the job table lock covers their partitions. Retry only after checking the reported
blocker.

No queue or job is deleted. The migration changes the queue's policy and retained
jobs' policy metadata so a later operator retry also respects singleton dedupe.
IDs, payloads, outputs, states, retry counters, routing and original deadlines stay
unchanged; DLQ rows are untouched. Dedicated partitions receive the exclusive
index; the shared partition's existing index is checked. Re-running after success
is a lock-free no-op. Do not switch back to a non-exclusive policy as an
application rollback; older binaries already expect exclusive dedupe.

## Investigate and recover

1. Confirm the queue and oldest timestamp from the latest depth sample. Check
   `worker_dlq_monitor_error` if a queue has stopped reporting. A warning on a
   nonzero backlog repeats every minute until that backlog is resolved or expires.
2. Inspect the destination's `id`, `data`, failure output and `created_on` using
   authorized, read-only database access. On schema 43 and newer, pg-boss stores
   new failures in `source_output`. Check `output` on older schemas and for
   entries retained across the upgrade. Migration does not backfill lineage
   or failure output. Check `keep_until` and keep payloads and errors private.
   The DLQ entry has its own ID. Follow `source_name` and `source_id` when
   present. Otherwise correlate source jobs and worker logs before acting.
   Payload equality alone cannot establish identity.
3. Fix the dependency/configuration problem and verify the worker can run. Review
   the job's current business state and idempotency before replay, especially AI
   requests that may already have produced external side effects.
4. Select a recovery path:

   **Via the admin dashboard (SuperAdmin):** open `/admin/queues`, inspect the
   retained DLQ job and follow **"Open source job"** / its lineage chain to
   confirm business state and idempotency before acting. Fix the underlying
   cause, then click **Retry job** on the failed source job. Retry preserves
   the original payload within that queue. Never retry the DLQ entry itself.
   If the source is already active or complete, reconcile the outcome first.

   If the source is gone, use **Send** for a reviewed replacement on the
   source queue, **except for USFM exports**. The authorized recipient must
   request a new export in their own session through
   `POST /project-units/{projectUnitId}/usfm/async`. Never supply `requestedBy`
   manually. Dashboard Send, schedules and dead-letter routing to the export
   queue or the internal scheduler are blocked even for SuperAdmins.

   The same rules apply to a manual retry or replacement. Verify completion
   before using **Delete** on the retained DLQ entry.

   No bulk drain/purge command is part of this runbook. Recovery is per-job and
   selective. Retained evidence continues to count until an operator resolves it
   or its retention expires.

## Application Insights queries

For a backlog alert, evaluate every minute over a 10-minute window and trigger
when the result has at least one row. Use the latest value per role and queue so
multiple API replicas and repeated samples do not inflate the count:

```kusto
traces
| where timestamp > ago(10m)
| where tostring(customDimensions.event) == "worker_dlq_depth"
| extend queueName = tostring(customDimensions.queueName),
         depth = toint(customDimensions.depth),
         oldestCreatedOn = todatetime(customDimensions.oldestCreatedOn)
| summarize arg_max(timestamp, *) by cloud_RoleName, queueName
| where depth > 0
| project timestamp, cloud_RoleName, queueName, depth, oldestCreatedOn
```

Alert separately on monitor failures; missing telemetry must not mean an empty queue:

```kusto
traces
| where timestamp > ago(10m)
| where tostring(customDimensions.event) == "worker_dlq_monitor_error"
| project timestamp, cloud_RoleName, cloud_RoleInstance,
          queueName = tostring(customDimensions.queueName),
          error = tostring(customDimensions.error)
```

For a missing-signal rule scoped to the API's Application Insights resource,
trigger when `samples == 0` (including when the API itself is down):

```kusto
traces
| where timestamp > ago(10m)
| where tostring(customDimensions.event) == "worker_dlq_depth"
| summarize samples = count()
| where samples == 0
```

On a workspace-scoped Logs view, use `AppTraces`, `TimeGenerated`, `Properties`,
`AppRoleName` and `AppRoleInstance` in place of the corresponding resource-scoped
names above. Bind rules to the environment's approved action group. This PR does
not create live alert resources or send notifications.
See the [Azure AppTraces table reference](https://learn.microsoft.com/en-us/azure/azure-monitor/reference/tables/apptraces)
for workspace column names.

## Local validation

The `Dead-letter queue integration` PR check runs against a fresh PostgreSQL 16
service. Unit tests cover non-destructive setup, retention, current AI routing, queue
discovery, structured logs, partial failures, timer recovery and shutdown.
The opt-in PostgreSQL suite uses the real pg-boss engine and export/AI worker
handlers, replacing only their external export/storage/AI dependencies and logger.
It checks failed retries, terminal routing, source and root IDs, retry of the
failed source, completion before DLQ deletion, and a return to zero depth.
It also checks payload and source output preservation, legacy rows, worker
timeout, retention expiry and the installed doctor's report for an unfinished
index build. A shutdown test verifies that the active handler finishes and
the next job stays queued. The suite verifies the schema-26-only policy migration refuses schema
46, then proves exclusive singleton-key dedupe on shared and dedicated queues.

This CI suite starts from a fresh current-version schema; upgrading an existing
schema-26 database is handled out of band via `queue:migrate-schema`.

Use a fresh, isolated PostgreSQL 16 container with a random loopback port:

```sh
docker run --name fluent-dlq-test -e POSTGRES_PASSWORD=dlq-local-test \
  -e POSTGRES_DB=fluent_dlq_test -p 127.0.0.1::5432 -d postgres:16-alpine
docker port fluent-dlq-test 5432
# Substitute the returned port. Never use the application's DATABASE_URL.
DLQ_TEST_DATABASE_URL=postgres://postgres:dlq-local-test@127.0.0.1:PORT/fluent_dlq_test \
  npm test -- --run src/lib/dead-letter-queues.integration.test.ts --maxWorkers=2
```

The suite refuses non-loopback hosts, another database name, or a database with
existing application queues. It leaves its synthetic evidence in that disposable
database for inspection. Use a fresh test database on subsequent runs. No R2,
fluent-ai, hosted database, alerting resource or production queue is accessed.
