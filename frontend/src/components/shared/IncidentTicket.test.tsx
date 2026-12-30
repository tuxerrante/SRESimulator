import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { IncidentTicket } from "./IncidentTicket";

const ticket = {
  id: "INC-1",
  severity: "Sev3" as const,
  title: "Control plane degraded",
  description: "One master node disappeared.",
  customerImpact: "None yet",
  reportedTime: "2026-12-22T10:00:00Z",
  clusterName: "ocp-prod",
  region: "eastus2",
};

describe("IncidentTicket", () => {
  afterEach(cleanup);

  it("starts open, collapses to its header and opens again", () => {
    render(<IncidentTicket ticket={ticket} />);
    const toggle = screen.getByRole("button", { name: /INCIDENT TICKET/ });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText(ticket.description)).toBeTruthy();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByText(ticket.description)).toBeNull();
    for (const text of [ticket.title, ticket.severity, ticket.id]) {
      expect(screen.getByText(text)).toBeTruthy();
    }

    fireEvent.click(toggle);
    expect(screen.getByText(ticket.description)).toBeTruthy();
  });

  it("shows when it was reported with its UTC time and an age that moves", () => {
    vi.useFakeTimers({ now: new Date("2026-12-22T10:52:00Z") });
    try {
      render(<IncidentTicket ticket={ticket} />);
      const reported = screen.getByTitle(ticket.reportedTime);
      expect(reported.textContent).toContain("(10:00 UTC, 52m ago)");
      act(() => vi.advanceTimersByTime(60_000));
      expect(reported.textContent).toContain("53m ago");
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens a collapsed ticket for the UI tour and collapses it again after", () => {
    const { rerender } = render(<IncidentTicket ticket={ticket} />);
    fireEvent.click(screen.getByRole("button", { name: /INCIDENT TICKET/ }));

    rerender(<IncidentTicket ticket={ticket} forceOpen />);
    expect(screen.getByText(ticket.description)).toBeTruthy();

    rerender(<IncidentTicket ticket={ticket} />);
    expect(screen.queryByText(ticket.description)).toBeNull();
  });
});
