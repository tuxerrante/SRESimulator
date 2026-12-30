import { Children, isValidElement } from "react";
import type { ReactElement, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/font/google", () => ({
  Geist: () => ({ variable: "font-geist-sans" }),
  Geist_Mono: () => ({ variable: "font-geist-mono" }),
}));

vi.mock("next/server", () => ({ connection: async () => undefined }));

vi.mock("next/script", () => ({
  default: function MockNextScript() {
    return null;
  },
}));

function asElementWithProps(
  node: ReactNode,
): ReactElement<Record<string, unknown>> | null {
  return isValidElement(node)
    ? (node as ReactElement<Record<string, unknown>>)
    : null;
}

describe("RootLayout", () => {
  const originalEnv = process.env;

  beforeEach(async () => {
    vi.resetModules();
    process.env = { ...originalEnv };
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  it("builds link previews on the public address known when the server runs", async () => {
    const { generateMetadata } = await import("./layout");

    process.env.PUBLIC_APP_ORIGIN = "https://play.example.com";
    expect((await generateMetadata()).metadataBase).toEqual(new URL("https://play.example.com"));
    process.env.PUBLIC_APP_ORIGIN = "not an address";
    expect((await generateMetadata()).metadataBase).toBeUndefined();
    delete process.env.PUBLIC_APP_ORIGIN;
    expect((await generateMetadata()).metadataBase).toBeUndefined();
  });

  it("loads runtime sentry bootstrap from the telemetry config route", async () => {
    const { default: RootLayout } = await import("./layout");

    const tree = RootLayout({
      children: <div>hello runtime</div>,
    });

    const htmlElement = asElementWithProps(tree);
    const htmlChildren = Children.toArray(
      (htmlElement?.props.children ?? null) as ReactNode,
    );
    const body = htmlChildren.find((child) => {
      const element = asElementWithProps(child);
      return element?.type === "body";
    });

    expect(body).toBeTruthy();
    const bodyElement = asElementWithProps(body);
    const bodyChildren = Children.toArray(
      (bodyElement?.props.children ?? null) as ReactNode,
    );
    const script = bodyChildren.find(
      (child) => {
        const element = asElementWithProps(child);
        return (
          element?.props.id === "sentry-browser-runtime-config" &&
          element?.props.strategy === "afterInteractive"
        );
      },
    );

    expect(script).toBeTruthy();
    const scriptElement = asElementWithProps(script);
    expect(scriptElement?.props.src).toBe("/api/telemetry/browser-config");
  });

  it("mounts the maintenance banner ahead of every page", async () => {
    const { default: RootLayout } = await import("./layout");
    const { MaintenanceBanner } = await import("@/components/layout/MaintenanceBanner");

    const tree = asElementWithProps(RootLayout({ children: <div>page</div> }));
    const body = Children.toArray((tree?.props.children ?? null) as ReactNode)
      .map(asElementWithProps)
      .find((element) => element?.type === "body");
    const bodyChildren = Children.toArray((body?.props.children ?? null) as ReactNode)
      .map(asElementWithProps);

    const bannerIndex = bodyChildren.findIndex((element) => element?.type === MaintenanceBanner);
    const pageIndex = bodyChildren.findIndex((element) => element?.type === "div");
    expect(bannerIndex).toBeGreaterThanOrEqual(0);
    expect(bannerIndex).toBeLessThan(pageIndex);
  });
});
