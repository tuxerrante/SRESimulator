import * as Sentry from "@sentry/nextjs";
import {
  SENTRY_DATA_COLLECTION,
  shouldInitSentry,
} from "./src/lib/telemetry/bootstrap-config";

if (
  shouldInitSentry(
    process.env.NEXT_PUBLIC_SENTRY_ENABLED,
    process.env.NEXT_PUBLIC_SENTRY_DSN,
  )
) {
  Sentry.init({
    dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,
    environment: process.env.NEXT_PUBLIC_SENTRY_ENVIRONMENT ?? "development",
    dataCollection: SENTRY_DATA_COLLECTION,
  });
}
