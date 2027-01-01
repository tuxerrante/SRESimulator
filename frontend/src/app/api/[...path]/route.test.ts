// @vitest-environment node
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACTOR_REF_HEADER,
  GAME_SESSION_REF_HEADER,
  REQUEST_ID_HEADER,
} from "@shared/telemetry/constants";
import { GET, POST } from "./route";

function buildRequestBody(pathname: string): string {
  if (pathname === "/api/scenario") {
    return JSON.stringify({ difficulty: "easy" });
  }

  if (pathname === "/api/command") {
    return JSON.stringify({
      sessionToken: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      command: "oc get pods",
      type: "oc",
      scenario: null,
    });
  }

  return JSON.stringify({
    sessionToken: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
    messages: [{ role: "user", content: "hello" }],
    scenario: null,
    currentPhase: "reading",
  });
}

describe("frontend backend proxy route", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.ANTI_ABUSE_HMAC_SECRET;
    delete process.env.BACKEND_INTERNAL_BASE_URL;
    delete process.env.TRUST_PROXY_HEADERS;
    delete process.env.TRUSTED_CLIENT_IP_HEADER;
    delete process.env.PUBLIC_APP_ORIGIN;
  });

  it("preserves incoming correlation headers when proxying to the backend", async () => {
    process.env.BACKEND_INTERNAL_BASE_URL = "http://backend.test";

    const fetchMock = vi.fn().mockResolvedValue(
      new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const request = new NextRequest("http://localhost:3000/api/chat?stream=1", {
      method: "GET",
      headers: {
        [REQUEST_ID_HEADER]: "3a8f6d6e-32ef-4a97-8891-0bc5987888f1",
        [ACTOR_REF_HEADER]: "2c9374a5-94f3-4c58-aab5-413f28643f03",
        [GAME_SESSION_REF_HEADER]: "4d2c91fa8e7b6a10",
      },
    });

    const response = await GET(request);

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [url, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = options.headers as Headers;

    expect(url).toBe("http://backend.test/api/chat?stream=1");
    expect(headers.get(REQUEST_ID_HEADER)).toBe("3a8f6d6e-32ef-4a97-8891-0bc5987888f1");
    expect(headers.get(ACTOR_REF_HEADER)).toBe("2c9374a5-94f3-4c58-aab5-413f28643f03");
    expect(headers.get(GAME_SESSION_REF_HEADER)).toBe("4d2c91fa8e7b6a10");
    expect(headers.get("x-sresim-client-ip")).toBeNull();
    expect(headers.get("x-sresim-client-ip-signature")).toBeNull();
  });

  it.each([
    ["/api/chat", true],
    ["/api/command", false],
  ])("tells the backend when the browser leaves %s: %s", async (path, forwarded) => {
    process.env.BACKEND_INTERNAL_BASE_URL = "http://backend.test";
    const fetchMock = vi.fn().mockResolvedValue(new Response("ok"));
    vi.stubGlobal("fetch", fetchMock);
    const leave = new AbortController();

    await POST(
      new NextRequest(`http://localhost:3000${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: buildRequestBody(path),
        signal: leave.signal,
      }),
    );
    leave.abort();

    const [, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(options.signal?.aborted ?? false).toBe(forwarded);
  });

  it("fails open when request-id generation is unavailable", async () => {
    process.env.BACKEND_INTERNAL_BASE_URL = "http://backend.test";

    const fetchMock = vi.fn().mockResolvedValue(
      new Response("ok", {
        status: 200,
        headers: { "content-type": "text/plain" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const request = new NextRequest("http://localhost:3000/api/chat", {
      method: "GET",
    });

    vi.stubGlobal("crypto", {
      randomUUID() {
        throw new Error("randomUUID unavailable");
      },
    } as unknown as Crypto);

    const response = await GET(request);

    expect(response.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const [, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = options.headers as Headers;
    expect(headers.get(REQUEST_ID_HEADER)).toBeNull();
  });

  it("mints an anonymous proof cookie and strips the raw fingerprint from scenario requests", async () => {
    process.env.ANTI_ABUSE_HMAC_SECRET = "test-hmac";
    process.env.BACKEND_INTERNAL_BASE_URL = "http://backend.internal";

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const request = new NextRequest("http://localhost/api/scenario", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "Proxy Test Browser",
        "x-forwarded-for": "203.0.113.5, 10.0.0.1",
      },
      body: JSON.stringify({
        difficulty: "easy",
        turnstileToken: "token-123",
        fingerprintHash: "fingerprint-123",
      }),
    });

    const response = await POST(request);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [targetUrl, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(targetUrl).toBe("http://backend.internal/api/scenario");
    const headers = options.headers as Headers;
    expect(headers.get("x-forwarded-for")).toBeNull();
    expect(headers.get("x-sresim-client-ip")).toBeNull();
    expect(headers.get("x-sresim-client-ip-signature")).toBeNull();
    expect(headers.get("cookie")).toContain("sresim_anonymous_proof=");
    expect(options.body).toBe(JSON.stringify({ difficulty: "easy", turnstileToken: "token-123" }));
    expect(response.cookies.get("sresim_anonymous_proof")?.value).toBeTruthy();
  });

  it.each(['{"a": x', "null"])("refuses the scenario request body %s without calling the backend", async (body) => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const response = await POST(
      new NextRequest("http://localhost:3000/api/scenario", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Malformed JSON request body" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("forwards a proof cookie with an encoded line break as it came", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const cookie = "sresim_anonymous_proof=forged%0Aline";

    const response = await POST(
      new NextRequest("http://localhost:3000/api/scenario", {
        method: "POST",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify({ difficulty: "easy" }),
      }),
    );

    expect(response.status).toBe(200);
    expect((fetchMock.mock.calls[0][1].headers as Headers).get("cookie")).toBe(cookie);
  });

  it("ignores caller-supplied forwarding headers even when proxy trust is enabled", async () => {
    process.env.ANTI_ABUSE_HMAC_SECRET = "test-hmac";
    process.env.BACKEND_INTERNAL_BASE_URL = "http://backend.internal";
    process.env.TRUST_PROXY_HEADERS = "true";

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const request = new NextRequest("https://play.example.com/api/scenario", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "Proxy Test Browser",
        "x-real-ip": "203.0.113.5",
        "x-forwarded-for": "203.0.113.5, 10.0.0.1",
      },
      body: JSON.stringify({
        difficulty: "easy",
        turnstileToken: "token-123",
        fingerprintHash: "fingerprint-123",
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toEqual({
      error: "Trusted proxy client IP verification failed",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("uses the client IP detected by Envoy Gateway", async () => {
    process.env.ANTI_ABUSE_HMAC_SECRET = "test-hmac";
    process.env.BACKEND_INTERNAL_BASE_URL = "http://backend.internal";
    process.env.TRUST_PROXY_HEADERS = "true";

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const request = new NextRequest("https://play.example.com/api/scenario", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "Proxy Test Browser",
        "x-envoy-external-address": "203.0.113.6",
        "x-forwarded-for": "198.51.100.99, 203.0.113.6",
      },
      body: JSON.stringify({
        difficulty: "easy",
        turnstileToken: "token-123",
        fingerprintHash: "fingerprint-123",
      }),
    });

    await POST(request);

    const [, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = options.headers as Headers;
    expect(headers.get("x-envoy-external-address")).toBeNull();
    expect(headers.get("x-sresim-client-ip")).toBe("203.0.113.6");
    expect(headers.get("x-sresim-client-ip-signature")).toBeTruthy();
  });

  it("rejects a spoofable single-entry X-Forwarded-For without an edge address", async () => {
    process.env.ANTI_ABUSE_HMAC_SECRET = "test-hmac";
    process.env.BACKEND_INTERNAL_BASE_URL = "http://backend.internal";
    process.env.TRUST_PROXY_HEADERS = "true";

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const request = new NextRequest("https://play.example.com/api/scenario", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "Proxy Test Browser",
        "x-forwarded-for": "203.0.113.7",
      },
      body: JSON.stringify({
        difficulty: "easy",
        turnstileToken: "token-123",
        fingerprintHash: "fingerprint-123",
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // The AKS default is Envoy's header. On k3s/Traefik that header is never
  // set, so without this knob getTrustedClientIp returns null on the OCI box
  // and -- with requireAnonymousClientIp on -- every anonymous /api/chat,
  // /api/command and /api/scenario answers 400. These four cases are the
  // reason the header name is configuration rather than a constant.
  it("reads the configured header and still ignores a client-supplied X-Forwarded-For", async () => {
    process.env.ANTI_ABUSE_HMAC_SECRET = "test-hmac";
    process.env.BACKEND_INTERNAL_BASE_URL = "http://backend.internal";
    process.env.TRUST_PROXY_HEADERS = "true";
    process.env.TRUSTED_CLIENT_IP_HEADER = "x-real-ip";

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const request = new NextRequest("https://play.example.com/api/scenario", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "Proxy Test Browser",
        "x-real-ip": "203.0.113.10",
        // Traefik overwrites X-Real-Ip for an untrusted peer but appends to
        // X-Forwarded-For, so the left-most entry here is still whatever the
        // caller sent. Configuring one header must not start a fallback
        // chain onto another.
        "x-forwarded-for": "198.51.100.4, 203.0.113.10",
      },
      body: JSON.stringify({
        difficulty: "easy",
        turnstileToken: "token-123",
        fingerprintHash: "fingerprint-123",
      }),
    });

    await POST(request);

    const [, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = options.headers as Headers;
    expect(headers.get("x-sresim-client-ip")).toBe("203.0.113.10");
    expect(headers.get("x-forwarded-for")).toBeNull();
    expect(headers.get("x-real-ip")).toBeNull();
  });

  it("ignores the Envoy header once a different one is configured", async () => {
    process.env.ANTI_ABUSE_HMAC_SECRET = "test-hmac";
    process.env.BACKEND_INTERNAL_BASE_URL = "http://backend.internal";
    process.env.TRUST_PROXY_HEADERS = "true";
    process.env.TRUSTED_CLIENT_IP_HEADER = "x-real-ip";

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const request = new NextRequest("https://play.example.com/api/scenario", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "Proxy Test Browser",
        "x-envoy-external-address": "203.0.113.20",
      },
      body: JSON.stringify({
        difficulty: "easy",
        turnstileToken: "token-123",
        fingerprintHash: "fingerprint-123",
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("strips the configured header before forwarding, even when it is not one of the well-known three", async () => {
    process.env.ANTI_ABUSE_HMAC_SECRET = "test-hmac";
    process.env.BACKEND_INTERNAL_BASE_URL = "http://backend.internal";
    process.env.TRUST_PROXY_HEADERS = "true";
    process.env.TRUSTED_CLIENT_IP_HEADER = "cf-connecting-ip";

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const request = new NextRequest("https://play.example.com/api/scenario", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "Proxy Test Browser",
        "cf-connecting-ip": "203.0.113.30",
      },
      body: JSON.stringify({
        difficulty: "easy",
        turnstileToken: "token-123",
        fingerprintHash: "fingerprint-123",
      }),
    });

    await POST(request);

    const [, options] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = options.headers as Headers;
    expect(headers.get("x-sresim-client-ip")).toBe("203.0.113.30");
    // The backend must see the address only as the signed header. The static
    // strip list cannot cover a name that is configuration, so the proxy
    // deletes the configured one too.
    expect(headers.get("cf-connecting-ip")).toBeNull();
  });

  it("refuses to load with a malformed TRUSTED_CLIENT_IP_HEADER", async () => {
    process.env.TRUSTED_CLIENT_IP_HEADER = "x real ip";

    vi.resetModules();
    await expect(import("./route")).rejects.toThrow(
      /TRUSTED_CLIENT_IP_HEADER is not a valid HTTP header name/,
    );
    vi.resetModules();
  });

  it.each(["/api/chat", "/api/command"])(
    "rejects %s when proxy trust is enabled but the client IP is unavailable",
    async (pathname) => {
      process.env.BACKEND_INTERNAL_BASE_URL = "http://backend.internal";
      process.env.TRUST_PROXY_HEADERS = "true";
      process.env.ANTI_ABUSE_HMAC_SECRET = "test-hmac";

      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      );
      vi.stubGlobal("fetch", fetchMock);

      const request = new NextRequest(`https://play.example.com${pathname}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
        },
        body: buildRequestBody(pathname),
      });

      const response = await POST(request);

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({
        error: "Trusted proxy client IP verification failed",
      });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["/api/chat", {
      sessionToken: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      messages: [{ role: "user", content: "hello" }],
      scenario: null,
      currentPhase: "reading",
    }],
    ["/api/command", {
      sessionToken: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa",
      command: "oc get pods",
      type: "oc",
      scenario: null,
    }],
  ])(
    "preserves sessionToken when proxying %s",
    async (pathname, payload) => {
      process.env.ANTI_ABUSE_HMAC_SECRET = "test-hmac";
      process.env.BACKEND_INTERNAL_BASE_URL = "http://backend.internal";
      process.env.TRUST_PROXY_HEADERS = "true";

      const fetchMock = vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      );
      vi.stubGlobal("fetch", fetchMock);

      const request = new NextRequest(`https://play.example.com${pathname}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-envoy-external-address": "203.0.113.5",
          "x-forwarded-for": "203.0.113.5, 10.0.0.1",
        },
        body: JSON.stringify(payload),
      });

      const response = await POST(request);

      expect(response.status).toBe(200);
      const [, options] = fetchMock.mock.calls[0] as [string, RequestInit];
      const proxiedBody = options.body as ArrayBuffer;
      expect(new TextDecoder().decode(new Uint8Array(proxiedBody))).toBe(
        JSON.stringify(payload),
      );
    },
  );

  it("rejects trusted proxy requests when client IP headers disagree", async () => {
    process.env.ANTI_ABUSE_HMAC_SECRET = "test-hmac";
    process.env.BACKEND_INTERNAL_BASE_URL = "http://backend.internal";
    process.env.TRUST_PROXY_HEADERS = "true";

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const request = new NextRequest("https://play.example.com/api/scenario", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "Proxy Test Browser",
        "x-real-ip": "203.0.113.7",
        "x-forwarded-for": "198.51.100.8, 10.0.0.1",
      },
      body: JSON.stringify({
        difficulty: "easy",
        turnstileToken: "token-123",
        fingerprintHash: "fingerprint-123",
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "Trusted proxy client IP verification failed",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects trusted proxy requests when forwarded chain contains invalid hops", async () => {
    process.env.ANTI_ABUSE_HMAC_SECRET = "test-hmac";
    process.env.BACKEND_INTERNAL_BASE_URL = "http://backend.internal";
    process.env.TRUST_PROXY_HEADERS = "true";

    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })
    );
    vi.stubGlobal("fetch", fetchMock);

    const request = new NextRequest("https://play.example.com/api/scenario", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "Proxy Test Browser",
        "x-real-ip": "203.0.113.7",
        "x-forwarded-for": "garbage, 203.0.113.7",
      },
      body: JSON.stringify({
        difficulty: "easy",
        turnstileToken: "token-123",
        fingerprintHash: "fingerprint-123",
      }),
    });

    const response = await POST(request);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: "Trusted proxy client IP verification failed",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
