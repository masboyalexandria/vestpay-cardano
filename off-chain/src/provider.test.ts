import { BlockfrostProvider, KoiosProvider, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { makeProvider, makeProviderWithInfo } from "./provider.js";

// Constructors are lazy (no network), so provider selection is testable
// offline.

describe("makeProvider", () => {
  it("defaults to keyless Koios preprod (networkId 0)", () => {
    const info = makeProviderWithInfo({});
    expect(info.provider).toBeInstanceOf(KoiosProvider);
    expect(info.kind).toBe("koios");
    expect(info.network).toBe("preprod");
    expect(info.networkId).toBe(0);
    expect(makeProvider({})).toBeInstanceOf(KoiosProvider);
  });

  it("uses Blockfrost when BLOCKFROST_PROJECT_ID is set", () => {
    const info = makeProviderWithInfo({ BLOCKFROST_PROJECT_ID: "preprodExample" });
    expect(info.provider).toBeInstanceOf(BlockfrostProvider);
    expect(info.kind).toBe("blockfrost");
  });

  it("uses Blockfrost (Demeter host) when DEMETER_API_KEY is set", () => {
    const info = makeProviderWithInfo({ DEMETER_API_KEY: "example-key" });
    expect(info.provider).toBeInstanceOf(BlockfrostProvider);
    expect(info.kind).toBe("blockfrost");
  });

  it("INDEXER_URL (local devnet seam) wins over provider keys", () => {
    const info = makeProviderWithInfo({
      INDEXER_URL: "http://localhost:3001",
      BLOCKFROST_PROJECT_ID: "preprodExample",
    });
    expect(info.provider).toBeInstanceOf(YaciProvider);
    expect(info.kind).toBe("yaci");
  });
});
