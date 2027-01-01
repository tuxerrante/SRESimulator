import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Scenario } from "../../../shared/types/game";
import { toPlayerScenario, toPlayerScenarioId } from "./player-scenario";

describe("toPlayerScenario", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("sends only the listed fields, with an id that does not name the cause", () => {
    const shown = {
      platform: "openshift",
      title: "Node missing",
      difficulty: "easy",
      incidentTicket: { id: "INC-1" },
      clusterContext: { name: "ocp-1" },
      platformContext: { machineNames: ["ocp-1-master-0"] },
    };
    const scenario = {
      ...shown,
      id: "openshift-easy-master-node-deleted",
      description: "Root cause",
      platformContext: {
        ...shown.platformContext,
        clusterOperatorHints: ["etcd"],
        controlPlaneBoundaryNotes: ["etcd is the suspect"],
        addonContext: ["etcd"],
      },
      validVersions: { min: "4.18", max: "4.20" },
      addedLater: "secret",
    } as unknown as Scenario;

    expect(toPlayerScenario(scenario)).toEqual({
      ...shown,
      id: expect.stringMatching(/^scn-[0-9a-f]{16}$/),
    });
    expect(scenario.platformContext?.clusterOperatorHints).toEqual(["etcd"]);
  });

  it("gives an id that nobody can compute without the secret", () => {
    const id = "openshift-easy-master-node-deleted";
    vi.stubEnv("ANTI_ABUSE_HMAC_SECRET", "one");
    const first = toPlayerScenarioId(id);
    expect(toPlayerScenarioId(id)).toBe(first);
    expect(first).not.toContain(createHash("sha256").update(id).digest("hex").slice(0, 16));
    vi.stubEnv("ANTI_ABUSE_HMAC_SECRET", "two");
    expect(toPlayerScenarioId(id)).not.toBe(first);
  });
});
