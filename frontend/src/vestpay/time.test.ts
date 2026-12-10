import { describe, expect, it } from "vitest";

import {
  deriveChainNowMs,
  deriveValidFrom,
  VALID_FROM_FALLBACK_BUFFER_MS,
} from "./time";

// Pure tests: slotStart stand-in floors to whole seconds, like the
// real slot alignment on preprod (1s slots).

const slotStart = (t: number) => Math.floor(t / 1000) * 1000;

describe("deriveChainNowMs", () => {
  it("uses the provider block time when available", () => {
    const nowMs = 1_800_000_300_000;
    const blockSec = 1_800_000_000;
    expect(deriveChainNowMs(blockSec, nowMs)).toBe(1_800_000_000_000);
  });

  it("falls back to local time minus the buffer without a block time", () => {
    const nowMs = 1_800_000_300_000;
    expect(deriveChainNowMs(null, nowMs)).toBe(
      nowMs - VALID_FROM_FALLBACK_BUFFER_MS,
    );
    expect(deriveChainNowMs(undefined, nowMs)).toBe(
      nowMs - VALID_FROM_FALLBACK_BUFFER_MS,
    );
  });

  it("rejects implausible block times (zero, NaN, ms-scale)", () => {
    const nowMs = 1_800_000_300_000;
    const fallback = nowMs - VALID_FROM_FALLBACK_BUFFER_MS;
    expect(deriveChainNowMs(0, nowMs)).toBe(fallback);
    expect(deriveChainNowMs(Number.NaN, nowMs)).toBe(fallback);
    expect(deriveChainNowMs(1_800_000_000_000, nowMs)).toBe(fallback);
  });
});

describe("deriveValidFrom", () => {
  it("picks block time over a local clock running ahead of the chain", () => {
    // Local clock 5 minutes ahead of chain time: Date.now()-based
    // validity would land in a future slot and be refused.
    const chainMs = 1_800_000_000_000;
    const localNowMs = chainMs + 300_000;
    const validFrom = deriveValidFrom(chainMs / 1000, localNowMs, slotStart);
    expect(validFrom).toBe(slotStart(chainMs));
    expect(validFrom).toBeLessThan(slotStart(localNowMs));
  });

  it("uses block time even when the local clock is behind", () => {
    const chainMs = 1_800_000_000_000;
    const localNowMs = chainMs - 300_000;
    expect(deriveValidFrom(chainMs / 1000, localNowMs, slotStart)).toBe(
      slotStart(chainMs),
    );
  });

  it("falls back to the buffered local clock when the tip fetch fails", () => {
    const localNowMs = 1_800_000_300_000;
    expect(deriveValidFrom(null, localNowMs, slotStart)).toBe(
      slotStart(localNowMs - VALID_FROM_FALLBACK_BUFFER_MS),
    );
  });
});
