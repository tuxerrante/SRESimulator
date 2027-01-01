import { describe, expect, it } from "vitest";
import type { Scenario } from "../../../shared/types/game";
import { toPlayerScenario } from "./player-scenario";

describe("toPlayerScenario", () => {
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

  it("gives every game another id, so that the real one cannot be found from it", () => {
    const scenario = { id: "openshift-easy-master-node-deleted" } as Scenario;
    expect(toPlayerScenario(scenario).id).not.toBe(toPlayerScenario(scenario).id);
  });
});
