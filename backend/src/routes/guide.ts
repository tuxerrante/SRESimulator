import { logLine, infraErrorFields } from "../lib/log-line";
import { Router } from "express";
import { loadGuideContent } from "../lib/knowledge";

export const guideRouter = Router();

guideRouter.get("/", async (_req, res) => {
  try {
    const content = await loadGuideContent();
    res.json({ content });
  } catch (error) {
    logLine("error", "Error loading guide content", infraErrorFields(error));
    res.status(500).json({ error: "Failed to load guide content" });
  }
});
