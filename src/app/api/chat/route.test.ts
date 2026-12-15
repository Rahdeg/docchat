import { APICallError, simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ABOUT_ANSWER } from "@/features/chat/about";
import { AI_LIMIT_MESSAGE, TIMEOUT_MESSAGE } from "@/features/chat/message";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  consumeQuestion: vi.fn(),
  releaseReservation: vi.fn(),
  ensureChat: vi.fn(),
  saveUserMessage: vi.fn(),
  deleteMessagesAfter: vi.fn(),
  saveAnswer: vi.fn(),
  listMessages: vi.fn(),
  listReadyDocuments: vi.fn(),
  searchPassages: vi.fn(),
  recordGeneration: vi.fn(),
  models: {
    answer: { id: "test/answer", model: undefined as unknown },
    rewrite: { id: "test/rewrite", model: undefined as unknown },
    judge: { id: "test/judge", model: undefined as unknown },
  },
}));

vi.mock("@clerk/nextjs/server", () => ({ auth: mocks.auth }));
vi.mock("@/server/rate-limit", () => ({
  consumeQuestion: mocks.consumeQuestion,
  releaseReservation: mocks.releaseReservation,
}));
vi.mock("@/features/chat/mutations", () => ({
  ensureChat: mocks.ensureChat,
  saveUserMessage: mocks.saveUserMessage,
  deleteMessagesAfter: mocks.deleteMessagesAfter,
  saveAnswer: mocks.saveAnswer,
}));
vi.mock("@/features/chat/queries", () => ({ listMessages: mocks.listMessages }));
vi.mock("@/features/documents/queries", () => ({ listReadyDocuments: mocks.listReadyDocuments }));
vi.mock("@/server/ai/retrieve", () => ({ searchPassages: mocks.searchPassages }));
vi.mock("@/server/ai/usage", () => ({ recordGeneration: mocks.recordGeneration }));
vi.mock("@/server/ai/models", () => ({
  MIN_SIMILARITY: 0.55,
  chatConfig: { models: mocks.models, limits: { minIntervalMs: 0, maxRetries: 0 } },
}));

const { POST } = await import("./route");

const alice = "user_alice";
const chatId = "6f1c2d3e-4a5b-4c6d-8e7f-9a0b1c2d3e4f";
const questionId = "0b6f3a4e-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
const question = "How much notice does my landlord need to give before raising the rent?";
const clause =
  "7.3 Any increase applies from the next rent payment date. 7.4 The Landlord must give the " +
  "Tenant not less than one month’s notice in writing of any rent increase.";

const passage = (n: number, content: string) => ({
  chunkId: `00000000-0000-4000-8000-00000000000${n}`,
  documentId: "11111111-1111-4111-8111-111111111111",
  name: "Tenancy agreement.pdf",
  mimeType: "application/pdf",
  hasFile: true,
  page: 3,
  content,
  startOffset: 0,
  endOffset: content.length,
  similarity: 0.7,
});
const passages = [passage(1, "5.1 The rent is 1,150 pounds a month."), passage(2, clause)];

function body(overrides: Record<string, unknown> = {}) {
  return {
    chatId,
    trigger: "submit-message",
    message: { id: questionId, role: "user", parts: [{ type: "text", text: question }] },
    ...overrides,
  };
}

const ask = (text: string) => ({ id: questionId, role: "user", parts: [{ type: "text", text }] });

function post(payload: unknown, signal?: AbortSignal) {
  return POST(
    new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    }),
  );
}

// The UI message chunks of a streamed (SSE) response.
async function chunks(response: Response): Promise<Record<string, unknown>[]> {
  const text = await response.text();
  return text
    .split("\n")
    .filter((line) => line.startsWith("data: ") && line !== "data: [DONE]")
    .map((line) => JSON.parse(line.slice(6)) as Record<string, unknown>);
}

