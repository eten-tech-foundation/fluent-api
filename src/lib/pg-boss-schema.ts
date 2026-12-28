/** Fixed namespace shared by provisioning, pg-boss and the dashboard. */
export const PG_BOSS_SCHEMA = 'pgboss';

/** Runtime schema expected by the installed pg-boss 12.38.2/dashboard 1.13.1 pair. */
export const PG_BOSS_RUNTIME_SCHEMA_VERSION = 46;

/** The completed one-off worker policy migration remains pinned to pg-boss 12.1.1. */
export const PG_BOSS_POLICY_MIGRATION_SCHEMA_VERSION = 26;
