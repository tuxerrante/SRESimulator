import { NextRequest, NextResponse } from "next/server";
import { isIP } from "node:net";
import {
  ANONYMOUS_PROOF_COOKIE,
  ANONYMOUS_PROOF_TTL_MS,
  VIEWER_SESSION_COOKIE,
} from "@shared/auth/constants";
import {
  createAnonymousProofToken,
  hashAnonymousProofUserAgent,
  readAnonymousProofToken,
} from "@shared/auth/anonymous-proof";
import { createSignedClientIp } from "@shared/auth/client-ip";
import { REQUEST_ID_HEADER } from "@shared/telemetry/constants";
import {
  getTrustedClientIpHeader,
  isSecureRequest,
  isValidHeaderName,
  shouldTrustProxyHeaders,
} from "@/lib/auth/request-context";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function assertTrustedProxySigningConfiguration(): void {
  // Checked whether or not proxy headers are trusted, because the proxy
  // strips this header on every hop regardless, and `Headers.delete()`
  // throws on a malformed name. Failing at module load beats a 500 on every
  // proxied request with a stack trace that never names the variable.
  const headerName = getTrustedClientIpHeader();
  if (!isValidHeaderName(headerName)) {
    throw new Error(
      `TRUSTED_CLIENT_IP_HEADER is not a valid HTTP header name: "${headerName}"`,
    );
  }

  if (
    shouldTrustProxyHeaders() &&
    !process.env.ANTI_ABUSE_HMAC_SECRET?.trim()
  ) {
    throw new Error(
      "TRUST_PROXY_HEADERS=true requires ANTI_ABUSE_HMAC_SECRET for signed client IP verification",
    );
  }
}

function readIpHeader(value: string | null): string | null {
  const candidate = value?.trim();
  if (!candidate || isIP(candidate) === 0) {
    return null;
  }
  return candidate;
}

function getBackendBaseUrl(): string {
  const base = process.env.BACKEND_INTERNAL_BASE_URL || "http://127.0.0.1:8080";
  return base.endsWith("/") ? base.slice(0, -1) : base;
}

function getTrustedClientIp(request: NextRequest): string | null {
  if (!shouldTrustProxyHeaders()) {
    return null;
  }

  // Only the edge-generated address is trustworthy, and exactly one header
  // carries it -- never a fallback chain. `x-forwarded-for` and `x-real-ip`
  // are caller-controlled unless a Layer-7 proxy overwrites them: the AKS
  // Gateway sits behind a Layer-4 Azure Load Balancer that never sets them,
  // so accepting either there would let a client forge its own identity and
  // mint unlimited anonymous trials. Which header is authoritative is a
  // property of the edge, which is why the name is configuration; trying a
  // second header when the first is absent would hand that guarantee back.
  return readIpHeader(request.headers.get(getTrustedClientIpHeader()));
}

function upsertCookieHeader(
  cookieHeader: string | null,
  cookieName: string,
  cookieValue: string
): string {
  const cookies = (cookieHeader ?? "")
    .split(";")
    .map((cookie) => cookie.trim())
    .filter(Boolean)
    .filter((cookie) => !cookie.startsWith(`${cookieName}=`));

  cookies.push(`${cookieName}=${cookieValue}`);
  return cookies.join("; ");
}

function isScenarioProxyRequest(request: NextRequest): boolean {
  return request.method === "POST" && request.nextUrl.pathname === "/api/scenario";
}

function isAiProxyRequest(request: NextRequest): boolean {
  return request.method === "POST" && (
    request.nextUrl.pathname === "/api/chat" ||
    request.nextUrl.pathname === "/api/command" ||
    request.nextUrl.pathname === "/api/scenario"
  );
}

function buildSafeRequestId(): string | undefined {
  try {
    return crypto.randomUUID();
  } catch {
    return undefined;
  }
}