const textOf = (all: Record<string, unknown>[]) =>
  all.flatMap((c) => (c.type === "text-delta" ? [c.delta as string] : [])).join("");

// A model that streams `text` in small pieces, as providers do.
function modelWriting(text: string) {
  const pieces = text.match(/[\s\S]{1,7}/g) ?? [];
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "text-start" as const, id: "t" },
          ...pieces.map((delta) => ({ type: "text-delta" as const, id: "t", delta })),
          { type: "text-end" as const, id: "t" },
          {
            type: "finish" as const,
            finishReason: { unified: "stop" as const, raw: undefined },
            usage: {
              inputTokens: {
                total: 900,
                noCache: 900,
                cacheRead: undefined,
                cacheWrite: undefined,
              },
              outputTokens: { total: 60, text: 60, reasoning: undefined },
            },
          },
        ],
      }),
    }),
  });
}

// What the Gemini API answers when a quota is used up.
function quotaError(quota = "GenerateRequestsPerDayPerProjectPerModel-FreeTier") {
  return new APICallError({
    message: "You exceeded your current quota.",
    url: "https://generativelanguage.googleapis.com/",
    requestBodyValues: {},
    statusCode: 429,
    responseBody: JSON.stringify({
      error: { code: 429, status: "RESOURCE_EXHAUSTED", details: [{ quotaId: quota }] },
    }),
    isRetryable: true,
  });
}

// What consumeQuestion held for the question: given back if the answer never starts.
const reservation = {
  userId: alice,
  events: ["e0000000-0000-4000-8000-000000000001"],
  counters: [{ subject: alice, kind: "question", day: "2026-11-14" }],
};

// Writes `text`, then fails mid-answer.
function modelFailingAfter(text: string) {
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: "text-start" as const, id: "t" },
          { type: "text-delta" as const, id: "t", delta: text },
          { type: "error" as const, error: new Error("socket hang up") },
        ],
      }),
    }),
  });
}

// Writes `text` (if any), then nothing more until the request is aborted, as a provider that has
// stopped responding does.
function modelHangingAfter(text: string) {
  return new MockLanguageModelV4({
    doStream: async ({ abortSignal }) => ({
      stream: new ReadableStream({
        start(controller) {
          if (text) {
            controller.enqueue({ type: "text-start", id: "t" });
            controller.enqueue({ type: "text-delta", id: "t", delta: text });
          }
          abortSignal?.addEventListener("abort", () => controller.error(abortSignal.reason));
        },
      }),
    }),
  });
}

// Lets onEnd, which runs after the stream closes, finish.
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const followUpHistory = [
  {
    id: "a0000000-0000-4000-8000-000000000001",
    role: "user",
    parts: [{ type: "text", text: "Can I keep a cat?" }],
  },
  {
    id: "a0000000-0000-4000-8000-000000000002",
    role: "assistant",
    parts: [{ type: "text", text: "Only with consent [1]." }],
  },
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockResolvedValue({ userId: alice });
  mocks.consumeQuestion.mockResolvedValue({ ok: true, questionsLeft: 29, reservation });
  mocks.releaseReservation.mockResolvedValue(undefined);
  mocks.ensureChat.mockResolvedValue({ id: chatId, userId: alice, title: "Rent" });
  mocks.saveUserMessage.mockResolvedValue(7);
  mocks.listMessages.mockResolvedValue([]);
  mocks.listReadyDocuments.mockResolvedValue([
    { id: "11111111-1111-4111-8111-111111111111", name: "Tenancy agreement.pdf" },
  ]);
  mocks.searchPassages.mockResolvedValue(passages);
  mocks.models.answer.model = modelWriting(
    "At least one month's notice in writing [2].\n\n<citations>\n" +
      '{"source": 2, "quote": "The Landlord must give the Tenant not less than one month\'s notice in writing of any rent increase."}\n' +
      "</citations>",
  );
});

