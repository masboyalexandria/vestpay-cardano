import { serializeData, serializePlutusScript, type PartEntry, type UTxO } from "@meshsdk/core";
import { vestingScript } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  cancelRedeemer,
  claimRedeemer,
  parseVestPayDatumCbor,
  setPausedRedeemer,
  vestPayDatumToData,
  type VestPayDatum,
} from "./datum.js";
import { cancelParts, lockParts, pauseParts, withdrawParts } from "./builders.js";

// Pure tests: a stand-in Plutus script is injected, so nothing here needs
// blueprint/plutus.json or a network. PartEntry shapes are Mesh v2's:
// output {kind:"output", output:{address, amount:{coin, multiasset},
// plutus_data}}, spend {kind:"spend", witness:{redeemer}}, guard
// {kind:"guard", credential}, validity {kind:"validity", from}.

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

describe("withdrawParts", () => {
  it("partial claim: continuation holds total - vested(now) with identical datum", () => {
    const parts = withdrawParts({
      utxo: scheduleUtxo,
      datum,
      validFrom: 1500,
      script: mockScript,
    });
    const [spendPart] = spends(parts);
    expect(redeemerCbor(spendPart)).toBe(serializeData(claimRedeemer()));
    const [cont] = outputs(parts);
    expect(cont.output.address).toBe(scriptAddress);
    expect(cont.output.amount.coin).toBe("5000000"); // 10M - 5M vested
    expect(cont.output.amount.multiasset[POLICY][TOKEN_NAME]).toBe("50");
    expect(datumCbor(cont)).toBe(serializeData(vestPayDatumToData(datum)));
    expect(guards(parts).map((g) => g.credential.value)).toContain(BENEFICIARY);
    expect(flatten(parts).find((p) => p.kind === "validity")?.from).toBe(1500);
  });

  it("continuation ada is floored to the min-UTxO floor near endTime", () => {
    const parts = withdrawParts({
      utxo: scheduleUtxo,
      datum,
      validFrom: 1999,
      script: mockScript,
    });
    const [cont] = outputs(parts);
    // remainder ada = 10M - 9_990_000 = 10_000 < floor 1_500_000
    expect(cont.output.amount.coin).toBe("1500000");
  });

  it("full claim at/after endTime has no continuation", () => {
    const parts = withdrawParts({
      utxo: scheduleUtxo,
      datum,
      validFrom: 2000,
      script: mockScript,
    });
    expect(outputs(parts)).toHaveLength(0);
    expect(spends(parts)).toHaveLength(1);
  });

  it("throws when the schedule is paused", () => {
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

describe("pauseParts", () => {
  it("continuation preserves the full input value and flips only paused", () => {
    const parts = pauseParts({
      utxo: scheduleUtxo,
      datum,
      paused: true,
      script: mockScript,
    });
    const [spendPart] = spends(parts);
    expect(redeemerCbor(spendPart)).toBe(serializeData(setPausedRedeemer(true)));
    const [cont] = outputs(parts);
    expect(cont.output.address).toBe(scriptAddress);
    expect(cont.output.amount.coin).toBe("10000000");
    expect(cont.output.amount.multiasset[POLICY][TOKEN_NAME]).toBe("100");
    const parsed = parseVestPayDatumCbor(datumCbor(cont));
    expect(parsed).toEqual({ ...datum, paused: true });
    expect(guards(parts).map((g) => g.credential.value)).toContain(GUARDIAN);
  });

  it("resume flips paused back to false", () => {
    const parts = pauseParts({
      utxo: scheduleUtxo,
      datum: { ...datum, paused: true },
      paused: false,
      script: mockScript,
    });
    const [cont] = outputs(parts);
    expect(parseVestPayDatumCbor(datumCbor(cont))).toEqual(datum);
    expect(redeemerCbor(spends(parts)[0]!)).toBe(
      serializeData(setPausedRedeemer(false)),
    );
  });
});

describe("cancelParts", () => {
  it("throws before recoveryTime and at recoveryTime (strictly after required)", () => {
    expect(() =>
      cancelParts({ utxo: scheduleUtxo, datum, validFrom: 2500, script: mockScript }),
    ).toThrow(/after recoveryTime/);
    expect(() =>
      cancelParts({ utxo: scheduleUtxo, datum, validFrom: 3000, script: mockScript }),
    ).toThrow(/after recoveryTime/);
  });

  it("after recoveryTime: Cancel spend, locker signer, no continuation", () => {
    const parts = cancelParts({
      utxo: scheduleUtxo,
      datum,
      validFrom: 3001,
      script: mockScript,
    });
    expect(redeemerCbor(spends(parts)[0]!)).toBe(serializeData(cancelRedeemer()));
    expect(outputs(parts)).toHaveLength(0);
    expect(guards(parts).map((g) => g.credential.value)).toContain(LOCKER);
  });
});
