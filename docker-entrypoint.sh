#!/bin/sh
set -e

echo "Bootstrapping database roles/schemas..."
npx tsx src/db/scripts/bootstrap.ts || { echo "ERROR: db bootstrap failed"; exit 1; }

echo "Running setup (migrations + seeds)..."
SETUP_ENV=local npx tsx src/db/scripts/setup.ts || { echo "ERROR: db setup failed"; exit 1; }

echo "Creating pg-boss schema on a fresh local database (existing schemas are left unchanged)..."
NODE_ENV=development LOCAL_QUEUE_SCHEMA_INIT=1 npm run queue:init-local-schema || {
  echo "ERROR: local pg-boss schema initialization failed"
  exit 1
}

echo "Starting dev server..."
exec npx tsx watch src/index.ts
