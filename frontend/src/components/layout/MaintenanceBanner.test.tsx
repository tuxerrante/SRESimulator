import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MAINTENANCE_DEFAULT_COPY, MaintenanceBanner, type MaintenanceStatus } from "./MaintenanceBanner";

/** Matches STATUS_POLL_INTERVAL_MS in MaintenanceBanner.tsx. */
const POLL_INTERVAL_MS = 30_000;
const INACTIVE: MaintenanceStatus = { active: false, until: null, message: null };
const UNTIL = "2026-12-13T12:15:00.000Z";

describe("MaintenanceBanner", () => {
  const fetchMock = vi.fn();
  let answer: () => Response;

  function statusReads(): number {
    return fetchMock.mock.calls.filter((call) => call[0] === "/api/status").length;
  }

  function respond(maintenance: MaintenanceStatus): () => Response {
    return () => new Response(JSON.stringify({ maintenance }), { status: 200 });
  }

  async function flush(): Promise<void> {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  async function poll(): Promise<void> {
    await act(async () => {
      vi.advanceTimersByTime(POLL_INTERVAL_MS);
    });
    await flush();
  }

  beforeEach(() => {
    vi.useFakeTimers();
    answer = respond(INACTIVE);
    fetchMock.mockImplementation(async () => answer());
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    fetchMock.mockReset();
  });

  it("renders nothing while no maintenance is announced", async () => {
    render(<MaintenanceBanner />);
    await flush();
    expect(statusReads()).toBe(1);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("appears on the next poll once a rollout switches it on, with the operator's message", async () => {
    render(<MaintenanceBanner />);
    await flush();

    answer = respond({ active: true, until: UNTIL, message: "Database upgrade." });
    await poll();

    const banner = screen.getByRole("status");
    expect(banner.textContent).toContain(MAINTENANCE_DEFAULT_COPY);
    expect(banner.textContent).toContain("Database upgrade.");
    expect(banner.className).toContain("bg-red-950");

    answer = respond(INACTIVE);
    await poll();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("stays up when a read fails mid-rollout", async () => {
    answer = respond({ active: true, until: UNTIL, message: null });
    render(<MaintenanceBanner />);
    await flush();
    expect(screen.getByRole("status").textContent).toBe(MAINTENANCE_DEFAULT_COPY);

    answer = () => new Response("Bad Gateway", { status: 502 });
    await poll();
    expect(screen.getByRole("status")).toBeTruthy();
  });

  it("can be dismissed for the current window, and shows again for a new one", async () => {
    answer = respond({ active: true, until: UNTIL, message: null });
    render(<MaintenanceBanner />);
    await flush();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss maintenance notice" }));
    expect(screen.queryByRole("status")).toBeNull();
    await poll();
    expect(screen.queryByRole("status")).toBeNull();

    answer = respond({ active: true, until: "2026-12-13T13:00:00.000Z", message: null });
    await poll();
    expect(screen.getByRole("status")).toBeTruthy();
  });

  it("does not poll a hidden tab", async () => {
    render(<MaintenanceBanner />);
    await flush();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    await poll();
    await poll();
    expect(statusReads()).toBe(1);
    visibility.mockRestore();
  });
});
