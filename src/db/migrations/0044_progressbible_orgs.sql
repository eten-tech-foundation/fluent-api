CREATE TABLE "progressbible_orgs" (
	"pb_org_id" integer PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"first_seen_at" timestamp DEFAULT now() NOT NULL,
	"last_seen_at" timestamp DEFAULT now() NOT NULL,
	"removed_at" timestamp
);
