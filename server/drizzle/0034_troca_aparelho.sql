CREATE TABLE IF NOT EXISTS "sale_exchanges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sale_id" uuid NOT NULL,
	"sale_item_id" uuid,
	"old_product_id" uuid,
	"old_name" text DEFAULT '' NOT NULL,
	"old_serial" text,
	"old_price" numeric(12, 2) DEFAULT '0' NOT NULL,
	"old_device_status" text DEFAULT '' NOT NULL,
	"new_product_id" uuid,
	"new_name" text DEFAULT '' NOT NULL,
	"new_serial" text,
	"new_price" numeric(12, 2) DEFAULT '0' NOT NULL,
	"difference" numeric(12, 2) DEFAULT '0' NOT NULL,
	"reason" text DEFAULT '' NOT NULL,
	"user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "sale_exchanges" ADD CONSTRAINT "sale_exchanges_sale_id_sales_id_fk" FOREIGN KEY ("sale_id") REFERENCES "public"."sales"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "sale_exchanges" ADD CONSTRAINT "sale_exchanges_user_id_profiles_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."profiles"("id") ON DELETE no action ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sale_exchanges_sale_id_idx" ON "sale_exchanges" USING btree ("sale_id");
