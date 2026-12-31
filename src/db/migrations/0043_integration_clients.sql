CREATE TABLE "integration_client_keys" (
	"id" serial PRIMARY KEY NOT NULL,
	"client_id" integer NOT NULL,
	"key_hash" char(64) NOT NULL,
	"key_prefix" varchar(16) NOT NULL,
	"created_by" integer,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"last_used_at" timestamp,
	"expires_at" timestamp,
	"revoked_at" timestamp,
	CONSTRAINT "integration_client_keys_key_hash_unique" UNIQUE("key_hash")
);
--> statement-breakpoint
CREATE TABLE "integration_client_orgs" (
	"client_id" integer NOT NULL,
	"org_id" integer NOT NULL,
	"external_org_id" varchar(100),
	"granted_by" integer,
	"granted_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "integration_client_orgs_client_id_org_id_pk" PRIMARY KEY("client_id","org_id")
);
--> statement-breakpoint
CREATE TABLE "integration_clients" (
	"id" serial PRIMARY KEY NOT NULL,
	"slug" varchar(50) NOT NULL,
	"name" varchar(255) NOT NULL,
	"scopes" text[] DEFAULT '{}'::text[] NOT NULL,
	"disabled_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "integration_clients_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
ALTER TABLE "integration_client_keys" ADD CONSTRAINT "integration_client_keys_client_id_integration_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."integration_clients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_client_keys" ADD CONSTRAINT "integration_client_keys_created_by_users_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_client_orgs" ADD CONSTRAINT "integration_client_orgs_client_id_integration_clients_id_fk" FOREIGN KEY ("client_id") REFERENCES "public"."integration_clients"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_client_orgs" ADD CONSTRAINT "integration_client_orgs_org_id_organizations_id_fk" FOREIGN KEY ("org_id") REFERENCES "public"."organizations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "integration_client_orgs" ADD CONSTRAINT "integration_client_orgs_granted_by_users_id_fk" FOREIGN KEY ("granted_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_integration_client_keys_client" ON "integration_client_keys" USING btree ("client_id");--> statement-breakpoint
CREATE INDEX "idx_integration_client_keys_prefix" ON "integration_client_keys" USING btree ("key_prefix");--> statement-breakpoint
CREATE INDEX "idx_integration_client_orgs_org" ON "integration_client_orgs" USING btree ("org_id");