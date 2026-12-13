import { Agent, request, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { createDrainableServer, type DrainableServer } from "./drainable-server";

interface Reply {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
  reusedSocket: boolean;
  /** Resolves when the connection the request used is closed. */
  socketClosed: Promise<void>;
}

// One keep-alive socket at most, so the second request either reuses the
// first one's connection or proves it was closed.
function get(port: number, path: string, agent: Agent): Promise<Reply> {
  return new Promise((resolve, reject) => {
    let socketClosed: Promise<void> = Promise.resolve();
    const req = request({ host: "127.0.0.1", port, path, agent });
    req.on("socket", (socket: Socket) => {
      socketClosed = new Promise((done) => socket.once("close", () => done()));
    });
    req.on("response", (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        body += chunk;
      });
      res.on("end", () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body,
          reusedSocket: req.reusedSocket,
          socketClosed,
        });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) =>
      setTimeout(() => reject(new Error(`${what} did not happen within ${ms} ms`)), ms),
    ),
  ]);
}

// Holds a request inside its handler until the test has started draining.
interface Gate {
  arrived: Promise<void>;
  markArrived(): void;
  released: Promise<void>;
  release(): void;
}

function newGate(): Gate {
  let markArrived = () => {};
  let release = () => {};
  const arrived = new Promise<void>((done) => {
    markArrived = done;
  });
  const released = new Promise<void>((done) => {
    release = done;
  });
  return { arrived, markArrived, released, release };
}

let gate = newGate();

// The header sequence of the SSE branches in routes/chat.ts, plus the other
// ways a route can write the Connection header.
function sseApp(): express.Express {
  const app = express();
  app.get("/sse", (_req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();
    res.write(`data: ${JSON.stringify({ text: "hi" })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  app.get("/write-head-array", (_req, res) => {
    res.writeHead(200, ["Connection", "keep-alive", "Content-Type", "text/plain"]);
    res.end("ok");
  });
  app.get("/write-head-object", (_req, res) => {
    res.writeHead(200, { Connection: "keep-alive", "Content-Type": "text/plain" });
    res.end("ok");
  });
  app.get("/append", (_req, res) => {
    res.appendHeader("Connection", "keep-alive");
    res.send("ok");
  });
  app.get("/remove", (_req, res) => {
    res.removeHeader("Connection");
    res.send("ok");
  });
  app.get("/plain", (_req, res) => {
    res.json({ ok: true });
  });
  // In flight when draining starts, before any header is written.
  app.get("/slow", async (_req, res) => {
    gate.markArrived();
    await gate.released;
    res.setHeader("Connection", "keep-alive");
    res.json({ ok: true });
  });
  // In flight when draining starts, with keep-alive already on the wire.
  app.get("/slow-sse", async (_req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();
    res.write(`data: ${JSON.stringify({ text: "before" })}\n\n`);
    gate.markArrived();
    await gate.released;
    res.write(`data: ${JSON.stringify({ text: "after" })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  return app;
}

describe("createDrainableServer", () => {
  let drainable: DrainableServer | undefined;
  let agent: Agent | undefined;

  afterEach(async () => {
    agent?.destroy();
    if (drainable) {
      const { server } = drainable;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    drainable = undefined;
    agent = undefined;
  });

  async function start(): Promise<number> {
    gate = newGate();
    drainable = createDrainableServer(sseApp());
    const { server } = drainable;
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    agent = new Agent({ keepAlive: true, maxSockets: 1 });
    return (server.address() as AddressInfo).port;
  }

  it("keeps connections alive until draining starts", async () => {
    const port = await start();
    const first = await get(port, "/sse", agent!);
    const second = await get(port, "/plain", agent!);

    expect(first.headers.connection).toBe("keep-alive");
    expect(second.reusedSocket).toBe(true);
  });

  it.each(["/sse", "/write-head-array", "/write-head-object", "/append", "/remove", "/plain"])(
    "closes the connection after %s once draining, whatever the route sets",
    async (path) => {
      const port = await start();
      drainable!.startDraining();

      const first = await get(port, path, agent!);
      const second = await get(port, "/plain", agent!);

      expect(first.status).toBe(200);
      expect(first.headers.connection).toBe("close");
      expect(second.reusedSocket).toBe(false);
    },
  );

  it("closes a request in flight before its headers once it is answered", async () => {
    const port = await start();
    const pending = get(port, "/slow", agent!);
    await gate.arrived;
    drainable!.startDraining();
    gate.release();

    const first = await pending;
    const second = await get(port, "/plain", agent!);

    expect(first.status).toBe(200);
    expect(first.body).toBe('{"ok":true}');
    expect(first.headers.connection).toBe("close");
    expect(second.reusedSocket).toBe(false);
  });

  it("ends the socket behind an SSE stream that was already promised keep-alive", async () => {
    const port = await start();
    const pending = get(port, "/slow-sse", agent!);
    await gate.arrived;
    drainable!.startDraining();
    gate.release();

    const first = await pending;
    // The keep-alive header went out before draining started, so the server
    // has to close the connection itself; the agent would otherwise keep it.
    await within(first.socketClosed, 1_000, "the server closing the SSE connection");
    const second = await get(port, "/plain", agent!);

    expect(first.headers.connection).toBe("keep-alive");
    expect(first.body).toBe(
      'data: {"text":"before"}\n\ndata: {"text":"after"}\n\ndata: [DONE]\n\n',
    );
    expect(second.status).toBe(200);
    expect(second.reusedSocket).toBe(false);
  });

  it("leaves an in-flight connection open when draining never starts", async () => {
    const port = await start();
    const pending = get(port, "/slow-sse", agent!);
    await gate.arrived;
    gate.release();

    await pending;
    const second = await get(port, "/plain", agent!);

    expect(second.reusedSocket).toBe(true);
  });

  it("still serves the SSE body while draining", async () => {
    const port = await start();
    drainable!.startDraining();

    const reply = await get(port, "/sse", agent!);

    expect(reply.headers["content-type"]).toBe("text/event-stream");
    expect(reply.body).toBe('data: {"text":"hi"}\n\ndata: [DONE]\n\n');
  });
});
