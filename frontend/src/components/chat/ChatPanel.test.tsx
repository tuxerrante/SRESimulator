import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ChatPanel } from "./ChatPanel";
import { useGameStore } from "@/stores/gameStore";

function createSseResponse(payloads: Array<Record<string, unknown>>): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const payload of payloads) {
        controller.enqueue(
          encoder.encode(`data: ${JSON.stringify(payload)}\n\n`),
        );
      }
      controller.enqueue(encoder.encode("data: [DONE]\n\n"));
      controller.close();
    },
  });

  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("ChatPanel before the first message", () => {
  afterEach(cleanup);

  it.each([true, false])("says that the incident is ready-made only when it is (%s)", (readyMade) => {
    useGameStore.setState({ readyMade });
    render(<ChatPanel />);
    expect(Boolean(screen.queryByText(/this is a ready-made one/))).toBe(readyMade);
  });
});

describe("ChatPanel timeout handling", () => {
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    useGameStore.getState().resetGame();
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    cleanup();
    useGameStore.getState().resetGame();
    vi.unstubAllGlobals();
  });

  it("shows a friendly timeout message and retry action for 504 responses", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "Gateway Timeout" }), {
        status: 504,
        headers: { "Content-Type": "application/json" },
      }),
    );

    render(<ChatPanel />);

    fireEvent.change(
      screen.getByPlaceholderText("Describe what you want to investigate..."),
      { target: { value: "Check the API server" } },
    );
    fireEvent.click(screen.getByTitle("Send message"));

    await waitFor(() => {
      expect(screen.getByText(/timed out/i)).toBeTruthy();
    });

    expect(screen.getByRole("button", { name: /retry last message/i })).toBeTruthy();
    expect(screen.queryByText(/Error:/i)).toBeNull();
  });

  it.each([
    ["a lost connection", () => Promise.reject(new TypeError("Failed to fetch")), /^Connection lost/],
    ["a server failure", () => Promise.resolve(new Response("<html>", { status: 502 })), "Server error (502)"],
  ])("offers a retry after %s, also when the player leaves and comes back", async (_name, answer, text) => {
    fetchMock.mockImplementationOnce(answer);
    const { unmount } = render(<ChatPanel />);

    fireEvent.change(
      screen.getByPlaceholderText("Describe what you want to investigate..."),
      { target: { value: "Check the API server" } },
    );
    fireEvent.click(screen.getByTitle("Send message"));

    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.getByRole("button", { name: /retry last message/i })).toBeTruthy();

    unmount();
    render(<ChatPanel />);
    expect(screen.getByRole("button", { name: /retry last message/i })).toBeTruthy();
  });

  it("shows a refused request without retry action", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: "This incident has expired" }), {
        status: 403,
        headers: { "Content-Type": "application/json" },
      }),
    );

    render(<ChatPanel />);

    fireEvent.change(
      screen.getByPlaceholderText("Describe what you want to investigate..."),
      { target: { value: "Check the API server" } },
    );
    fireEvent.click(screen.getByTitle("Send message"));

    await waitFor(() => {
      expect(screen.getByText("This incident has expired")).toBeTruthy();
    });

    expect(screen.queryByRole("button", { name: /retry last message/i })).toBeNull();
  });

  it("retries without duplicating the user turn or failed assistant error", async () => {
    fetchMock
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "Gateway Timeout" }), {
          status: 504,
          headers: { "Content-Type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        createSseResponse([{ text: "Recovered guidance" }]),
      );

    render(<ChatPanel />);

    fireEvent.change(
      screen.getByPlaceholderText("Describe what you want to investigate..."),
      { target: { value: "Check the API server" } },
    );
    fireEvent.click(screen.getByTitle("Send message"));

    const retryButton = await screen.findByRole("button", {
      name: /retry last message/i,
    });

    fireEvent.click(retryButton);

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    await waitFor(() => {
      expect(screen.getByText("Recovered guidance")).toBeTruthy();
    });

    const firstRequest = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body));
    const secondRequest = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body));

    expect(firstRequest.messages).toEqual([
      { role: "user", content: "Check the API server" },
    ]);
    expect(secondRequest.messages).toEqual([
      { role: "user", content: "Check the API server" },
    ]);
    expect(screen.getAllByText("Check the API server")).toHaveLength(1);
    expect(screen.queryByText(/timed out/i)).toBeNull();
  });
});
