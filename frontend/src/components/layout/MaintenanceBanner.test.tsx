import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  MAINTENANCE_STATUS_IDLE_AFTER_MS,
  MAINTENANCE_STATUS_POLL_INTERVAL_MS as POLL_INTERVAL_MS,
  type MaintenanceStatus,
} from "@shared/types/maintenance";
import { MAINTENANCE_DEFAULT_COPY, MaintenanceBanner, SERVER_DOWN_COPY } from "./MaintenanceBanner";

const INACTIVE: MaintenanceStatus = { active: false, until: null, remainingMs: null, message: null };
const UNTIL = "2026-12-13T12:15:00.000Z";
const FIFTEEN_MINUTES_MS = 15 * 60_000;

function active(overrides: Partial<MaintenanceStatus> = {}): MaintenanceStatus {
  return { active: true, until: UNTIL, remainingMs: FIFTEEN_MINUTES_MS, message: null, ...overrides };
}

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

  async function advance(ms: number): Promise<void> {
    await act(async () => {
      vi.advanceTimersByTime(ms);
    });
    await flush();
  }

  async function poll(): Promise<void> {
    await advance(POLL_INTERVAL_MS);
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

    answer = respond(active({ message: "Database upgrade." }));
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
    answer = respond(active());
    render(<MaintenanceBanner />);
    await flush();
    expect(screen.getByRole("status").textContent).toBe(MAINTENANCE_DEFAULT_COPY);

    answer = () => new Response("Bad Gateway", { status: 502 });
    await poll();
    expect(screen.getByRole("status")).toBeTruthy();
  });

  it("gives way to the server notice when its window ends while every read fails", async () => {
    answer = respond(active({ remainingMs: 70_000 }));
    render(<MaintenanceBanner />);
    await flush();

    answer = () => new Response("Bad Gateway", { status: 502 });
    await poll();
    await poll();
    expect(screen.getByRole("status").textContent).toBe(MAINTENANCE_DEFAULT_COPY);

    await advance(10_000);
    expect(screen.getByRole("status").textContent).toBe(SERVER_DOWN_COPY);
  });

  describe("when the server does not answer", () => {
    const badGateway = () =>
      new Response(JSON.stringify({ error: "Backend proxy failed" }), { status: 502 });

    it("says so after the second failed read, until the server answers again", async () => {
      render(<MaintenanceBanner />);
      await flush();

      answer = badGateway;
      await poll();
      expect(screen.queryByRole("status")).toBeNull();
      await poll();
      expect(screen.getByRole("status").textContent).toBe(SERVER_DOWN_COPY);

      answer = respond(INACTIVE);
      await poll();
      expect(screen.queryByRole("status")).toBeNull();
    });

    it("says so on a page opened during the outage, also when nothing answers at all", async () => {
      answer = () => {
        throw new TypeError("Failed to fetch");
      };
      render(<MaintenanceBanner />);
      await flush();
      await poll();
      expect(screen.getByRole("status").textContent).toBe(SERVER_DOWN_COPY);
    });

    it("can be dismissed for this outage, and shows again for the next one", async () => {
      render(<MaintenanceBanner />);
      await flush();
      answer = badGateway;
      await poll();
      await poll();

      fireEvent.click(screen.getByRole("button", { name: "Dismiss server notice" }));
      await poll();
      expect(screen.queryByRole("status")).toBeNull();

      answer = respond(INACTIVE);
      fireEvent.pointerMove(window);
      await poll();
      answer = badGateway;
      await poll();
      await poll();
      expect(screen.getByRole("status").textContent).toBe(SERVER_DOWN_COPY);
    });

    it("goes away for a player who waits without touching anything", async () => {
      render(<MaintenanceBanner />);
      await flush();
      answer = badGateway;
      await poll();
      await poll();
      for (let waited = 0; waited < 2 * MAINTENANCE_STATUS_IDLE_AFTER_MS; waited += POLL_INTERVAL_MS) {
        await poll();
      }
      expect(screen.getByRole("status").textContent).toBe(SERVER_DOWN_COPY);

      answer = respond(INACTIVE);
      await poll();
      expect(screen.queryByRole("status")).toBeNull();
      const reads = statusReads();
      await poll();
      expect(statusReads()).toBe(reads);
    });

    it.each([
      ["right after the first, on returning to the tab", 10_000],
      ["hours after the first, on waking up", 8 * 60 * 60_000],
    ])("does not count a failed read %s", async (_when, gapMs) => {
      answer = badGateway;
      render(<MaintenanceBanner />);
      await flush();
      const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
      await advance(gapMs);
      visibility.mockReturnValue("visible");
      fireEvent(document, new Event("visibilitychange"));
      await flush();
      expect(statusReads()).toBe(2);
      expect(screen.queryByRole("status")).toBeNull();
      visibility.mockRestore();
    });

    it("keeps a dismissed maintenance notice dismissed", async () => {
      answer = respond(active());
      render(<MaintenanceBanner />);
      await flush();
      fireEvent.click(screen.getByRole("button", { name: "Dismiss maintenance notice" }));

      answer = badGateway;
      await poll();
      await poll();
      expect(screen.queryByRole("status")).toBeNull();
    });

    it.each([
      ["rate limited", () => new Response(JSON.stringify({ error: "Too many" }), { status: 429 })],
      ["answered by another page", () => new Response("<html>", { status: 200 })],
    ])("stays silent when the read is %s", async (_what, response) => {
      answer = response;
      render(<MaintenanceBanner />);
      await flush();
      await poll();
      await poll();
      expect(screen.queryByRole("status")).toBeNull();
    });

    it("stays silent when the browser itself is offline", async () => {
      const onLine = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
      answer = () => {
        throw new TypeError("Failed to fetch");
      };
      render(<MaintenanceBanner />);
      await flush();
      await poll();
      await poll();
      expect(screen.queryByRole("status")).toBeNull();
      onLine.mockRestore();
    });
  });

  it("times the expiry from the server, not from a client clock that runs fast", async () => {
    // `until` is already past by this client's clock, but the server says ten
    // minutes are left: the banner must show.
    answer = respond(active({ until: "2000-01-01T00:00:00.000Z", remainingMs: 600_000 }));
    render(<MaintenanceBanner />);
    await flush();
    await advance(1_000);
    expect(screen.getByRole("status")).toBeTruthy();
  });

  it("can be dismissed for the current window, and shows again for a new one", async () => {
    answer = respond(active());
    render(<MaintenanceBanner />);
    await flush();

    fireEvent.click(screen.getByRole("button", { name: "Dismiss maintenance notice" }));
    expect(screen.queryByRole("status")).toBeNull();
    await poll();
    expect(screen.queryByRole("status")).toBeNull();

    answer = respond(active({ until: "2026-12-13T13:00:00.000Z" }));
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

  it("stops polling an idle tab, and catches up on the next input", async () => {
    render(<MaintenanceBanner />);
    await flush();

    await advance(MAINTENANCE_STATUS_IDLE_AFTER_MS);
    const readsWhenIdle = statusReads();
    await advance(10 * POLL_INTERVAL_MS);
    expect(statusReads()).toBe(readsWhenIdle);

    answer = respond(active());
    fireEvent.keyDown(window, { key: "a" });
    await flush();
    expect(statusReads()).toBe(readsWhenIdle + 1);
    expect(screen.getByRole("status")).toBeTruthy();

    // Input keeps it polling on schedule.
    fireEvent.pointerMove(window);
    await poll();
    expect(statusReads()).toBe(readsWhenIdle + 2);
  });
});
