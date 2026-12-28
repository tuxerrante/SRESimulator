import type { VersionRange } from "../platform-versions";
import type { PlatformContext, PlatformId } from "./platform";

export type Difficulty = "easy" | "medium" | "hard";

export interface Scenario {
  id: string;
  platform: PlatformId;
  title: string;
  difficulty: Difficulty;
  description: string;
  incidentTicket: IncidentTicket;
  clusterContext: ClusterContext;
  platformContext?: PlatformContext;
  /**
   * Minors on which this scenario's failure mode and commands hold. Required
   * for catalog scenarios and checked at load time against the platform
   * window in shared/platform-versions.ts; generated scenarios use the whole
   * platform window instead.
   */
  validVersions?: VersionRange;
}

/**
 * What the browser gets of a scenario. It has no `description` (root cause
 * and fix), and its `id` is opaque: see backend/src/lib/player-scenario.ts.
 */
export type PlayerScenario = Pick<
  Scenario,
  | "id"
  | "platform"
  | "title"
  | "difficulty"
  | "incidentTicket"
  | "clusterContext"
  | "platformContext"
>;

export interface IncidentTicket {
  id: string;
  severity: "Sev1" | "Sev2" | "Sev3" | "Sev4";
  title: string;
  description: string;
  customerImpact: string;
  reportedTime: string;
  clusterName: string;
  region: string;
}

export interface ClusterContext {
  name: string;
  version: string;
  region: string;
  nodeCount: number;
  status: string;
  recentEvents: string[];
  alerts: Alert[];
  upgradeHistory: UpgradeEvent[];
}

export interface Alert {
  name: string;
  severity: "critical" | "warning" | "info";
  message: string;
  firingTime: string;
}

export interface UpgradeEvent {
  from: string;
  to: string;
  status: "completed" | "failed" | "in_progress";
  timestamp: string;
}

export type GameStatus = "idle" | "selecting" | "playing" | "completed";
