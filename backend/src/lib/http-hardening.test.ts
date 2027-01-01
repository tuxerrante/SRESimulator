import express from "express";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { finalErrorHandler } from "./http-hardening";

it("logs where an unexpected error comes from, but not its message, and cuts an answer already started", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const app = express();
  app.get("/fails", () => {
    throw new TypeError("player text");
  });
  app.get("/fails-late", (_req, res) => {
    res.write("partial");
    throw new TypeError("player text");
  });
  app.use(finalErrorHandler);
  const server = app.listen(0);

  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const response = await fetch(`${base}/fails`);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Internal server error" });
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0][0]).toMatch(/"errorName":"TypeError".*http-hardening\.test\.ts/);
    expect(log.mock.calls[0][0]).not.toContain("player text");

    await expect(fetch(`${base}/fails-late`).then((late) => late.text())).rejects.toThrow();
  } finally {
    server.close();
    log.mockRestore();
  }
});
