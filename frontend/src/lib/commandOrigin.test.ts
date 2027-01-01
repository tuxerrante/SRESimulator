import { describe, expect, it } from "vitest";
import { isMentorsIdea } from "./commandOrigin";
import type { ChatMessage } from "@shared/types/chat";

const chat = (...turns: string[]): ChatMessage[] =>
  turns.map((content, at) => ({ id: String(at), role: at % 2 ? "assistant" : "user", content, timestamp: at }));
const block = (command: string) => `Try this:\n\`\`\`oc\n${command}\n\`\`\``;

describe("isMentorsIdea", () => {
  const command = "oc get pods -n shop -o wide";

  it("is the mentor's when the player only asked what to do, also when they agree afterwards", () => {
    expect(isMentorsIdea(chat("What next?", block(command)), command, "oc")).toBe(true);
    expect(isMentorsIdea(chat("What next?", `Look at \`${command}\`.`), command, "oc")).toBe(true);
    expect(isMentorsIdea(chat("What next?", block(command), "ok, oc get pods"), command, "oc")).toBe(true);
  });

  it.each(["Can I run `oc get pods`?", "oc -n shop get pod web-1, please", "I want OC state: oc get pod/web-1."])(
    "is the player's after `%s`",
    (message) => {
      expect(isMentorsIdea(chat(message, block(command)), command, "oc")).toBe(false);
    },
  );

  it("does not take another command the player named for this one", () => {
    expect(isMentorsIdea(chat("oc get nodes, then?", block(command)), command, "oc")).toBe(true);
    expect(isMentorsIdea(chat("oc describe pod web-1", block(command)), command, "oc")).toBe(true);
  });

  it("does not take a quoted line of output for a request", () => {
    const quote = "`E0101 reflector.go:150 Failed to get pods, run oc get pods: timeout`";
    expect(isMentorsIdea(chat(`${quote}\nWhat now?`, block(command)), command, "oc")).toBe(true);
    expect(isMentorsIdea(chat(`${quote}\nCan I get the pods?`, block(command)), command, "oc")).toBe(false);
    expect(isMentorsIdea(chat(`${quote}  \nWhat now?`, block(command)), command, "oc")).toBe(true);
    for (const asked of ["`oc get pods`", "`Oc get pods`", "`web-1` is down, please run `oc get pods`"]) {
      expect(isMentorsIdea(chat(asked, block(command)), command, "oc"), asked).toBe(false);
    }
  });

  it("goes by the message the reply answers, not by an older one", () => {
    const messages = chat("oc get pods -n web", block("oc get pods -n web"), "What next?", block(command));
    expect(isMentorsIdea(messages, command, "oc")).toBe(true);
  });

  it("finds every command on a line, and compares all the words of an az command", () => {
    expect(isMentorsIdea(chat("oc get nodes, then oc get pods?", block(command)), command, "oc")).toBe(false);
    const create = "az storage container create \\\n  --account-name demo -n uploads";
    const idea = (message: string) => isMentorsIdea(chat(message, block(create)), create, "oc");
    expect(idea("run az storage container list --account-name demo")).toBe(true);
    expect(idea("az storage container create for the uploads, please")).toBe(false);
  });

  it.each(["Show me the pods in shop", "get pods in shop please", "Give me the command for all the pods"])(
    "is the player's when they ask for it in words: `%s`",
    (message) => expect(isMentorsIdea(chat(message, block(command)), command, "oc")).toBe(false),
  );

  it.each(["The pod was deleted, what next?", "Why do the pods restart?"])(
    "is the mentor's after a message that only mentions the resource: `%s`",
    (message) => expect(isMentorsIdea(chat(message, block(command)), command, "oc")).toBe(true),
  );

  it("looks past the shell or `let` words a command starts with", () => {
    const loop = "for i in a b; do oc delete pod $i; done";
    expect(isMentorsIdea(chat("What should I look at for the incident?", block(loop)), loop, "oc")).toBe(true);
    expect(isMentorsIdea(chat("oc delete pod for both, please", block(loop)), loop, "oc")).toBe(false);
    const query = "let since = ago(1h);\nKubeEvents | where TimeGenerated > since";
    const reply = `\`\`\`kql\n${query}\n\`\`\``;
    expect(isMentorsIdea(chat("Let's see, the pod was deleted. What next?", reply), query, "kql")).toBe(true);
    expect(isMentorsIdea(chat("Query KubeEvents", reply), query, "kql")).toBe(false);
  });

  it("knows a query the player wrote by its table", () => {
    const query = "KubePodInventory | where Name == 'x' | take 5";
    const reply = `\`\`\`kql\n${query}\n\`\`\``;
    expect(isMentorsIdea(chat("Query kubepodinventory for x", reply), query, "kql")).toBe(false);
    expect(isMentorsIdea(chat("What next?", reply), query, "kql")).toBe(true);
  });

  it("is the player's when no reply proposed it", () => {
    expect(isMentorsIdea(chat("What next?", "Look at the Dashboard."), command, "oc")).toBe(false);
  });
});
