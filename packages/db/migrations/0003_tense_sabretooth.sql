CREATE TABLE "connector_secret" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_connector_id" uuid NOT NULL,
	"ciphertext" text NOT NULL,
	"iv" text NOT NULL,
	"auth_tag" text NOT NULL,
	"key_id" text NOT NULL,
	"scheme_version" integer NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "connector_secret_user_connector_unique" UNIQUE("user_connector_id")
);
--> statement-breakpoint
CREATE TABLE "subject" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" text NOT NULL,
	"user_connector_id" uuid NOT NULL,
	"external_id" text NOT NULL,
	"external_parent_id" text,
	"node_type" "node_type" NOT NULL,
	"name" text NOT NULL,
	"imported" boolean DEFAULT false NOT NULL,
	"processing_status" text DEFAULT 'pending' NOT NULL,
	"last_synced_at" timestamp,
	"deleted_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "subject_user_connector_external_unique" UNIQUE("user_connector_id","external_id"),
	CONSTRAINT "subject_processing_status_check" CHECK ("subject"."processing_status" in ('pending','discovering','inferring','embedding','matching','ready','error'))
);
--> statement-breakpoint
ALTER TABLE "connector_secret" ADD CONSTRAINT "connector_secret_user_connector_id_user_connector_id_fk" FOREIGN KEY ("user_connector_id") REFERENCES "public"."user_connector"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subject" ADD CONSTRAINT "subject_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subject" ADD CONSTRAINT "subject_user_connector_id_user_connector_id_fk" FOREIGN KEY ("user_connector_id") REFERENCES "public"."user_connector"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "subject_userConnectorId_idx" ON "subject" USING btree ("user_connector_id") WHERE "subject"."deleted_at" IS NULL;