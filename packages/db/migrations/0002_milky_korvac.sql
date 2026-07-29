CREATE TABLE "user_connector" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"connector_id" uuid NOT NULL,
	"credentials_ref" text NOT NULL,
	"sync_cursor" text,
	"workspace_id" text,
	"workspace_name" text,
	"last_synced_at" timestamp,
	"disconnected_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "user_connector" ADD CONSTRAINT "user_connector_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_connector" ADD CONSTRAINT "user_connector_connector_id_connector_id_fk" FOREIGN KEY ("connector_id") REFERENCES "public"."connector"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "user_connector_userId_idx" ON "user_connector" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "user_connector_active_unique" ON "user_connector" USING btree ("user_id","connector_id","workspace_id") WHERE "user_connector"."disconnected_at" IS NULL;