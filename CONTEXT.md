# Fluent API

Backend API for the Fluent Bible-translation platform: organizations run translation Projects whose Milestones move through workflow phases via Chapter Assignments, governed by scoped role grants.
Single context; this file is the glossary for the whole repo.

## Language

**Organization**:
A translation organization that owns projects and memberships. Users join an Organization via an `Org Member` anchor grant; a user may belong to several Organizations (the multi-org switcher).
_Avoid_: tenant, team, account

**Project**:
A source→target language-pair translation effort inside one Organization, grouping its books into Milestones.
_Avoid_: unit of work

**Milestone**:
A named group of books inside a Project (a `project_units` row) — e.g. "Gospel of Mark" under "Koli Kachi New Testament". Carries a `type` (`text` or `audio`), a `status`, and an optional `connectivityProfile`; owns the book links and Chapter Assignments beneath it.
_Avoid_: unit, project unit (legacy table name)

**Chapter Assignment**:
The unit of work inside a Milestone: one (milestone, bible, book, chapter) row carrying a workflow `status`, an `assignedUserId`, and an optional `peerCheckerId`.
_Avoid_: task, ticket

**Phase**:
A display grouping of `chapter_status` values shown on progress bars: Drafting (`draft`), Peer Check (`peer_check`), Community Review (`community_review`), Advanced Checks (`linguist_check` + `theological_check` + `consultant_check`), Complete (`complete`), plus Not Started (`not_started`).
_Avoid_: stage, step (the enum value is the status; the Phase is the UI grouping)

**Role Grant**:
A row in `user_roles` giving a user a Role at a scope: global (no org/project — SuperAdmin), org-scoped (`orgId` set — Org Member, Org Manager), or project-scoped (`orgId` + `projectId` set — Project Manager, Project Translator, Project Observer).
_Avoid_: permission, membership (Org Member is one specific Role Grant, not a synonym for all of them)

**Admin**:
Any role whose Role Grant is global — not tied to one Organization — and so reaches every Organization. SuperAdmin is the only Admin role today; more may follow. Org Manager is not an Admin.
_Avoid_: "admin" for an Org Manager or Project Manager

**Org Membership**:
A user's association with an Organization, recorded by an org-scoped Role Grant (the Org Member anchor). Every user who takes part in an Organization in any capacity — including on just one of its Projects — holds one. Removing it removes the user from all of that Organization's Projects and Chapter Assignments.
_Avoid_: "team", "seat"

**Org Role**:
What a member is within an Organization: Org Member or Org Manager. Distinct from a Project Role (Project Manager, Project Translator, Project Observer), of which a user holds at most one per Project.

**Deactivated User**:
A user who can no longer sign in and holds no Role Grants, but whose record and work history are kept. The normal way to "delete" a user who has accepted an invite. Only a user who never accepted their invite — and so has no data beyond their basic details — may be erased outright.
_Avoid_: "deleted user" for this state

**Seed User**:
An account created by the seed pipeline from an environment's spec — a `users` row plus its better-auth `auth_user`/`auth_account` credential rows and Role Grants.
_Avoid_: test user, fixture user

**Reference Data**:
Environment-neutral seeded rows identical across local/dev/qa: roles, RBAC permissions, languages, books, the IRV bible and its texts, pericope sets. Seeded by `setup.ts` steps 2–8.
_Avoid_: fixtures, static data

**Demo Spec**:
The declarative per-environment seed (`src/db/seeds/demo/` — `qa-spec.ts` for QA, `dev-spec.ts` shared by dev/local) describing the demo world: organizations, Seed Users, projects, milestones, and chapter assignments for stakeholder demos and QA.
_Avoid_: seed data (ambiguous — Reference Data is also seed data)

**Reconcile**:
What seed functions do on re-run: create-if-missing, update drifted fields (e.g., rotate a Seed User's password hash, backfill Role Grants), never delete.
_Avoid_: upsert (too generic), reset

**Reset**:
`db:reset:<env>` — drop the application schemas (`public`, `drizzle`, `pgboss`; never `ai`), re-run migrations, re-seed everything. A full clean slate: no non-seed data survives.
_Avoid_: reseed (ambiguous with Reconcile), refresh

**Degraded startup**:
The HTTP listener opens before external dependencies (pg-boss queue, R2 probes)
finish initializing, so a dependency outage at boot cannot take the site down.
While the queue is not ready, queue-dependent endpoints answer 503 and keep
retrying in the background.
_Avoid_: "warming up", "broken" — degraded is a deliberate, recoverable state,
not a failure.

**Dead-letter queue (DLQ)**:
Terminal destination queue named `<source>-dlq` holding jobs that exhausted
retries. The app monitors DLQ depth every minute but never consumes, replays,
or purges it — that is an operator action per the runbook.
_See_: docs/runbooks/worker-dead-letter-queues.md

**Worker (WebJob)**:
The continuous Azure WebJob under `App_Data/jobs/continuous/worker/` that runs
`standalone-worker.ts` on the same app service plan. It ships inside the API's
deployment package and resolves its dependencies from the app's own
`node_modules` — it does not carry a separate copy.
_Avoid_: "background service", "daemon" — it is a WebJob in the same deploy.
