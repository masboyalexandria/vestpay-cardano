import { serializeData, serializePlutusScript, type PartEntry, type UTxO } from "@meshsdk/core";
import { vestingScript } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  parseVestPayDatumCbor,
  vestPayDatumToData,
  type VestPayDatum,
} from "./datum";
import {
  cancelParts,
  cancelValidFrom,
  continuationAssets,
  lockParts,
  pauseParts,
  withdrawParts,
} from "./builders";

// Pure tests: a stand-in Plutus script is injected, so nothing here needs
// blueprint/plutus.json or a network (mirrors the off-chain suite).

const BENEFICIARY = "ab".repeat(28);
const LOCKER = "cd".repeat(28);
const GUARDIAN = "12".repeat(28);
const POLICY = "ee".repeat(28);
const TOKEN_NAME = "746f6b";
const TOKEN_UNIT = POLICY + TOKEN_NAME;

const mockScript = vestingScript();
const scriptAddress = serializePlutusScript(mockScript, undefined, 0).address;

const datum: VestPayDatum = {
  vesting: {
    beneficiary: { kind: "key", hash: BENEFICIARY },
    locker: { kind: "key", hash: LOCKER },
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

const scheduleUtxo: UTxO = {
  input: { txHash: "aa".repeat(32), outputIndex: 0 },
  output: {
    address: scriptAddress,
    amount: [
      { unit: "lovelace", quantity: "10000000" },
      { unit: TOKEN_UNIT, quantity: "100" },
    ],
  },
};

type AnyPart = Record<string, any>;

function flatten(parts: PartEntry[]): AnyPart[] {
  return (parts as unknown[]).flat(9).filter(Boolean) as AnyPart[];
}
function outputs(parts: PartEntry[]): AnyPart[] {
  return flatten(parts).filter((p) => p.kind === "output");
}
function spends(parts: PartEntry[]): AnyPart[] {
  return flatten(parts).filter((p) => p.kind === "spend");
}
function guards(parts: PartEntry[]): AnyPart[] {
  return flatten(parts).filter((p) => p.kind === "guard");
}
function datumCbor(part: AnyPart): string {
  return part.output.plutus_data.value.hex as string;
}
function redeemerCbor(part: AnyPart): string {
  return part.witness.redeemer.data.hex as string;
}

describe("lockParts", () => {
  it("locks the full bundle with the inline VestPayDatum at the script address", () => {
    const parts = lockParts({ datum, script: mockScript });
    const [out] = outputs(parts);
    expect(out.output.address).toBe(scriptAddress);
    expect(out.output.amount.coin).toBe("10000000");
    expect(out.output.amount.multiasset[POLICY][TOKEN_NAME]).toBe("100");
    expect(datumCbor(out)).toBe(serializeData(vestPayDatumToData(datum)));
  });

  it("floors ada to the min-UTxO floor when the bundle has no ada entry", () => {
    const tokenOnly: VestPayDatum = {
      ...datum,
      vesting: {
        ...datum.vesting,
        vesting: [{ policyId: POLICY, assetName: TOKEN_NAME, total: 100n }],
      },
    };
    const [out] = outputs(lockParts({ datum: tokenOnly, script: mockScript }));
    expect(out.output.amount.coin).toBe("1500000");
    expect(out.output.amount.multiasset[POLICY][TOKEN_NAME]).toBe("100");
  });

  it("rejects lock assets short of the datum totals", () => {
    expect(() =>
      lockParts({
        datum,
        script: mockScript,
        lockAssets: [{ unit: "lovelace", quantity: "5000000" }],
      }),
    ).toThrow(/short of the datum totals/);
  });

  it("rejects an invalid schedule", () => {
    const bad = { ...datum, vesting: { ...datum.vesting, endTime: 1000 } };
    expect(() => lockParts({ datum: bad, script: mockScript })).toThrow(
      /startTime < endTime < recoveryTime/,
    );
  });
});

describe("withdrawParts (Claim)", () => {
  it("continues total - vested(validFrom) with the byte-identical datum", () => {
    const parts = withdrawParts({ utxo: scheduleUtxo, datum, validFrom: 1500, script: mockScript });
    const [out] = outputs(parts);
    expect(out.output.address).toBe(scriptAddress);
    expect(out.output.amount.coin).toBe("5000000");
    expect(out.output.amount.multiasset[POLICY][TOKEN_NAME]).toBe("50");
    expect(datumCbor(out)).toBe(serializeData(vestPayDatumToData(datum)));
    expect(parseVestPayDatumCbor(datumCbor(out))).toEqual(datum);
  });

  it("floors the continuation ada to the min-UTxO floor near the end", () => {
    // At t=1900 the remainder is 1 ADA + 10 tokens; ada floors to 1.5 ADA.
    const parts = withdrawParts({ utxo: scheduleUtxo, datum, validFrom: 1900, script: mockScript });
    const [out] = outputs(parts);
    expect(out.output.amount.coin).toBe("1500000");
    expect(out.output.amount.multiasset[POLICY][TOKEN_NAME]).toBe("10");
  });

  it("has no continuation at or after endTime (full claim)", () => {
    const parts = withdrawParts({ utxo: scheduleUtxo, datum, validFrom: 2000, script: mockScript });
    expect(outputs(parts)).toHaveLength(0);
    expect(spends(parts)).toHaveLength(1);
  });

  it("uses the Claim redeemer and requires the beneficiary signer", () => {
    const parts = withdrawParts({ utxo: scheduleUtxo, datum, validFrom: 1500, script: mockScript });
    expect(redeemerCbor(spends(parts)[0]!)).toBe(serializeData({ alternative: 0, fields: [] }));
    expect(guards(parts).some((g) => JSON.stringify(g).includes(BENEFICIARY))).toBe(true);
  });

  it("throws while paused", () => {
    expect(() =>
      withdrawParts({
        utxo: scheduleUtxo,
        datum: { ...datum, paused: true },
        validFrom: 1500,
        script: mockScript,
      }),
    ).toThrow(/paused/);
  });
});

describe("continuationAssets", () => {
  it("is total - vested(now) per asset, ada floored", () => {
    expect(continuationAssets(datum, 1500)).toEqual([
      { unit: "lovelace", quantity: "5000000" },
      { unit: TOKEN_UNIT, quantity: "50" },
    ]);
    expect(continuationAssets(datum, 2000)).toEqual([
      { unit: "lovelace", quantity: "1500000" },
    ]);
  });
});

describe("pauseParts (SetPaused)", () => {
  it("continues the full input value with only the paused flag flipped", () => {
    const parts = pauseParts({ utxo: scheduleUtxo, datum, paused: true, script: mockScript });
    const [out] = outputs(parts);
    expect(out.output.amount.coin).toBe("10000000");
    expect(out.output.amount.multiasset[POLICY][TOKEN_NAME]).toBe("100");
    expect(parseVestPayDatumCbor(datumCbor(out))).toEqual({ ...datum, paused: true });
    expect(redeemerCbor(spends(parts)[0]!)).toBe(
      serializeData({ alternative: 2, fields: [{ alternative: 1, fields: [] }] }),
    );
    expect(guards(parts).some((g) => JSON.stringify(g).includes(GUARDIAN))).toBe(true);
  });
});

describe("cancelParts (Cancel)", () => {
  it("recovers with the Cancel redeemer and the locker signer after recovery", () => {
    const parts = cancelParts({ utxo: scheduleUtxo, datum, validFrom: 3001, script: mockScript });
    expect(outputs(parts)).toHaveLength(0);
    expect(redeemerCbor(spends(parts)[0]!)).toBe(serializeData({ alternative: 1, fields: [] }));
    expect(guards(parts).some((g) => JSON.stringify(g).includes(LOCKER))).toBe(true);
  });

  it("throws at or before recoveryTime", () => {
    expect(() =>
      cancelParts({ utxo: scheduleUtxo, datum, validFrom: 3000, script: mockScript }),
    ).toThrow(/after recoveryTime/);
  });

  it("is not blocked by pause", () => {
    const parts = cancelParts({
      utxo: scheduleUtxo,
      datum: { ...datum, paused: true },
      validFrom: 3001,
      script: mockScript,
    });
    expect(spends(parts)).toHaveLength(1);
  });
});

describe("cancelValidFrom", () => {
  const slotStart = (t: number) => Math.floor(t / 1000) * 1000;

  it("is null before recovery passes", () => {
    expect(cancelValidFrom(3000, 2999, slotStart)).toBeNull();
    expect(cancelValidFrom(3000, 3000, slotStart)).toBeNull();
  });

  it("uses the slot-aligned now once it is past recovery", () => {
    expect(cancelValidFrom(3000, 4500, slotStart)).toBe(4000);
  });

  it("bumps to the next slot start inside the boundary slot", () => {
    // recovery at 3500; now=3600 floors to 3000 (<= recovery), so the
    // first valid bound is the next slot start, 4000.
    expect(cancelValidFrom(3500, 3600, slotStart)).toBe(4000);
  });
});
