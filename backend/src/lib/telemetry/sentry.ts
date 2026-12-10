import * as Sentry from "@sentry/node";

let sentryInitialized = false;

// Sentry 11 collects user info, cookies, headers, bodies and AI inputs/outputs
// unless told otherwise. Request bodies and AI payloads carry player chat, so
// every category is switched off explicitly.
export const SENTRY_DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
  graphQL: { document: false, variables: false },
  genAI: { inputs: false, outputs: false },
  mcp: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
} satisfies Sentry.NodeOptions["dataCollection"];

function normalizeSentryRelease(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function isSentryEnabled(): boolean {
  return process.env.SENTRY_ENABLED === "true" && Boolean(process.env.SENTRY_DSN);
}

export function initBackendSentry(): void {
  if (!isSentryEnabled() || sentryInitialized) {
    return;
  }

  Sentry.init({
    dsn: process.env.SENTRY_DSN,
    environment: process.env.SENTRY_ENVIRONMENT ?? "development",
    release: normalizeSentryRelease(process.env.SENTRY_RELEASE),
    dataCollection: SENTRY_DATA_COLLECTION,
  });

  sentryInitialized = true;
}

export { Sentry };
