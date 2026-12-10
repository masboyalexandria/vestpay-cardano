import type { UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  collateralParts,
  ensureCollateralUtxo,
  isPureAda,
  planCollateral,
  utxoLovelace,
  utxoRef,
} from "./collateral";

// Pure tests: synthetic UTxOs only, no network.

const ADDRESS =
  "addr_test1qp93qjxccy0wkyggy7j3sfteg2p79lud9ymsdgwu9zf5g5t0zaldspe024jh9c82ng7jlc8v7ly55kgxy8vf4q5lpewsfsgyjc";
const POLICY = "ee".repeat(28);
const TOKEN_UNIT = POLICY + "746f6b";

let counter = 0;
function adaUtxo(lovelace: bigint, extra?: Partial<UTxO["output"]>): UTxO {
  counter += 1;
  return {
    input: { txHash: counter.toString(16).padStart(64, "0"), outputIndex: 0 },
    output: {
      address: ADDRESS,
      amount: [{ unit: "lovelace", quantity: lovelace.toString() }],
      ...extra,
    },
  };
}

function tokenUtxo(lovelace: bigint): UTxO {
  return adaUtxo(lovelace, {
    amount: [
      { unit: "lovelace", quantity: lovelace.toString() },
      { unit: TOKEN_UNIT, quantity: "100" },
    ],
  });
}

const ADA = 1_000_000n;

describe("utxo helpers", () => {
  it("reads lovelace and refs", () => {
    const u = adaUtxo(7n * ADA);
    expect(utxoLovelace(u)).toBe(7_000_000n);
    expect(utxoRef(u)).toBe(`${u.input.txHash}#0`);
  });

  it("pure-ADA means lovelace only and no reference script", () => {
    expect(isPureAda(adaUtxo(5n * ADA))).toBe(true);
    expect(isPureAda(tokenUtxo(5n * ADA))).toBe(false);
    expect(isPureAda(adaUtxo(5n * ADA, { scriptRef: "abcd" }))).toBe(false);
  });
});

describe("planCollateral", () => {
  it("single big UTxO (fresh faucet wallet) needs a split", () => {
    const plan = planCollateral([adaUtxo(94_825_963n)]);
    expect(plan.kind).toBe("split");
    if (plan.kind === "split") expect(plan.splitLovelace).toBe(5_000_000n);
  });

  it("picks the smallest sufficient pure UTxO, leaving the rest for fees", () => {
    const big = adaUtxo(94_825_963n);
    const small = adaUtxo(10n * ADA);
    const plan = planCollateral([big, small]);
    expect(plan.kind).toBe("ready");
    if (plan.kind === "ready") expect(plan.collateral).toBe(small);
  });

  it("two 5 ADA UTxOs: one is collateral, the other funds the fee", () => {
    const plan = planCollateral([adaUtxo(5n * ADA), adaUtxo(5n * ADA)]);
    expect(plan.kind).toBe("ready");
  });

  it("never picks a token-bearing UTxO as collateral", () => {
    const pure = adaUtxo(6n * ADA);
    const plan = planCollateral([tokenUtxo(100n * ADA), pure]);
    expect(plan.kind).toBe("ready");
    if (plan.kind === "ready") expect(plan.collateral).toBe(pure);
  });

  it("never picks a reference-script UTxO as collateral", () => {
    const pure = adaUtxo(6n * ADA);
    const plan = planCollateral([adaUtxo(50n * ADA, { scriptRef: "abcd" }), pure]);
    expect(plan.kind).toBe("ready");
    if (plan.kind === "ready") expect(plan.collateral).toBe(pure);
  });

  it("splits when the only big pure UTxO is token-bearing", () => {
    const plan = planCollateral([tokenUtxo(100n * ADA), adaUtxo(3n * ADA)]);
    expect(plan.kind).toBe("split");
  });

  it("splits when reserving the only candidate would starve the fee", () => {
    // 6 ADA candidate would leave 1 ADA < 1.5 ADA reserve; a split
    // produces [5, ~1.8] which works.
    const plan = planCollateral([adaUtxo(6n * ADA), adaUtxo(1n * ADA)]);
    expect(plan.kind).toBe("split");
  });

  it("reports insufficient for a wallet too small to collateralize", () => {
    const plan = planCollateral([adaUtxo(3n * ADA), adaUtxo(3n * ADA)]);
    expect(plan.kind).toBe("insufficient");
    if (plan.kind === "insufficient") {
      expect(plan.totalLovelace).toBe(6_000_000n);
      expect(plan.reason).toMatch(/collateral/);
    }
  });

  it("reports insufficient for an empty wallet", () => {
    expect(planCollateral([]).kind).toBe("insufficient");
  });
});

