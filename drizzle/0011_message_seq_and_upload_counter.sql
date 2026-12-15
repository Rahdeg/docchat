ALTER TYPE "public"."usage_counter_kind" ADD VALUE 'upload';--> statement-breakpoint
DROP INDEX "message_chat_id_created_at_idx";--> statement-breakpoint
-- Edited by hand: adding the column as an identity straight away would number existing messages
-- in the order they sit on disk (an edited one moves). Number them in conversation order first,
-- then make it an identity that carries on from there. ADD COLUMN locks the table until the
-- migration commits, so no message is written in between.
ALTER TABLE "message" ADD COLUMN "seq" bigint;--> statement-breakpoint
UPDATE "message" SET "seq" = "ordered"."n" FROM (SELECT "id", row_number() OVER (ORDER BY "created_at", "id") AS "n" FROM "message") AS "ordered" WHERE "ordered"."id" = "message"."id";--> statement-breakpoint
ALTER TABLE "message" ALTER COLUMN "seq" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "message" ALTER COLUMN "seq" ADD GENERATED ALWAYS AS IDENTITY (sequence name "message_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1);--> statement-breakpoint
SELECT setval('"message_seq_seq"', (SELECT coalesce(max("seq"), 0) + 1 FROM "message"), false);--> statement-breakpoint
CREATE INDEX "message_chat_id_seq_idx" ON "message" USING btree ("chat_id","seq");