async function proxyRequest(request: NextRequest): Promise<NextResponse> {
  const backendPath = request.nextUrl.pathname || "/";
  const targetUrl = `${getBackendBaseUrl()}${backendPath}${request.nextUrl.search}`;

  const headers = new Headers(request.headers);
  if (!headers.get(REQUEST_ID_HEADER)) {
    const requestId = buildSafeRequestId();
    if (requestId) {
      headers.set(REQUEST_ID_HEADER, requestId);
    }
  }
  headers.delete("host");
  headers.delete("content-length");
  headers.delete("connection");
  headers.delete("x-forwarded-for");
  headers.delete("x-real-ip");
  headers.delete("x-envoy-external-address");
  // The configured header too, which is not necessarily one of the three
  // above: the backend must receive the client address only as the signed
  // `x-sresim-client-ip` below, so no caller-supplied IP header may survive
  // this hop and become something a future backend change could read.
  headers.delete(getTrustedClientIpHeader());
  headers.delete("forwarded");
  headers.delete("x-sresim-client-ip");
  headers.delete("x-sresim-client-ip-signature");

  const trustProxyHeaders = shouldTrustProxyHeaders();
  const hasBody = request.method !== "GET" && request.method !== "HEAD";
  const antiAbuseSecret = process.env.ANTI_ABUSE_HMAC_SECRET;
  const clientIp = getTrustedClientIp(request);
  if (trustProxyHeaders && isAiProxyRequest(request) && !clientIp) {
    return NextResponse.json({ error: "Trusted proxy client IP verification failed" }, { status: 400 });
  }
  if (clientIp && antiAbuseSecret) {
    headers.set("x-sresim-client-ip", clientIp);
    headers.set("x-sresim-client-ip-signature", createSignedClientIp(clientIp, antiAbuseSecret));
  }

  let body: BodyInit | undefined;
  let anonymousProofToSet: string | null = null;
  if (hasBody) {
    if (
      isScenarioProxyRequest(request) &&
      request.headers.get("content-type")?.includes("application/json")
    ) {
      const parsed: Record<string, unknown> | null = await request.json().catch(() => null);
      if (!parsed || typeof parsed !== "object") {
        return NextResponse.json({ error: "Malformed JSON request body" }, { status: 400 });
      }
      const fingerprintHash =
        typeof parsed.fingerprintHash === "string" ? parsed.fingerprintHash : null;
      const userAgent = request.headers.get("user-agent") ?? "";
      const existingProofToken = request.cookies.get(ANONYMOUS_PROOF_COOKIE)?.value ?? null;
      const existingProof =
        existingProofToken && antiAbuseSecret
          ? readAnonymousProofToken(existingProofToken, antiAbuseSecret, { userAgent })
          : null;

      if (
        !request.cookies.get(VIEWER_SESSION_COOKIE)?.value &&
        !existingProof &&
        fingerprintHash &&
        antiAbuseSecret
      ) {
        const issuedAt = Date.now();
        anonymousProofToSet = createAnonymousProofToken(
          {
            fingerprintHash,
            userAgentHash: hashAnonymousProofUserAgent(userAgent),
            issuedAt,
            expiresAt: issuedAt + ANONYMOUS_PROOF_TTL_MS,
          },
          antiAbuseSecret
        );
      }

      // A proof the browser sent is already in the cookie header: writing its
      // decoded value back would fail on a line break, and print it in the log.
      if (anonymousProofToSet) {
        headers.set(
          "cookie",
          upsertCookieHeader(
            request.headers.get("cookie"),
            ANONYMOUS_PROOF_COOKIE,
            anonymousProofToSet
          )
        );
      }

      delete parsed.fingerprintHash;
      body = JSON.stringify(parsed);
    } else {
      body = await request.arrayBuffer();
    }
  }

  try {
    const upstream = await fetch(targetUrl, {
      method: request.method,
      headers,
      body,
      redirect: "manual",
      cache: "no-store",
      // Next cancels the upstream reply only once its headers are here; before
      // that, a player who leaves the chat would go unnoticed. Chat only: the
      // other routes save state and must finish.
      signal: backendPath === "/api/chat" ? request.signal : undefined,
    });

    const response = new NextResponse(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: upstream.headers,
    });
    if (anonymousProofToSet) {
      response.cookies.set({
        name: ANONYMOUS_PROOF_COOKIE,
        value: anonymousProofToSet,
        httpOnly: true,
        sameSite: "lax",
        secure: isSecureRequest(request),
        path: "/",
        maxAge: Math.floor(ANONYMOUS_PROOF_TTL_MS / 1000),
      });
    }
    return response;
  } catch {
    return NextResponse.json({ error: "Backend proxy failed" }, { status: 502 });
  }
}

export const GET = proxyRequest;
export const POST = proxyRequest;
export const PUT = proxyRequest;
export const PATCH = proxyRequest;
export const DELETE = proxyRequest;
export const OPTIONS = proxyRequest;
export const HEAD = proxyRequest;

assertTrustedProxySigningConfiguration();