describe("collateralParts", () => {
  it("emits an explicit collateral part plus a collateral return", () => {
    const candidate = adaUtxo(5n * ADA);
    const parts = collateralParts(candidate, ADDRESS) as unknown as Record<
      string,
      any
    >[];
    const flat = (parts as unknown[]).flat(9).filter(Boolean) as Record<
      string,
      any
    >[];
    const kinds = flat.map((p) => p.kind);
    expect(kinds).toContain("collateral");
    expect(kinds).toContain("collateralReturn");
    const ret = flat.find((p) => p.kind === "collateralReturn")!;
    expect(ret.address).toBe(ADDRESS);
    const col = flat.find((p) => p.kind === "collateral")!;
    const colJson = JSON.stringify(col, (_k, v) =>
      typeof v === "bigint" ? v.toString() : v,
    );
    expect(colJson).toContain(candidate.input.txHash);
  });
});

describe("ensureCollateralUtxo", () => {
  const noSleep = async () => {};

  it("returns the candidate without splitting when one is ready", async () => {
    const small = adaUtxo(10n * ADA);
    let splits = 0;
    const got = await ensureCollateralUtxo({
      getUtxos: async () => [adaUtxo(94n * ADA), small],
      submitSplit: async () => {
        splits += 1;
        return "ff".repeat(32);
      },
      sleep: noSleep,
    });
    expect(got).toBe(small);
    expect(splits).toBe(0);
  });

  it("splits once, polls, then returns the new collateral UTxO", async () => {
    const single = adaUtxo(94_825_963n);
    const splitOut = adaUtxo(5n * ADA);
    const remainder = adaUtxo(89_600_000n);
    let calls = 0;
    let splitAmount: bigint | null = null;
    const statuses: string[] = [];
    const got = await ensureCollateralUtxo({
      getUtxos: async () => {
        calls += 1;
        // Split lands after two polls.
        return calls <= 3 ? [single] : [splitOut, remainder];
      },
      submitSplit: async (lovelace) => {
        splitAmount = lovelace;
        return "ee".repeat(32);
      },
      onStatus: (s) => statuses.push(s),
      sleep: noSleep,
      pollIntervalMs: 1,
    });
    expect(splitAmount).toBe(5_000_000n);
    expect(got).toBe(splitOut);
    expect(statuses.some((s) => /Preparing collateral/.test(s))).toBe(true);
    expect(statuses.some((s) => /Waiting/.test(s))).toBe(true);
  });

  it("throws the insufficient reason without splitting", async () => {
    let splits = 0;
    await expect(
      ensureCollateralUtxo({
        getUtxos: async () => [adaUtxo(2n * ADA)],
        submitSplit: async () => {
          splits += 1;
          return "ff".repeat(32);
        },
        sleep: noSleep,
      }),
    ).rejects.toThrow(/too low/);
    expect(splits).toBe(0);
  });

  it("times out when the split never appears", async () => {
    const single = adaUtxo(94n * ADA);
    await expect(
      ensureCollateralUtxo({
        getUtxos: async () => [single],
        submitSplit: async () => "ee".repeat(32),
        sleep: noSleep,
        pollIntervalMs: 1,
        timeoutMs: 5,
      }),
    ).rejects.toThrow(/Timed out/);
  });
});
