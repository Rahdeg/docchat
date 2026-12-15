import "server-only";

import { sql } from "drizzle-orm";
import { bigint, index, jsonb, pgTable, text, uuid } from "drizzle-orm/pg-core";

import { createdAt, id, updatedAt, userId } from "./columns";
import type { ChatMessagePart } from "@/features/chat/message";

import { messageFeedback, messageRole, messageStatus } from "./enums";

// AI SDK UIMessage parts (src/features/chat/message.ts): text, plus data-passages and
// data-citations on answers. Validated when read (validateUIMessages).
export type MessagePart = ChatMessagePart;

export const chat = pgTable(
  "chat",
  {
    id: id(),
    userId: userId(),
    title: text("title").notNull(),
    // The documents the chat searches, as last sent with a question; empty means all ready
    // documents. Not foreign keys: a removed document just drops out (src/features/chat/scope.ts).
    documentIds: uuid("document_ids")
      .array()
      .notNull()
      .default(sql`'{}'::uuid[]`),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("chat_user_id_idx").on(t.userId)],
);

export const message = pgTable(
  "message",
  {
    id: id(),
    chatId: uuid("chat_id")
      .notNull()
      .references(() => chat.id, { onDelete: "cascade" }),
    // Copied from the chat so every user-data table can be filtered by userId directly.
    userId: userId(),
    role: messageRole("role").notNull(),
    parts: jsonb("parts").$type<MessagePart[]>().notNull(),
    // Answers: whether generation finished, was stopped, or failed. User messages are complete.
    status: messageStatus("status").notNull().default("complete"),
    // The user's thumbs up or down on an answer.
    feedback: messageFeedback("feedback"),
    createdAt: createdAt(),
    // The order messages were saved in. A chat is read, and "after this question" decided, by
    // this and never by created_at: Postgres keeps microseconds and a JavaScript Date only
    // milliseconds, so a timestamp that has been through the server no longer equals its row's.
    seq: bigint("seq", { mode: "number" }).generatedAlwaysAsIdentity().notNull(),
  },
  (t) => [
    index("message_user_id_idx").on(t.userId),
    index("message_chat_id_seq_idx").on(t.chatId, t.seq),
  ],
);

export type Chat = typeof chat.$inferSelect;
export type NewChat = typeof chat.$inferInsert;
export type Message = typeof message.$inferSelect;
export type NewMessage = typeof message.$inferInsert;
export type MessageRole = Message["role"];
