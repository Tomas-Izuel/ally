CREATE EXTENSION IF NOT EXISTS "pgcrypto";--> statement-breakpoint
CREATE TYPE "public"."connector_kind" AS ENUM('notion', 'gdrive');--> statement-breakpoint
CREATE TYPE "public"."node_type" AS ENUM('page', 'database', 'folder', 'file');--> statement-breakpoint
CREATE TABLE "connector" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" "connector_kind" NOT NULL,
	"name" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "connector_kind_unique" UNIQUE("kind")
);
