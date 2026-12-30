import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import { usePolledJson, usePolledJsonState } from "./usePolledJson";

const OPTIONS = { intervalMs: 30_000, minRefreshMs: 10_000, errorMessage: "Failed" };

interface Deferred {
  resolve: (body: unknown) => void;
  reject: () => void;
}

describe("usePolledJson", () => {
  const pending: Deferred[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            pending.push({
              resolve: (body) => resolve(new Response(JSON.stringify(body), { status: 200 })),
              reject: () => resolve(new Response("Bad Gateway", { status: 502 })),
            });
          }),
      ),
    );
  });

  afterEach(() => {
    cleanup();
    pending.length = 0;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function settle(run: () => void): Promise<void> {
    await act(async () => {
      run();
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
    });
  }

  /** Mount (read 1), then let the next poll start read 2 while read 1 is still pending. */
  async function twoOverlappingReads(options = OPTIONS) {
    const hook = renderHook(() => usePolledJson<{ state: string }>("/api/status", options));
    await act(async () => {
      vi.advanceTimersByTime(options.intervalMs);
    });
    expect(pending).toHaveLength(2);
    return hook;
  }

  it("keeps the newer answer when an older read resolves after it", async () => {
    const { result } = await twoOverlappingReads();

    await settle(() => pending[1].resolve({ state: "active" }));
    expect(result.current).toEqual({ state: "active" });

    await settle(() => pending[0].resolve({ state: "inactive" }));
    expect(result.current).toEqual({ state: "active" });
  });

  it("ignores an older read's failure once a newer read has answered", async () => {
    const { result } = await twoOverlappingReads();

    await settle(() => pending[1].resolve({ state: "active" }));
    await settle(() => pending[0].reject());
    expect(result.current).toEqual({ state: "active" });
  });

  it("still applies reads that resolve in order", async () => {
    const { result } = await twoOverlappingReads();

    await settle(() => pending[0].resolve({ state: "inactive" }));
    expect(result.current).toEqual({ state: "inactive" });
    await settle(() => pending[1].resolve({ state: "active" }));
    expect(result.current).toEqual({ state: "active" });
  });

  it("gives up on a read that hangs after one poll period", async () => {
    const hung = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(hung.signal);
    const fetchMock = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => usePolledJsonState("/api/status", OPTIONS));
    await act(async () => {
      vi.advanceTimersByTime(OPTIONS.intervalMs);
    });
    expect(result.current.serverDown).toBe(false);

    await settle(() => hung.abort(new DOMException("timed out", "TimeoutError")));
    expect(timeout).toHaveBeenCalledWith(OPTIONS.intervalMs);
    expect(result.current.serverDown).toBe(true);
    timeout.mockRestore();
  });
});