describe("POST /api/chat", () => {
  it("returns 401 to signed-out visitors", async () => {
    mocks.auth.mockResolvedValue({ userId: null });

    expect((await post(body())).status).toBe(401);
    expect(mocks.ensureChat).not.toHaveBeenCalled();
  });

  it.each([
    ["a chat id that isn't a uuid", body({ chatId: "../x" })],
    ["an assistant message", body({ message: { id: questionId, role: "assistant", parts: [] } })],
    [
      "a too-short question",
      body({ message: { id: questionId, role: "user", parts: [{ type: "text", text: " a " }] } }),
    ],
    ["no body", null],
  ])("returns 400 for %s", async (_label, payload) => {
    expect((await post(payload)).status).toBe(400);
    expect(mocks.saveUserMessage).not.toHaveBeenCalled();
  });

  it.each([
    [
      { code: "QUESTIONS_PER_MINUTE", max: 5, retryAfterSeconds: 40 },
      "You're asking quickly. Try again in 40 seconds.",
    ],
    [
      { code: "QUESTIONS_PER_DAY", max: 30 },
      "You've used today's 30 questions. They reset at midnight UTC.",
    ],
    [
      { code: "GLOBAL_PAUSED" },
      "DocChat is very busy today, so new questions are paused until tomorrow. Your documents are safe.",
    ],
  ] as const)(
    "refuses %o with a typed 429 before any write, search or model call",
    async (failure, error) => {
      mocks.consumeQuestion.mockResolvedValue({ ok: false, failure });

      const response = await post(body());

      expect(response.status).toBe(429);
      expect(await response.json()).toEqual({ error, limit: failure });
      expect(mocks.consumeQuestion).toHaveBeenCalledWith(alice, { agent: false });
      expect(mocks.ensureChat).not.toHaveBeenCalled();
      expect(mocks.saveUserMessage).not.toHaveBeenCalled();
      expect(mocks.searchPassages).not.toHaveBeenCalled();
    },
  );

  it("refuses a question over MAX_QUESTION_CHARS before counting it", async () => {
    const long = "a".repeat(501);
    const response = await post(
      body({ message: { id: questionId, role: "user", parts: [{ type: "text", text: long }] } }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "Questions can be up to 500 characters. Try a shorter one.",
      limit: { code: "QUESTION_TOO_LONG", max: 500 },
    });
    expect(mocks.consumeQuestion).not.toHaveBeenCalled();
  });

  it("sends what's left of today's questions with the finished answer", async () => {
    mocks.consumeQuestion.mockResolvedValue({ ok: true, questionsLeft: 7, reservation });

    const sent = await chunks(await post(body()));

    expect(sent[0]).toEqual({ type: "start", messageId: expect.any(String) });
    expect(sent.at(-1)).toEqual({
      type: "finish",
      messageMetadata: { status: "complete", questionsLeft: 7 },
    });
  });

  describe("counting a question only once its answer starts", () => {
    it("keeps the count once the answer has streamed", async () => {
      await chunks(await post(body()));
      await settle();

      expect(mocks.consumeQuestion).toHaveBeenCalledWith(alice, { agent: false });
      expect(mocks.releaseReservation).not.toHaveBeenCalled();
    });

    it.each([
      ["fails", new Error("socket hang up")],
      ["times out", Object.assign(new Error("The operation timed out."), { name: "TimeoutError" })],
      ["refuses for quota", quotaError()],
    ])(
      "gives the question back when the model %s before writing anything",
      async (_label, error) => {
        mocks.models.answer.model = new MockLanguageModelV4({
          doStream: async () => {
            throw error;
          },
        });

        const all = await chunks(await post(body()));
        await settle();

        expect(all.some((c) => c.type === "error")).toBe(true);
        expect(mocks.releaseReservation).toHaveBeenCalledOnce();
        expect(mocks.releaseReservation).toHaveBeenCalledWith(reservation);
      },
    );

    it("gives it back when the search fails before any model call", async () => {
      mocks.searchPassages.mockRejectedValue(new Error("connection reset"));

      await chunks(await post(body()));
      await settle();

      expect(mocks.releaseReservation).toHaveBeenCalledWith(reservation);
    });

    it("keeps the count when the model fails after it started writing", async () => {
      mocks.models.answer.model = modelFailingAfter("The rent is ");

      const all = await chunks(await post(body()));
      await settle();

      expect(textOf(all)).toContain("The rent is");
      expect(mocks.releaseReservation).not.toHaveBeenCalled();
    });

    it("keeps the count for an answer written without the model", async () => {
      mocks.searchPassages.mockResolvedValue([]);

      await chunks(await post(body()));
      await settle();

      expect(mocks.releaseReservation).not.toHaveBeenCalled();
    });
  });

  describe("our own time limit", () => {
    // The SDK's total timeout is an AbortSignal.timeout: this one runs out when a test says.
    let timer: AbortController;
    beforeEach(() => {
      timer = new AbortController();
      vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timer.signal);
    });
    afterEach(() => {
      vi.restoreAllMocks();
    });
    const runOut = () =>
      timer.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));

    it.each([
      ["before the answer starts", "", []],
      ["partway through the answer", "The rent is ", ["text"]],
    ])("%s: an error, given back, saved as failed", async (_label, text, savedText) => {
      mocks.models.answer.model = modelHangingAfter(text);
      const response = await post(body());
      setTimeout(runOut, 30);

      const all = await chunks(response);
      await settle();

      expect(all).toContainEqual({ type: "error", errorText: TIMEOUT_MESSAGE });
      expect(all.some((c) => c.type === "abort")).toBe(false);
      // Never "complete", and it doesn't tell the browser a question was used.
      expect(all.find((c) => c.type === "finish")).toEqual({
        type: "finish",
        messageMetadata: { status: "failed" },
      });
      expect(mocks.releaseReservation).toHaveBeenCalledOnce();
      expect(mocks.releaseReservation).toHaveBeenCalledWith(reservation);
      expect(mocks.saveAnswer).toHaveBeenCalledOnce();
      const [, , saved, status] = mocks.saveAnswer.mock.calls[0]!;
      expect(status).toBe("failed");
      expect(
        (saved as { parts: { type: string }[] }).parts
          .map((p) => p.type)
          .filter((type) => type === "text"),
      ).toEqual(savedText);
    });

    it("keeps counting an answer the user stops after it started", async () => {
      mocks.models.answer.model = modelHangingAfter("The rent is ");
      const stop = new AbortController();
      const response = await post(body(), stop.signal);
      setTimeout(() => stop.abort(), 30);

      const all = await chunks(response);
      await settle();

      expect(all.some((c) => c.type === "abort")).toBe(true);
      expect(all.some((c) => c.type === "error")).toBe(false);
      expect(mocks.releaseReservation).not.toHaveBeenCalled();
      expect(mocks.saveAnswer.mock.calls[0]![3]).toBe("stopped");
    });
  });

  describe("giving a question back when the stream never starts", () => {
    it.each([
      ["listReadyDocuments", { documentIds: ["11111111-1111-4111-8111-111111111111"] }],
      ["ensureChat", {}],
      ["saveUserMessage", {}],
      ["deleteMessagesAfter", { trigger: "regenerate-message" }],
      ["listMessages", {}],
    ] as const)("when %s fails", async (step, overrides) => {
      const failure = new Error("connection terminated");
      mocks[step].mockRejectedValueOnce(failure);

      await expect(post(body(overrides))).rejects.toBe(failure);

      expect(mocks.consumeQuestion).toHaveBeenCalledOnce();
      expect(mocks.releaseReservation).toHaveBeenCalledOnce();
      expect(mocks.releaseReservation).toHaveBeenCalledWith(reservation);
      expect(mocks.saveAnswer).not.toHaveBeenCalled();
    });

    it("for a chat that isn't the user's", async () => {
      mocks.ensureChat.mockResolvedValue(null);

      expect((await post(body())).status).toBe(404);

      expect(mocks.releaseReservation).toHaveBeenCalledOnce();
    });

    it("still reports the first error if giving it back fails too", async () => {
      const failure = new Error("connection terminated");
      mocks.ensureChat.mockRejectedValueOnce(failure);
      mocks.releaseReservation.mockRejectedValueOnce(new Error("still down"));

      await expect(post(body())).rejects.toBe(failure);
    });
  });

  it("returns 404 for another user's chat, without saving or searching", async () => {
    mocks.auth.mockResolvedValue({ userId: "user_bob" });
    mocks.ensureChat.mockResolvedValue(null);

    const response = await post(body());

    expect(response.status).toBe(404);
    expect(mocks.ensureChat).toHaveBeenCalledWith("user_bob", chatId, expect.any(String), []);
    expect(mocks.saveUserMessage).not.toHaveBeenCalled();
    expect(mocks.searchPassages).not.toHaveBeenCalled();
  });

  it("creates the chat titled after the first question and saves it straight away", async () => {
    await chunks(await post(body()));

    expect(mocks.ensureChat).toHaveBeenCalledWith(
      alice,
      chatId,
      "How much notice does my landlord need to give before raising…",
      [],
    );
    expect(mocks.saveUserMessage).toHaveBeenCalledWith(alice, chatId, {
      id: questionId,
      role: "user",
      parts: [{ type: "text", text: question }],
    });
  });

  it("saves the chosen documents on the chat, so follow-ups and reloads keep them", async () => {
    await chunks(await post(body({ documentIds: [passages[0]!.documentId] })));

    expect(mocks.ensureChat).toHaveBeenCalledWith(alice, chatId, expect.any(String), [
      passages[0]!.documentId,
    ]);
  });

  it("ignores another user's document id and searches all of the user's documents", async () => {
    const bobsDocument = "99999999-9999-4999-8999-999999999999";

    await chunks(await post(body({ documentIds: [bobsDocument] })));

    expect(mocks.listReadyDocuments).toHaveBeenCalledWith(alice);
    expect(mocks.ensureChat).toHaveBeenCalledWith(alice, chatId, expect.any(String), []);
    expect(mocks.searchPassages).toHaveBeenCalledWith(
      expect.objectContaining({ userId: alice, documentIds: undefined }),
    );
  });

  it("keeps the user's own ready documents and drops the rest", async () => {
    const own = passages[0]!.documentId;

    await chunks(await post(body({ documentIds: [own, "99999999-9999-4999-8999-999999999999"] })));

    expect(mocks.ensureChat).toHaveBeenCalledWith(alice, chatId, expect.any(String), [own]);
    expect(mocks.searchPassages).toHaveBeenCalledWith(
      expect.objectContaining({ documentIds: [own] }),
    );
  });

  it("streams a cited answer, renumbered, with the quote found in the passage", async () => {
    const all = await chunks(await post(body({ documentIds: [passages[0]!.documentId] })));

    expect(mocks.searchPassages).toHaveBeenCalledWith({
      userId: alice,
      query: question,
      documentIds: [passages[0]!.documentId],
      limit: 5,
      minSimilarity: 0.55,
    });
    expect(textOf(all)).toBe("At least one month's notice in writing [1].");
    expect(all.find((c) => c.type === "data-passages")).toMatchObject({
      data: { query: question, passages },
    });
    const final = all.filter((c) => c.type === "data-citations").at(-1);
    expect(final).toMatchObject({
      data: { final: true, citations: [{ number: 1, source: 2, matched: true }] },
    });
    const [citation] = (final!.data as { citations: { start: number; end: number }[] }).citations;
    expect(clause.slice(citation!.start, citation!.end)).toBe(
      "7.4 The Landlord must give the Tenant not less than one month’s notice in writing of any rent increase.",
    );

    await vi.waitFor(() => expect(mocks.saveAnswer).toHaveBeenCalled());
    const [user, chat, saved, status] = mocks.saveAnswer.mock.calls[0]!;
    expect([user, chat, status]).toEqual([alice, chatId, "complete"]);
    expect(saved.parts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "text",
          text: "At least one month's notice in writing [1].",
        }),
        expect.objectContaining({ type: "data-citations", data: final!.data }),
      ]),
    );
    expect(mocks.recordGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ userId: alice, kind: "chat", model: "test/answer" }),
    );
  });

  it("answers 'don't say' without calling the model when no passage clears the floor", async () => {
    mocks.searchPassages.mockResolvedValue([]);
    const doStream = vi.fn();
    mocks.models.answer.model = new MockLanguageModelV4({ doStream });

    const all = await chunks(await post(body()));

    expect(doStream).not.toHaveBeenCalled();
    expect(mocks.recordGeneration).not.toHaveBeenCalled();
    expect(textOf(all)).toMatch(
      /^Your documents don't say anything about that\. Nothing in your documents \(Tenancy agreement\)/,
    );
    expect(all.filter((c) => c.type === "data-citations").at(-1)).toMatchObject({
      data: { final: true, citations: [] },
    });
    await vi.waitFor(() => expect(mocks.saveAnswer).toHaveBeenCalled());
    expect(mocks.saveAnswer.mock.calls[0]![3]).toBe("complete");
  });

  it("streams the model's one-line 'don't say' for an unrelated question, citing nothing", async () => {
    mocks.models.answer.model = modelWriting("Your documents don't say anything about that. [1]");

    const all = await chunks(await post(body({ message: ask("What's the capital of France?") })));

    expect(textOf(all)).toBe("Your documents don't say anything about that.");
    expect(all.filter((c) => c.type === "data-citations").at(-1)).toMatchObject({
      data: { final: true, citations: [] },
    });
  });

  it.each(["are you fraudstar", "Are you a fraudster?", "What can you do?", "Who are you?"])(
    "answers %j with the line about DocChat, without searching or calling a model",
    async (text) => {
      const doStream = vi.fn();
      mocks.models.answer.model = new MockLanguageModelV4({ doStream });

      const all = await chunks(await post(body({ message: ask(text) })));

      expect(textOf(all)).toBe(ABOUT_ANSWER);
      expect(mocks.searchPassages).not.toHaveBeenCalled();
      expect(doStream).not.toHaveBeenCalled();
      expect(mocks.recordGeneration).not.toHaveBeenCalled();
      expect(all.some((c) => c.type === "data-passages" || c.type === "data-citations")).toBe(
        false,
      );
      await vi.waitFor(() => expect(mocks.saveAnswer).toHaveBeenCalled());
      const [, , saved, status] = mocks.saveAnswer.mock.calls[0]!;
      expect(status).toBe("complete");
      expect(saved.parts).toEqual([expect.objectContaining({ type: "text", text: ABOUT_ANSWER })]);
    },
  );

  it.each([
    ["the daily quota", quotaError()],
    ["a per-minute rate limit", quotaError("GenerateRequestsPerMinutePerProjectPerModel-FreeTier")],
  ])(
    "when the answer model refuses for %s, keeps the question, saves no answer and says so",
    async (_label, error) => {
      mocks.models.answer.model = new MockLanguageModelV4({
        doStream: async () => {
          throw error;
        },
      });

      const response = await post(body());
      const all = await chunks(response);

      expect(response.status).toBe(200);
      expect(mocks.saveUserMessage).toHaveBeenCalled();
      expect(all).toContainEqual({ type: "error", errorText: AI_LIMIT_MESSAGE });
      expect(all.some((c) => c.type === "finish")).toBe(false);
      // onEnd runs after the stream closes: give it the chance to (wrongly) save.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(mocks.saveAnswer).not.toHaveBeenCalled();
      expect(mocks.recordGeneration).not.toHaveBeenCalled();
    },
  );

  it("says the same when the embedding provider refuses the search for quota", async () => {
    mocks.searchPassages.mockRejectedValue(quotaError());

    const all = await chunks(await post(body()));

    expect(mocks.saveUserMessage).toHaveBeenCalled();
    expect(all).toContainEqual({ type: "error", errorText: AI_LIMIT_MESSAGE });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.saveAnswer).not.toHaveBeenCalled();
  });

  it("still saves a failed answer for other errors", async () => {
    mocks.models.answer.model = new MockLanguageModelV4({
      doStream: async () => {
        throw new Error("socket hang up");
      },
    });

    const all = await chunks(await post(body()));

    expect(all).toContainEqual({
      type: "error",
      errorText: "Something went wrong while writing the answer. Try again.",
    });
    await vi.waitFor(() => expect(mocks.saveAnswer).toHaveBeenCalled());
    expect(mocks.saveAnswer.mock.calls[0]![3]).toBe("failed");
  });

  it("drops a citation to a source that wasn't retrieved", async () => {
    mocks.models.answer.model = modelWriting("Rent is monthly [1]. Pets are fine [7].");

    const all = await chunks(await post(body()));

    expect(textOf(all)).toBe("Rent is monthly [1]. Pets are fine.");
    expect(all.filter((c) => c.type === "data-citations").at(-1)).toMatchObject({
      data: { citations: [{ number: 1, source: 1, matched: false }] },
    });
  });

  it("on Try again, replaces the answers after the question", async () => {
    mocks.saveUserMessage.mockResolvedValue(42);

    await chunks(await post(body({ trigger: "regenerate-message" })));

    expect(mocks.deleteMessagesAfter).toHaveBeenCalledWith(alice, chatId, 42);
  });

  it("searches a follow-up that reads as standalone as asked, without a rewrite call", async () => {
    const followUp = "Can I keep a dog at the property?";
    mocks.listMessages.mockResolvedValue([
      ...followUpHistory,
      { id: questionId, role: "user", parts: [{ type: "text", text: followUp }] },
    ]);
    const doGenerate = vi.fn();
    mocks.models.rewrite.model = new MockLanguageModelV4({ doGenerate });

    await chunks(await post(body({ message: ask(followUp) })));

    expect(doGenerate).not.toHaveBeenCalled();
    expect(mocks.searchPassages).toHaveBeenCalledWith(expect.objectContaining({ query: followUp }));
  });

  it("rewrites a follow-up into a standalone query before searching", async () => {
    mocks.listMessages.mockResolvedValue([
      {
        id: "a0000000-0000-4000-8000-000000000001",
        role: "user",
        parts: [{ type: "text", text: "Can I keep a cat?" }],
      },
      {
        id: "a0000000-0000-4000-8000-000000000002",
        role: "assistant",
        parts: [{ type: "text", text: "Only with consent [1]." }],
      },
      { id: questionId, role: "user", parts: [{ type: "text", text: "And a dog?" }] },
    ]);
    mocks.models.rewrite.model = new MockLanguageModelV4({
      doGenerate: async () => ({
        content: [{ type: "text", text: "Can I keep a dog at the property?" }],
        finishReason: { unified: "stop", raw: undefined },
        usage: {
          inputTokens: { total: 40, noCache: 40, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: 9, text: 9, reasoning: undefined },
        },
        warnings: [],
      }),
    });

    await chunks(
      await post(
        body({
          message: { id: questionId, role: "user", parts: [{ type: "text", text: "And a dog?" }] },
        }),
      ),
    );

    expect(mocks.searchPassages).toHaveBeenCalledWith(
      expect.objectContaining({ query: "Can I keep a dog at the property?" }),
    );
    expect(mocks.recordGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "rewrite", model: "test/rewrite" }),
    );
  });
});
