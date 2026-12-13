import {
  createServer,
  type RequestListener,
  type Server,
  type ServerResponse,
} from "node:http";

function isConnectionHeader(name: string): boolean {
  return name.toLowerCase() === "connection";
}

/**
 * Make this response close its connection, whatever the route sets later.
 *
 * Node takes a `Connection` header the app writes as the final word: setting
 * `keep-alive` turns shouldKeepAlive back on, so a route that streams SSE with
 * `Connection: keep-alive` would leave a reusable socket behind. Every way a
 * route can reach that header (setHeader, appendHeader, removeHeader and
 * writeHead, which goes through the first two once a header exists) is pinned
 * to `close` for this one response.
 */
export function forceConnectionClose(res: ServerResponse): void {
  res.shouldKeepAlive = false;
  res.setHeader("Connection", "close");

  const setHeader = res.setHeader;
  const appendHeader = res.appendHeader;
  const removeHeader = res.removeHeader;

  res.setHeader = function (
    this: ServerResponse,
    name: string,
    value: number | string | readonly string[],
  ) {
    return setHeader.call(this, name, isConnectionHeader(name) ? "close" : value);
  };
  res.appendHeader = function (
    this: ServerResponse,
    name: string,
    value: string | readonly string[],
  ) {
    if (isConnectionHeader(name)) {
      return setHeader.call(this, "Connection", "close");
    }
    return appendHeader.call(this, name, value);
  };
  res.removeHeader = function (this: ServerResponse, name: string) {
    if (!isConnectionHeader(name)) removeHeader.call(this, name);
  };
}

export interface DrainableServer {
  server: Server;
  /** From now on every response closes its connection after it is sent. */
  startDraining(): void;
}

/**
 * An HTTP server that can be told to stop reusing connections before it
 * closes.
 *
 * Clients that reach this pod through a Service (the frontend's fetch pool)
 * keep their keep-alive connections after the endpoint is removed. server.close()
 * destroys the idle ones while a client may be writing its next request to one
 * of them, and that request fails. Draining first lets each pooled connection
 * be closed by the response it carries instead. The server keeps accepting
 * connections while it drains: the pod is already out of the endpoints, so
 * only stragglers arrive, and refusing them would fail them.
 */
export function createDrainableServer(handler: RequestListener): DrainableServer {
  let draining = false;
  const server = createServer((req, res) => {
    if (draining) forceConnectionClose(res);
    handler(req, res);
  });
  return {
    server,
    startDraining: () => {
      draining = true;
    },
  };
}
