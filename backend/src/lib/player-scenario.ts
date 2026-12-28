import { createHash } from "node:crypto";
import type { PlayerScenario, Scenario } from "../../../shared/types/game";
import type { PlatformContext } from "../../../shared/types/platform";

/**
 * Stable id shown to the player. Real ids name the cause
 * (`...-master-node-deleted`), so only a hash prefix leaves the backend.
 */
export function toPlayerScenarioId(scenarioId: string): string {
  return `scn-${createHash("sha256").update(scenarioId).digest("hex").slice(0, 16)}`;
}

function toPlayerPlatformContext(context: PlatformContext): PlatformContext {
  return {
    machineNames: context.machineNames,
    routeNames: context.routeNames,
    clusterOperatorHints: context.clusterOperatorHints,
    guestClusterName: context.guestClusterName,
    hostedControlPlaneNamespace: context.hostedControlPlaneNamespace,
    controlPlaneBoundaryNotes: context.controlPlaneBoundaryNotes,
    nodePoolNames: context.nodePoolNames,
    managedResourceGroupHint: context.managedResourceGroupHint,
    addonContext: context.addonContext,
  };
}

/**
 * The only form of a scenario that may be sent to a browser. Every field is
 * named here, nested ones included, so the solution (`description`) and any
 * field added later stay on the server unless listed on purpose.
 */
export function toPlayerScenario(scenario: Scenario): PlayerScenario {
  const { incidentTicket: ticket, clusterContext: cluster, platformContext } = scenario;
  return {
    id: toPlayerScenarioId(scenario.id),
    platform: scenario.platform,
    title: scenario.title,
    difficulty: scenario.difficulty,
    incidentTicket: {
      id: ticket.id,
      severity: ticket.severity,
      title: ticket.title,
      description: ticket.description,
      customerImpact: ticket.customerImpact,
      reportedTime: ticket.reportedTime,
      clusterName: ticket.clusterName,
      region: ticket.region,
    },
    clusterContext: {
      name: cluster.name,
      version: cluster.version,
      region: cluster.region,
      nodeCount: cluster.nodeCount,
      status: cluster.status,
      recentEvents: cluster.recentEvents,
      alerts: cluster.alerts.map(({ name, severity, message, firingTime }) => ({
        name,
        severity,
        message,
        firingTime,
      })),
      upgradeHistory: cluster.upgradeHistory.map(({ from, to, status, timestamp }) => ({
        from,
        to,
        status,
        timestamp,
      })),
    },
    ...(platformContext ? { platformContext: toPlayerPlatformContext(platformContext) } : {}),
  };
}
