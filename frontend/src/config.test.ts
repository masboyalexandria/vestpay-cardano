import { KoiosProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { koiosBaseUrl, loadConfig } from "./config";

describe("koiosBaseUrl", () => {
  it("routes Koios through the same-origin proxy when an origin is known", () => {
    expect(koiosBaseUrl("https://vestpay-olive.vercel.app")).toBe(
      "https://vestpay-olive.vercel.app/api/koios",
    );
    expect(koiosBaseUrl("http://127.0.0.1:4173")).toBe(
      "http://127.0.0.1:4173/api/koios",
    );
  });

  it("falls back to the direct Koios URL outside a browser", () => {
    // Vitest runs in Node: no window, so no origin is resolved.
    expect(koiosBaseUrl()).toBe("https://preprod.koios.rest/api/v1");
  });
});

describe("loadConfig", () => {
  it("defaults to a Koios provider pointed at koiosBaseUrl()", () => {
    const cfg = loadConfig();
    expect(cfg.providerKind).toBe("koios");
    expect(cfg.provider).toBeInstanceOf(KoiosProvider);
    const defaults = (
      cfg.provider as unknown as {
        _axiosInstance: {
          defaults: {
            baseURL?: string;
            headers: Record<string, unknown> & {
              get?: (name: string) => unknown;
            };
          };
        };
      }
    )._axiosInstance.defaults;
    expect(defaults.baseURL).toBe(koiosBaseUrl());
    // No bogus "Bearer undefined" Authorization header when keyless:
    // Koios answers that with 403.
    expect(defaults.headers.Authorization).toBeUndefined();
    expect(JSON.stringify(defaults.headers)).not.toContain("Bearer");
  });
});
