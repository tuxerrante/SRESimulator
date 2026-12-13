import { Router, type Request, type Response } from "express";
import { getMaintenanceStatus } from "../lib/maintenance";
import { statusReadRateLimit } from "../lib/rate-limit";

export const statusRouter = Router();

/**
 * Public, unauthenticated and secret-free: every page polls it for the
 * maintenance banner. Never an error for a failed read -- the banner is an
 * explanation, and `getMaintenanceStatus` answers from the last known state.
 */
statusRouter.get("/", statusReadRateLimit, async (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ maintenance: await getMaintenanceStatus() });
});
