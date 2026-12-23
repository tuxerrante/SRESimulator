import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { OPENSHIFT_DOCS_URL, openshiftDocsUrl } from "@shared/platform-versions";
import type { PlatformId } from "@shared/types/platform";
import { ChatMessage } from "./ChatMessage";

const baseMessage = {
  id: "message-1",
  role: "assistant" as const,
  timestamp: 1,
};

describe("ChatMessage platform boundaries", () => {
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
    ["aro-hcp", "4.22 docs", openshiftDocsUrl("aro-hcp", "4.22.25", "discover-cluster_dns_operator")],
    [
      "aro-hcp",
      "4.22 docs on the redirecting path",
      openshiftDocsUrl("aro-hcp", "4.22.25").replace("openshift_container_platform", "red_hat_openshift"),
    ],
    ["openshift", "Red Hat solution", "https://access.redhat.com/solutions/7005009"],
    [
      "openshift",
      "etcd runbook",
      "https://github.com/openshift/runbooks/blob/master/alerts/cluster-etcd-operator/etcdMembersDown.md",
    ],
  ] as const)("keeps %s links clickable: %s", (platform: PlatformId, label, href) => {
    render(
      <ChatMessage message={{ ...baseMessage, content: `[${label}](${href})` }} platform={platform} />,
    );

    expect(screen.getByRole("link", { name: label }).getAttribute("href")).toBe(href);
  });

  it.each([
    ["openshift", "random host", "https://example.com/docs"],
    ["aks", "OpenShift docs", openshiftDocsUrl("aro-hcp", "4.22.25")],
    ["openshift", "docs outside the window", OPENSHIFT_DOCS_URL.replace(/\/\d+\.\d+\/$/, "/4.18/")],
  ] as const)("greys out %s links outside the platform's references: %s", (platform: PlatformId, label, href) => {
    render(
      <ChatMessage message={{ ...baseMessage, content: `[${label}](${href})` }} platform={platform} />,
    );

    expect(screen.queryByRole("link", { name: label })).toBeNull();
    expect(screen.getByText(label)).not.toBeNull();
  });
});
