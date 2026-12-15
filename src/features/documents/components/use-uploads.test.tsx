// @vitest-environment happy-dom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// What the browser refuses before uploading anything.

const mocks = vi.hoisted(() => ({
  upload: vi.fn(),
  findDuplicate: vi.fn(),
  registerDocument: vi.fn(),
  uploadLimitReason: vi.fn(),
  showLimitToast: vi.fn(),
}));
vi.mock("@vercel/blob/client", () => ({ upload: mocks.upload }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("@/components/limit-toast", () => ({ showLimitToast: mocks.showLimitToast }));
vi.mock("../actions", () => ({
  findDuplicate: mocks.findDuplicate,
  registerDocument: mocks.registerDocument,
  uploadLimitReason: mocks.uploadLimitReason,
}));

const { useUploads } = await import("./use-uploads");

const limits = { maxDocuments: 3, maxFileBytes: 10 * 1024 * 1024, maxTextChars: 150_000 };
const listedIds = new Set<string>();

function uploads() {
  return renderHook(() =>
    useUploads({ userId: "user_alice", documentCount: 0, limits, listedIds }),
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.findDuplicate.mockResolvedValue({ ok: true, data: null });
  mocks.upload.mockImplementation(async (pathname: string) => ({ pathname }));
  mocks.registerDocument.mockResolvedValue({ ok: true, data: { id: "d1", name: "notes" } });
});
afterEach(cleanup);

describe("useUploads", () => {
  it.each(["notes.txt", "notes.md"])(
    "refuses %s over the character limit in a toast, without uploading it",
    async (name) => {
      const { result } = uploads();

      await act(() => result.current.addFiles([new File(["a".repeat(410_000)], name)]));

      expect(mocks.showLimitToast).toHaveBeenCalledWith({
        code: "TEXT_TOO_LONG",
        max: 150_000,
        chars: 410_000,
      });
      expect(mocks.upload).not.toHaveBeenCalled();
      expect(result.current.items).toEqual([]);
    },
  );

  it("uploads a text file at the limit", async () => {
    const { result } = uploads();

    await act(() => result.current.addFiles([new File(["a".repeat(150_000)], "notes.txt")]));

    await waitFor(() => expect(mocks.registerDocument).toHaveBeenCalledOnce());
    expect(mocks.showLimitToast).not.toHaveBeenCalled();
  });

  it("shows why when the day's uploads are used up", async () => {
    const limit = { code: "UPLOADS_PER_DAY", max: 10 };
    mocks.upload.mockRejectedValue(new Error("Failed to retrieve the client token"));
    mocks.uploadLimitReason.mockResolvedValue({ ok: true, data: limit });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { result } = uploads();

    await act(() => result.current.addFiles([new File(["hello"], "notes.txt")]));

    await waitFor(() => expect(mocks.showLimitToast).toHaveBeenCalledWith(limit));
  });
});
