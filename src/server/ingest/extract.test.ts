import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

import { extractPages, IndexingError, messages, normalizeText } from "./extract";

const fixture = (name: string) => new Uint8Array(readFileSync(`tests/fixtures/${name}`));

describe("extractPages", () => {
  it("returns the text of each PDF page and reports progress per page", async () => {
    const onPage = vi.fn();
    const pages = await extractPages(fixture("two-pages.pdf"), "pdf", { onPage });

    expect(pages).toHaveLength(2);
    expect(pages[0]).toContain("The rent is 950 pounds a month");
    expect(pages[1]).toContain("notice in writing");
    expect(onPage.mock.calls).toEqual([
      [1, 2],
      [2, 2],
    ]);
  });

  it("stops a PDF over the page limit before reading any page", async () => {
    const onPage = vi.fn();

    await expect(
      extractPages(fixture("two-pages.pdf"), "pdf", { onPage, maxPages: 1 }),
    ).rejects.toEqual(new IndexingError("This PDF has 2 pages. The free limit is 1."));
    expect(onPage).not.toHaveBeenCalled();
    // At the limit is fine.
    expect(await extractPages(fixture("two-pages.pdf"), "pdf", { maxPages: 2 })).toHaveLength(2);
  });

  it("returns empty pages for a PDF with no text", async () => {
    expect(await extractPages(fixture("no-text.pdf"), "pdf")).toEqual([""]);
  });

  it("explains a damaged PDF", async () => {
    const broken = new TextEncoder().encode("%PDF-1.4\nthis is not really a pdf");

    await expect(extractPages(broken, "pdf")).rejects.toEqual(new IndexingError(messages.damaged));
  });

  it("treats Markdown and text as a single page", async () => {
    const text = new TextEncoder().encode("﻿# Notes\r\n\r\nLine one.\r\nLine two.");

    expect(await extractPages(text, "md")).toEqual(["# Notes\n\nLine one.\nLine two."]);
  });

  it.each(["md", "txt"] as const)(
    "stops a %s file over the character limit, with the real numbers",
    async (kind) => {
      const onPage = vi.fn();
      const bytes = new TextEncoder().encode("a".repeat(410_000));

      await expect(extractPages(bytes, kind, { onPage, maxTextChars: 150_000 })).rejects.toEqual(
        new IndexingError("This file has 410,000 characters. The free limit is 150,000."),
      );
      expect(onPage).not.toHaveBeenCalled();
      // At the limit is fine.
      const atLimit = new TextEncoder().encode("a".repeat(150_000));
      expect(await extractPages(atLimit, kind, { maxTextChars: 150_000 })).toHaveLength(1);
    },
  );

  it("rejects text that isn't UTF-8", async () => {
    await expect(extractPages(new Uint8Array([0xff, 0xfe, 0x41]), "txt")).rejects.toEqual(
      new IndexingError(messages.notUtf8),
    );
  });
});

describe("normalizeText", () => {
  it("removes NUL and other control characters Postgres or the UI can't use", () => {
    expect(normalizeText("a\u0000b\u0007c\fd")).toBe("abcd");
  });

  it("collapses spaces, keeps line breaks and at most one blank line", () => {
    expect(normalizeText("  one   two \t three \n\n\n\n four  \n five  ")).toBe(
      "one two three\n\nfour\nfive",
    );
  });
});
