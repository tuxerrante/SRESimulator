import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { OPENSHIFT_DOCS_URL } from "@shared/platform-versions";
import type { PlatformId } from "@shared/types/platform";
import { ChatMessage } from "./ChatMessage";

const baseMessage = {
  id: "message-1",
  role: "assistant" as const,
  timestamp: 1,
};

describe("ChatMessage platform boundaries", () => {
  it("shows HTML and script links in a reply as plain text", () => {
    const content = '<img src=x onerror="alert(1)">\n\n<script>alert(1)</script>\n\n[docs](javascript:alert(1))';
    // Without a platform, so that the list of allowed documentation sites does not hide the link first.
    const { container } = render(<ChatMessage message={{ ...baseMessage, content }} />);

    expect(container.querySelector("img, script, a[href^='javascript']")).toBeNull();
    expect(container.textContent).toContain("<script>alert(1)</script>");
  });

  it("does not offer an ARO command as runnable in an AKS session", () => {
    render(
      <ChatMessage
        message={{
          ...baseMessage,
          content: "```oc\noc get nodes\n```",
        }}
        platform="aks"
        onRunCommand={vi.fn()}
      />,
    );

    expect(screen.queryByRole("button", { name: /^run$/i })).toBeNull();
    expect(screen.getByText(/not valid for AKS/)).not.toBeNull();
  });

  it("offers the platform-compatible AKS command", () => {
    render(
      <ChatMessage
        message={{
          ...baseMessage,
          content: "```kubectl\nkubectl get nodes\n```",
        }}
        platform="aks"
        onRunCommand={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("button", { name: /^run$/i }).hasAttribute("disabled"),
    ).toBe(false);
  });

  it("runs a read command the coach wrote inside a sentence", () => {
    const onRun = vi.fn();
    const message = { ...baseMessage, content: "What does `oc get route -n web` show?" };
    const name = "Run oc get route -n web";
    const { rerender } = render(<ChatMessage message={message} platform="openshift" onRunCommand={onRun} />);

    fireEvent.click(screen.getByRole("button", { name }));
    expect(onRun).toHaveBeenCalledWith("oc get route -n web", "oc");

    rerender(<ChatMessage message={message} platform="aks" onRunCommand={onRun} />);
    expect(screen.queryByRole("button", { name })).toBeNull();
    rerender(<ChatMessage message={{ ...message, role: "user" }} platform="openshift" onRunCommand={onRun} />);
    expect(screen.queryByRole("button", { name })).toBeNull();
  });

  it.each(["", "sh", "text"])("offers no Run button on a %s block", (language) => {
    const content = `\`\`\`${language}\noc get pods -A\noc delete pod web-1 -n web\n\`\`\`\n\n\`\`\`${language}\noc get pods -A\n\`\`\``;
    const { container } = render(
      <ChatMessage message={{ ...baseMessage, content }} platform="openshift" onRunCommand={vi.fn()} />,
    );
    expect(container.textContent).toContain("oc delete pod web-1");
    expect(container.querySelector("button")).toBeNull();
  });

  it("suppresses Classic-only references in HCP responses", () => {
    render(
      <ChatMessage
        message={{
          ...baseMessage,
          content:
            "[ARO support policies](https://learn.microsoft.com/en-us/azure/openshift/support-policies-v4)",
        }}
        platform="aro-hcp"
      />,
    );

    expect(screen.queryByRole("link", { name: /ARO support policies/i })).toBeNull();
    expect(screen.getByText("ARO support policies")).not.toBeNull();
  });

  it("keeps HCP-scoped references clickable", () => {
    render(
      <ChatMessage
        message={{
          ...baseMessage,
          content: "[ARO HCP architecture](https://github.com/Azure/ARO-HCP)",
        }}
        platform="aro-hcp"
      />,
    );

    expect(
      screen
        .getByRole("link", { name: /ARO HCP architecture/i })
        .getAttribute("href"),
    ).toBe("https://github.com/Azure/ARO-HCP");
  });

  it.each([
    ["aro-hcp", OPENSHIFT_DOCS_URL.replace("5.0", "4.22"), true],
    ["openshift", "https://access.redhat.com/solutions/7005009", true],
    ["aks", "https://kubernetes.io/docs/concepts/services-networking/", true],
    ["aks", OPENSHIFT_DOCS_URL, false],
    ["openshift", "https://example.com/docs", false],
  ] as const)("%s: %s opens: %s", (platform: PlatformId, href, opens) => {
    render(<ChatMessage message={{ ...baseMessage, content: `[page ${href}](${href})` }} platform={platform} />);

    expect(screen.queryByRole("link", { name: `page ${href}` })?.getAttribute("href") ?? null).toBe(opens ? href : null);
    expect(screen.getByText(`page ${href}`)).not.toBeNull();
  });
});

it("shows a player's line breaks as typed, and leaves the mentor's to Markdown", () => {
  const body = (role: "user" | "assistant") => {
    const { container, unmount } = render(<ChatMessage message={{ ...baseMessage, role, content: "`a 1`\nwhy?" }} />);
    const { className } = container.querySelector(".prose")!;
    unmount();
    return className;
  };
  expect(body("user")).toContain("whitespace-pre-line");
  // A Markdown break in a paragraph would show twice; a list item still needs its own.
  expect(body("user")).toContain("[&_p_br]:hidden");
  expect(body("assistant")).not.toContain("whitespace-pre-line");
});
