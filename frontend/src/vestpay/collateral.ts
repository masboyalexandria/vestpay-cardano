// Collateral planning for script-spending transactions.
//
// A Plutus spend needs collateral inputs that are NOT also spent as
// regular inputs. A wallet holding a single UTxO — the normal shape
// right after a faucet top-up — has no second UTxO to put up, so the
// builder ends up reusing the funding UTxO as collateral and the
// ledger refuses the transaction. These helpers pick a dedicated
// collateral UTxO, or plan a small self-split that creates one.

import { collateral, collateralReturn, type PartEntry, type UTxO } from "@meshsdk/core";

/**
 * Smallest dedicated collateral UTxO we aim for. On-chain collateral is
 * fee × collateralPercentage (150% on preprod); VestPay fees stay well
 * under 1 ADA, so 5 ADA covers it many times over.
 */
export const MIN_COLLATERAL_LOVELACE = 5_000_000n;

/** Lovelace that must remain outside the collateral UTxO (fee + change). */
export const FUNDING_RESERVE_LOVELACE = 1_500_000n;

/** Size of the collateral UTxO a self-split creates. */
export const SPLIT_LOVELACE = MIN_COLLATERAL_LOVELACE;

/** Headroom for the split transaction's own fee. */
export const SPLIT_FEE_ALLOWANCE_LOVELACE = 500_000n;

export function utxoRef(utxo: UTxO): string {
  return `${utxo.input.txHash}#${utxo.input.outputIndex}`;
}

export function utxoLovelace(utxo: UTxO): bigint {
  const entry = utxo.output.amount.find((a) => a.unit === "lovelace");
  return entry ? BigInt(entry.quantity) : 0n;
}

/** ADA-only output with no reference script — safe to put up as collateral. */
export function isPureAda(utxo: UTxO): boolean {
  return (
    !utxo.output.scriptRef &&
    utxo.output.amount.every((a) => a.unit === "lovelace")
  );
}

export type CollateralPlan =
  | { kind: "ready"; collateral: UTxO }
  | { kind: "split"; splitLovelace: bigint }
  | { kind: "insufficient"; totalLovelace: bigint; reason: string };

/**
 * Decide how a script-spending transaction gets its collateral from
 * these wallet UTxOs:
 *  - ready: the smallest pure-ADA UTxO of at least MIN_COLLATERAL that
 *    still leaves FUNDING_RESERVE outside it for fee and change;
 *  - split: no such UTxO, but the balance can fund a self-split that
 *    creates one;
 *  - insufficient: the balance cannot support a script transaction.
 */
export function planCollateral(utxos: UTxO[]): CollateralPlan {
  const total = utxos.reduce((sum, u) => sum + utxoLovelace(u), 0n);
  const candidates = utxos
    .filter((u) => isPureAda(u) && utxoLovelace(u) >= MIN_COLLATERAL_LOVELACE)
    .sort((a, b) => {
      const la = utxoLovelace(a);
      const lb = utxoLovelace(b);
      return la < lb ? -1 : la > lb ? 1 : 0;
    });
  for (const candidate of candidates) {
    if (total - utxoLovelace(candidate) >= FUNDING_RESERVE_LOVELACE) {
      return { kind: "ready", collateral: candidate };
    }
  }
  if (
    total >=
    SPLIT_LOVELACE + FUNDING_RESERVE_LOVELACE + SPLIT_FEE_ALLOWANCE_LOVELACE
  ) {
    return { kind: "split", splitLovelace: SPLIT_LOVELACE };
  }
  const totalAda = (Number(total) / 1_000_000).toFixed(2);
  return {
    kind: "insufficient",
    totalLovelace: total,
    reason:
      `Wallet balance (${totalAda} tADA) is too low for a script transaction: ` +
      "it needs a separate collateral UTxO of at least 5 tADA plus fees " +
      "(about 7 tADA in total). Fund the wallet from the preprod faucet and try again.",
  };
}

/** Explicit collateral parts: the chosen UTxO plus a return for the rest. */
export function collateralParts(candidate: UTxO, changeAddress: string): PartEntry[] {
  return [
    collateral({ utxo: candidate }),
    collateralReturn({ address: changeAddress }),
  ];
}

export interface EnsureCollateralDeps {
  getUtxos: () => Promise<UTxO[]>;
  /** Submit a self-payment of `lovelace` to the wallet's own address. */
  submitSplit: (lovelace: bigint) => Promise<string>;
  onStatus?: (status: string) => void;
  pollIntervalMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Return a UTxO ready to put up as collateral, splitting one off first
 * when the wallet has none (single-UTxO wallets). The split is a plain
 * self-payment; afterwards the wallet's UTxOs are polled until the new
 * collateral UTxO is visible.
 */
export async function ensureCollateralUtxo(
  deps: EnsureCollateralDeps,
): Promise<UTxO> {
  const sleep =
    deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const pollIntervalMs = deps.pollIntervalMs ?? 3_000;
  const timeoutMs = deps.timeoutMs ?? 90_000;

  let plan = planCollateral(await deps.getUtxos());
  if (plan.kind === "ready") return plan.collateral;
  if (plan.kind === "insufficient") throw new Error(plan.reason);

  deps.onStatus?.(
    "Preparing collateral: splitting off a 5 tADA collateral UTxO (one extra signature)…",
  );
  await deps.submitSplit(plan.splitLovelace);
  deps.onStatus?.("Waiting for the collateral UTxO to confirm…");

  const deadline = Date.now() + timeoutMs;
  for (;;) {
    plan = planCollateral(await deps.getUtxos());
    if (plan.kind === "ready") return plan.collateral;
    if (Date.now() >= deadline) {
      throw new Error(
        "Timed out waiting for the collateral UTxO to appear. Wait a moment and try again.",
      );
    }
    await sleep(pollIntervalMs);
  }
}
