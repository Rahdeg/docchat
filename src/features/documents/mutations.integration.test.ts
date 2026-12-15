import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

// The document limit's binding check against the real database: counting and inserting happen
// under a per-user lock, so concurrent uploads can't overshoot. Runs only with DATABASE_URL;
// modules load lazily so CI never connects.
describe.skipIf(!process.env.DATABASE_URL)("document limit (integration)", () => {
  const alice = `test_alice_${randomUUID()}`;

  let mutations: typeof import("./mutations");
  let dbModule: typeof import("@/server/db");
  let schema: typeof import("@/server/db/schema");
  let orm: typeof import("drizzle-orm");

  const upload = (name: string) => ({
    name,
    mimeType: "text/plain",
    sizeBytes: 1,
    blobPathname: `users/${alice}/${randomUUID()}-${name}`,
  });

  // The document limit alone, unless the test sets the day's uploads too.
  const upTo = (maxDocuments: number | null, uploadsPerDay: number | null = null) => ({
    maxDocuments,
    uploadsPerDay,
  });

  async function clear() {
    await dbModule.db.delete(schema.document).where(orm.eq(schema.document.userId, alice));
    await dbModule.db.delete(schema.usageCounter).where(orm.eq(schema.usageCounter.userId, alice));
  }

  async function documentsOf(userId: string) {
    return dbModule.db.$count(schema.document, orm.eq(schema.document.userId, userId));
  }

  beforeAll(async () => {
    mutations = await import("./mutations");
    dbModule = await import("@/server/db");
    schema = await import("@/server/db/schema");
    orm = await import("drizzle-orm");
  });

  beforeEach(clear);

  afterAll(async () => {
    await clear();
    await dbModule.db.$client.end();
  });

  it("lets exactly one of two simultaneous uploads take the last slot", async () => {
    await mutations.createDocument(alice, upload("one.txt"), upTo(3));
    await mutations.createDocument(alice, upload("two.txt"), upTo(3));

    const results = await Promise.all([
      mutations.createDocument(alice, upload("three-a.txt"), upTo(3)),
      mutations.createDocument(alice, upload("three-b.txt"), upTo(3)),
    ]);

    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([
      { ok: false, limit: { code: "DOCUMENT_LIMIT", max: 3 } },
    ]);
    expect(await documentsOf(alice)).toBe(3);
  });

  it("holds under a larger burst too", async () => {
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        mutations.createDocument(alice, upload(`${i}.txt`), upTo(3)),
      ),
    );

    expect(results.filter((r) => r.ok)).toHaveLength(3);
    expect(await documentsOf(alice)).toBe(3);
  });

  it("frees a slot when a document is deleted, and counts every state", async () => {
    const first = await mutations.createDocument(alice, upload("one.txt"), upTo(2));
    const second = await mutations.createDocument(alice, upload("two.txt"), upTo(2));
    if (!first.ok || !second.ok) throw new Error("setup failed");
    // A failed document still takes a slot.
    await dbModule.db
      .update(schema.document)
      .set({ status: "failed" })
      .where(orm.eq(schema.document.id, second.document.id));

    expect((await mutations.createDocument(alice, upload("three.txt"), upTo(2))).ok).toBe(false);
    await mutations.deleteDocument(alice, first.document.id);
    expect((await mutations.createDocument(alice, upload("three.txt"), upTo(2))).ok).toBe(true);
  });

  it("returns the existing row for a double submit, even at the limit", async () => {
    const values = upload("one.txt");
    const created = await mutations.createDocument(alice, values, upTo(1));

    const again = await mutations.createDocument(alice, values, upTo(1));

    expect(again).toEqual(created);
    expect(await documentsOf(alice)).toBe(1);
  });

  it("has no limit for an unlimited user (null)", async () => {
    for (let i = 0; i < 5; i += 1) {
      expect((await mutations.createDocument(alice, upload(`${i}.txt`), upTo(null))).ok).toBe(true);
    }
  });

  describe("uploads a day", () => {
    const usedUp = { ok: false, limit: { code: "UPLOADS_PER_DAY", max: 2 } };

    it("doesn't give one back when the document is deleted", async () => {
      for (const name of ["one.txt", "two.txt"]) {
        const created = await mutations.createDocument(alice, upload(name), upTo(3, 2));
        if (!created.ok) throw new Error("setup failed");
        await mutations.deleteDocument(alice, created.document.id);
      }
      expect(await documentsOf(alice)).toBe(0);

      expect(await mutations.createDocument(alice, upload("three.txt"), upTo(3, 2))).toEqual(
        usedUp,
      );
      expect(await documentsOf(alice)).toBe(0);
    });

    it("counts a simultaneous burst one at a time", async () => {
      const results = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          mutations.createDocument(alice, upload(`${i}.txt`), upTo(null, 2)),
        ),
      );

      expect(results.filter((r) => r.ok)).toHaveLength(2);
      expect(await documentsOf(alice)).toBe(2);
    });

    it("doesn't count a double submit, or an upload the document limit refuses", async () => {
      const values = upload("one.txt");
      await mutations.createDocument(alice, values, upTo(1, 2));
      await mutations.createDocument(alice, values, upTo(1, 2));
      expect((await mutations.createDocument(alice, upload("two.txt"), upTo(1, 2))).ok).toBe(false);

      // One used so far, so there's room for exactly one more.
      expect((await mutations.createDocument(alice, upload("two.txt"), upTo(3, 2))).ok).toBe(true);
      expect(await mutations.createDocument(alice, upload("three.txt"), upTo(3, 2))).toEqual(
        usedUp,
      );
    });
  });
});
