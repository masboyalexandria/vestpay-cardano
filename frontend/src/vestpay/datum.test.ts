import { serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  adaClaimableNow,
  adaVestedAt,
  adaWithdrawn,
  assertValidVestPayDatum,
  boolToData,
  bundleToAssets,
  cancelRedeemer,
  claimRedeemer,
  parseVestPayDatumCbor,
  requiredRemainder,
  setPausedRedeemer,
  vestedAmounts,
  vestedQuantity,
  vestPayDatumToData,
  vestingDatumToData,
  type VestPayDatum,
} from "./datum";

// Pure tests: no blueprint, no network. Golden vectors pin the exact Data
// shapes the fixed on-chain contract expects (mirrors the off-chain suite).

const BENEFICIARY = "ab".repeat(28);
const LOCKER = "cd".repeat(28);
const GUARDIAN = "12".repeat(28);
const POLICY = "ee".repeat(28);
const TOKEN_NAME = "746f6b"; // "tok"

const sampleDatum: VestPayDatum = {
  vesting: {
    beneficiary: { kind: "key", hash: BENEFICIARY },
    locker: { kind: "script", hash: LOCKER },
    vesting: [
      { policyId: "", assetName: "", total: 10_000_000n },
      { policyId: POLICY, assetName: TOKEN_NAME, total: 100n },
    ],
    startTime: 1000,
    endTime: 2000,
    recoveryTime: 3000,
  },
  guardian: { kind: "key", hash: GUARDIAN },
  paused: false,
};

const adaOnlyDatum: VestPayDatum = {
  ...sampleDatum,
  vesting: {
    ...sampleDatum.vesting,
    vesting: [{ policyId: "", assetName: "", total: 10_000_000n }],
  },
};

describe("datum encoding golden vectors", () => {
  it("encodes the VestingDatum as Constr 0 with 6 fields", () => {
    expect(vestingDatumToData(sampleDatum.vesting)).toEqual({
      alternative: 0,
      fields: [
        { alternative: 0, fields: [BENEFICIARY] }, // key credential
        { alternative: 1, fields: [LOCKER] }, // script credential
        [
          { alternative: 0, fields: ["", "", 10_000_000n] }, // ada entry
          { alternative: 0, fields: [POLICY, TOKEN_NAME, 100n] },
        ],
        1000,
        2000,
        3000,
      ],
    });
  });

  it("encodes the VestPayDatum as Constr 0 [vesting, guardian, paused]", () => {
    expect(vestPayDatumToData(sampleDatum)).toEqual({
      alternative: 0,
      fields: [
        vestingDatumToData(sampleDatum.vesting),
        { alternative: 0, fields: [GUARDIAN] },
        { alternative: 0, fields: [] }, // paused = False
      ],
    });
  });

  it("encodes Bool False as Constr 0 [] and True as Constr 1 []", () => {
    expect(boolToData(false)).toEqual({ alternative: 0, fields: [] });
    expect(boolToData(true)).toEqual({ alternative: 1, fields: [] });
    const paused = vestPayDatumToData({ ...sampleDatum, paused: true }) as {
      fields: unknown[];
    };
    expect(paused.fields[2]).toEqual({ alternative: 1, fields: [] });
  });

  it("encodes redeemers Claim=0, Cancel=1, SetPaused=2 [Bool]", () => {
    expect(claimRedeemer()).toEqual({ alternative: 0, fields: [] });
    expect(cancelRedeemer()).toEqual({ alternative: 1, fields: [] });
    expect(setPausedRedeemer(true)).toEqual({
      alternative: 2,
      fields: [{ alternative: 1, fields: [] }],
    });
    expect(setPausedRedeemer(false)).toEqual({
      alternative: 2,
      fields: [{ alternative: 0, fields: [] }],
    });
  });

  it("round-trips through CBOR (encode -> parse)", () => {
    const cbor = serializeData(vestPayDatumToData(sampleDatum));
    expect(parseVestPayDatumCbor(cbor)).toEqual(sampleDatum);
    const pausedCbor = serializeData(
      vestPayDatumToData({ ...sampleDatum, paused: true }),
    );
    expect(parseVestPayDatumCbor(pausedCbor)).toEqual({ ...sampleDatum, paused: true });
  });
});

