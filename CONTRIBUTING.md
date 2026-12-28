# Contributing Guide

Welcome to the Fluent API repository! This guide will help you understand the project structure and development process based on the actual codebase.

## Table of Contents

- [Project Structure](#project-structure)
- [Development Setup](#development-setup)
- [Adding a New Feature](#adding-a-new-feature)
- [Testing](#testing)
- [Database Changes](#database-changes)
- [Code Style](#code-style)
- [Pull Request Process](#pull-request-process)

## Project Structure

Code is organized by business domain under `src/domains/{domain}/`, each with its own
route, service, repository, types and policy files. Shared infrastructure lives in
`src/lib/`, `src/middlewares/` and `src/db/`. See [ARCHITECTURE.md](ARCHITECTURE.md) for the
layout, layer responsibilities and sub-domain leaf rules.

## Development Setup

1. **Install dependencies:**

   ```bash
   npm install
   ```

2. **Set up environment variables:**

   ```bash
   cp .env.example .env
   # Edit .env with your database credentials
   ```

   Required environment variables (see `src/env.ts`):

   ```env
   NODE_ENV=development
   PORT=9999
   LOG_LEVEL=info
   DATABASE_URL=postgresql://user:password@localhost:5432/dbname
   ```

3. **Set up a local database:**

   Install Postgres locally, create a database, and update your `.env`:

   ```env
   DATABASE_URL=postgresql://user:password@localhost:5432/scribe_dev
   ```

4. **Bootstrap roles, schemas, migrations, and seeds:**

   With `BOOTSTRAP_DATABASE_URL`, `MIGRATIONS_DATABASE_URL`, and `DATABASE_URL`
   set for your local Postgres database (the Compose entrypoint runs these
   automatically), run:

   ```bash
   npm run db:bootstrap && npm run db:setup
   ```

   `db:bootstrap` connects as a superuser to create `api_migrator` and
   `api_user`, assign schema ownership (`pgboss` owned by `api_user`), and
   grant privileges. `db:setup` runs Drizzle migrations, installs empty
   `pgboss` tables at the runtime schema version as `api_user`, and seeds
   reference data. Existing schema-26 databases are refused with a pointer to
   the explicit `queue:migrate-schema` command.

5. **Start development server:**

   ```bash
   npm run dev
   ```

6. **Run tests:**

   ```bash
   npm run test
   ```

## Adding a New Feature

Follow [ARCHITECTURE.md](ARCHITECTURE.md) for structure and
[docs/guides/code-standards.md](docs/guides/code-standards.md) for the rules every PR is
checked against. The **Users** domain (`src/domains/users/`) is the reference for
authentication (`authenticateUser`), authorization (`requirePermission` plus a domain
policy), and route and service tests.

1. **Database schema**: add your table(s) to `src/db/schema.ts`.
2. **Migration**: run `npm run db:generate <name>`, then `npm run db:migrate`.
3. **Domain folder**: create `src/domains/{feature}/`, or a leaf under an existing domain.
4. **Implementation**: add `{feature}.types.ts`, `.repository.ts`, `.service.ts` and `.route.ts`.
5. **Registration**: import the route file in `src/app.ts`.
6. **Tests**: service tests with a mocked repository, route tests with mocked services,
   and `*.integration.test.ts` (PGlite) for repository SQL.

## Testing

### Test Structure

We use **Vitest**. Tests sit next to the code they test:

- `*.test.ts` — service and route tests with mocked repository/service boundaries
- `*.integration.test.ts` — database-backed tests with real repository SQL (PGlite)

See [Testing Patterns](ARCHITECTURE.md#testing-patterns) and
[Database-Backed Integration Tests](ARCHITECTURE.md#database-backed-integration-tests).
Unit tests never mock `@/db` and never use `any` (FA-L6, FA-L7 in
[code-standards.md](docs/guides/code-standards.md)).

### Test Utilities

`src/test/utils/test-helpers.ts` provides `createMockContext()`, sample fixtures
(`sampleUsers`, `sampleProjects`, `sampleChapterAssignments`, …) and `resetAllMocks()`.
Prefer a small factory function over a partial cast (`{ id: 2 } as X`) when a test needs a
variant.

### Running Tests

```bash
npm run test                 # watch mode
npm run test -- --run        # single run
npm run test -- --coverage
```

## Database Changes

Migrations are managed with Drizzle Kit and live in `src/db/migrations/`.

### Creating a migration

Always generate migrations with a descriptive name. **Never rename migration files manually after generation** — this breaks the `_journal.json` tracking file and prevents migrations from running correctly.

```bash
npm run db:generate <descriptive_name>

# Example
npm run db:generate add_chapter_assignment_history_tracking
# Generates: src/db/migrations/000X_add_chapter_assignment_history_tracking.sql
```

This automatically updates `_journal.json` with the correct tag.

### Applying migrations

```bash
npm run db:migrate
```

### Viewing your database

```bash
npm run db:studio
```

### Environment variables

Database configuration is handled through environment variables in `src/env.ts`:

```env
DATABASE_URL=postgresql://user:password@localhost:5432/dbname
```

The app validates all required environment variables on startup and will fail if any are missing.

### pg-boss schema and dashboard versions

`pg-boss` and `@pg-boss/dashboard` are pinned as a compatible pair. The dashboard
release is built for a specific pg-boss schema version; when bumping pg-boss
across a schema version, bump the dashboard to its matching release in the same
change. Current pair: pg-boss 12.38.2 / schema 46 and dashboard 1.13.1.

Schema changes are operator-controlled. API and worker processes set
`createSchema: false` and `migrate: false`; neither installs nor upgrades pg-boss
tables at startup, keeping upgrade timing and `CREATE INDEX CONCURRENTLY` builds
operator-controlled. Fresh databases install empty `pgboss` tables at schema 46
during `npm run db:setup` (or `db:setup:dev` / `db:setup:qa`, after `db:bootstrap`
or `db:provision:<env>` creates the `pgboss` schema owned by `api_user`). That
step leaves schema 46 untouched and refuses schema 26 or partial unversioned
schemas.

For existing schema-26 databases, use `WORKER_QUEUE_MIGRATION_DATABASE_URL` with
`npm run queue:migrate-schema` to inspect, and append `-- --apply` to apply. The
apply connection must log in as the owner of `pgboss` (currently `api_user`).
The script checks that the connected role matches the schema owner, runs
`pg-boss doctor --schema pgboss` after apply and when re-run against schema 46
(exiting non-zero with rebuild SQL if an index build failed), but does not
validate ownership of every existing object or enforce the role name itself.
Before applying, verify that the schema and all existing pg-boss relations,
partitions, sequences, types, and routines are owned by `api_user` so the
runtime can maintain objects and queue-stat partitions created by the migration.
Follow the [queue cutover procedure](docs/runbooks/worker-dead-letter-queues.md#schema-cutover).
Stop API and worker processes before applying and keep live traffic paused
until controlled validation succeeds.

Set `WORKER_QUEUE_MIGRATION_DATABASE_URL` explicitly for the maintenance
command; the script never loads `.env` or falls back to `DATABASE_URL`.

Compose also keeps separate named `node_modules` volumes for the API and worker.
After a dependency change, rebuilding the image alone may leave the old
dependencies mounted in those volumes. To refresh them safely, stop Compose
without `-v`, remove only the two Compose module volumes, then rebuild and start:

```bash
docker compose down
docker volume ls # identify this Compose project's fluent-api-node-modules and fluent-worker-node-modules volumes
docker volume rm <api-node-modules-volume> <worker-node-modules-volume>
docker compose up --build
```

Do not remove the `fluent-pgdata` volume; `docker compose down -v` deletes the
local database.

#### Accessing the queue dashboard

The API serves the dashboard at `<API origin>/admin/queues`. Use the scheme,
host and port of `BETTER_AUTH_URL` and drop its path. For example, if
`BETTER_AUTH_URL=http://localhost:9999/api/auth`, open
[http://localhost:9999/admin/queues](http://localhost:9999/admin/queues).
The dashboard has no login page or link in fluent-web.

1. **Sign in to fluent-web as an active SuperAdmin.**
   - **Local** — `npm run db:setup` seeds `sa@fluent.local` and prints the
     credentials when setup finishes. See [the local seed config](src/db/env-configs/local.ts).
   - **Dev, QA and Prod** — Use an account with the global `SuperAdmin` role.
     An authorized operator can create one against the target environment's
     database with `npm run db:create-user -- <email> <password> <username> SuperAdmin`.
2. **Open `<API origin>/admin/queues` directly in the same browser profile.**
   The session cookie uses `SameSite=Lax`, which allows direct navigation.
   - **Local** — Cookies are scoped to the host across ports. Sign in at
     `http://localhost:5173` and open the dashboard on `http://localhost:9999`.
     Use `localhost` consistently. Mixing it with `127.0.0.1` loses the session.
   - **Hosted** — With `NODE_ENV=production`, Better Auth sets a secure cookie
     on `BETTER_AUTH_COOKIE_DOMAIN` (for example, `.fluent.bible`). Both the web
     and API hosts must share that domain and use HTTPS.
3. **Troubleshoot the response.**
   - **401 JSON** — There is no valid session for this host. Check the hostname
     and sign in again. The API does not redirect to a login page.
   - **403** — Check that the account is active and has the global SuperAdmin role.
     Submissions to restricted queues also return 403, even for SuperAdmins.
   - **Page loads but actions fail** — Check that the origin matches
     `BETTER_AUTH_URL` exactly. Form submissions from an alternate origin
     (such as the default Azure host instead of the custom domain) can fail.

Every dashboard request, including assets, data requests and form actions,
passes through `authenticateUser` and `requireSuperAdmin`. The API embeds the
dashboard without basic auth or a standalone deployment.

The dashboard still displays Send for USFM exports. The API blocks raw
submissions, schedules and dead-letter routing to `usfm-export` and the
internal scheduler queue that can forward jobs to it.
An existing failed source job can be retried with its original payload.
For a new USFM export the recipient must use
`POST /project-units/{projectUnitId}/usfm/async`. That route checks project
access and binds the request to the signed-in user.

### ⚠️ Rules

- Always use `npm run db:generate <name>` — never rename `.sql` files after generation
- Never edit an existing migration file — create a new one instead
- Every schema change must have a corresponding migration file committed alongside it
- Always run and verify migrations locally before pushing

## Code Style

### ESLint and Prettier

The project uses ESLint with `@antfu/eslint-config` and Prettier:

```bash
# Check linting
npm run lint

# Fix linting issues
npm run lint:fix

# Format code
npm run format

# Check formatting
npm run format:check
```

### TypeScript

- Strict TypeScript configuration (`npm run typecheck`)
- `interface` for object shapes, `type` for unions, aliases and `z.infer<>`; see
  [interface vs type](docs/guides/code-standards.md#interface-vs-type)
- No `any`; use `unknown` and narrow

### Naming Conventions

- **Files**: `kebab-case` (e.g., `chapter-assignments.service.ts`, `user-projects.route.ts`)
- **Functions**: `camelCase` (e.g., `getAllTasks`, `createTask`)
- **Variables**: `camelCase` (e.g., `projectUnit`, `userId`)
- **Constants**: `UPPER_SNAKE_CASE` (e.g., `ZOD_ERROR_CODES`)

### Import Organization

Import order is enforced by `perfectionist/sort-imports`; run `npm run lint:fix`.

## Pull Request Process

1. **Fork the repository** and create a feature branch
2. **Make your changes** following the guidelines above
3. **Add tests** for new functionality
4. **Run `npm run verify`** and walk the FA-R checklist (see [Before Opening a PR](#before-opening-a-pr))
5. **Submit a pull request** with a clear description

### Commit Messages

Use conventional commits format:

```
feat: add user management endpoints
fix: resolve database connection issue
docs: update API documentation
test: add tests for user handler
refactor: simplify route error handling
```

### Before Opening a PR

```bash
npm run verify   # lint, format check, typecheck, tests, dead code, docs structure, build
```

Then walk the FA-R checklist in
[docs/guides/code-standards.md](docs/guides/code-standards.md#before-opening-a-pr).

## Getting Help

- Check the [README.md](./README.md) for basic setup
- Use `src/domains/users/` as the reference implementation
- Open an issue for bugs or feature requests

## Additional Resources

- [Hono Documentation](https://hono.dev/)
- [Drizzle ORM Documentation](https://orm.drizzle.team/)
- [Vitest Documentation](https://vitest.dev/)
- [Zod Documentation](https://zod.dev/)
- [Stoker Documentation](https://www.npmjs.com/package/stoker)

Happy coding! 🚀