describe("vested math boundaries", () => {
  it("is 0 before and at startTime", () => {
    expect(vestedQuantity(10_000n, 1000, 2000, 0)).toBe(0n);
    expect(vestedQuantity(10_000n, 1000, 2000, 1000)).toBe(0n);
  });

  it("is linear (floored) mid-schedule", () => {
    expect(vestedQuantity(10_000n, 1000, 2000, 1500)).toBe(5_000n);
    expect(vestedQuantity(100n, 1000, 2000, 1333)).toBe(33n);
  });

  it("is the total at and after endTime", () => {
    expect(vestedQuantity(10_000n, 1000, 2000, 2000)).toBe(10_000n);
    expect(vestedQuantity(10_000n, 1000, 2000, 9999)).toBe(10_000n);
  });

  it("requiredRemainder is total - vested(now), empty when fully vested", () => {
    expect(requiredRemainder(sampleDatum, 1500)).toEqual([
      { policyId: "", assetName: "", total: 5_000_000n },
      { policyId: POLICY, assetName: TOKEN_NAME, total: 50n },
    ]);
    expect(requiredRemainder(sampleDatum, 2000)).toEqual([]);
    expect(vestedAmounts(sampleDatum, 1500)).toEqual([
      { policyId: "", assetName: "", total: 5_000_000n },
      { policyId: POLICY, assetName: TOKEN_NAME, total: 50n },
    ]);
  });
});

describe("claimable / withdrawn accounting", () => {
  it("tracks vested, withdrawn and claimable across a partial claim", () => {
    // At t=1500 half is vested; the UTxO still holds everything.
    expect(adaVestedAt(adaOnlyDatum, 1500)).toBe(5_000_000n);
    expect(adaWithdrawn(adaOnlyDatum, 10_000_000n)).toBe(0n);
    expect(adaClaimableNow(adaOnlyDatum, 10_000_000n, 1500)).toBe(5_000_000n);
    // After claiming 4 ADA the continuation holds 6 ADA; only 1 more is due.
    expect(adaWithdrawn(adaOnlyDatum, 6_000_000n)).toBe(4_000_000n);
    expect(adaClaimableNow(adaOnlyDatum, 6_000_000n, 1500)).toBe(1_000_000n);
    // At endTime everything left is claimable.
    expect(adaClaimableNow(adaOnlyDatum, 6_000_000n, 2000)).toBe(6_000_000n);
  });

  it("never lets cumulative claims exceed vested(now) (anti-double-withdraw)", () => {
    // UTxO holds 5 ADA after an early claim of 5 ADA at t=1500; at t=1600
    // vested is 6 ADA, so exactly 1 ADA more may be claimed.
    expect(adaClaimableNow(adaOnlyDatum, 5_000_000n, 1600)).toBe(1_000_000n);
    // Before start nothing is claimable.
    expect(adaClaimableNow(adaOnlyDatum, 10_000_000n, 999)).toBe(0n);
  });

  it("returns 0 claimable while paused", () => {
    expect(adaClaimableNow({ ...adaOnlyDatum, paused: true }, 10_000_000n, 2000)).toBe(0n);
  });
});

describe("bundleToAssets", () => {
  it("floors ada to the min-UTxO floor and drops zero entries", () => {
    expect(bundleToAssets([{ policyId: "", assetName: "", total: 100n }])).toEqual([
      { unit: "lovelace", quantity: "1500000" },
    ]);
    expect(
      bundleToAssets([{ policyId: POLICY, assetName: TOKEN_NAME, total: 0n }]),
    ).toEqual([{ unit: "lovelace", quantity: "1500000" }]);
  });

  it("keeps full totals above the floor", () => {
    expect(bundleToAssets(sampleDatum.vesting.vesting)).toEqual([
      { unit: "lovelace", quantity: "10000000" },
      { unit: POLICY + TOKEN_NAME, quantity: "100" },
    ]);
  });
});

describe("bundle / schedule validation", () => {
  it("accepts the sample datum", () => {
    expect(() => assertValidVestPayDatum(sampleDatum)).not.toThrow();
  });

  it("rejects duplicate assets", () => {
    const bad: VestPayDatum = {
      ...sampleDatum,
      vesting: {
        ...sampleDatum.vesting,
        vesting: [
          { policyId: "", assetName: "", total: 1n },
          { policyId: "", assetName: "", total: 2n },
        ],
      },
    };
    expect(() => assertValidVestPayDatum(bad)).toThrow(/strictly ascending/);
  });

  it("rejects startTime >= endTime", () => {
    const bad: VestPayDatum = {
      ...sampleDatum,
      vesting: { ...sampleDatum.vesting, startTime: 2000, endTime: 2000 },
    };
    expect(() => assertValidVestPayDatum(bad)).toThrow(/startTime < endTime < recoveryTime/);
  });

  it("rejects endTime >= recoveryTime", () => {
    const bad: VestPayDatum = {
      ...sampleDatum,
      vesting: { ...sampleDatum.vesting, endTime: 3000, recoveryTime: 3000 },
    };
    expect(() => assertValidVestPayDatum(bad)).toThrow(/startTime < endTime < recoveryTime/);
  });

  it("rejects malformed credential hashes", () => {
    const bad: VestPayDatum = { ...sampleDatum, guardian: { kind: "key", hash: "abcd" } };
    expect(() => assertValidVestPayDatum(bad)).toThrow(/56 hex/);
  });
});
