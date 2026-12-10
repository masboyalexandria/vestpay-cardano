// VestPay transaction builders (Mesh v2 "parts" API).
//
// Mirrors off-chain/src/vestpay/builders.ts. Each builder returns
// PartEntry[] for `TxBuilder.build(parts, { payer })`:
//   - lockParts     create a schedule (no script runs; builder-enforced checks)
//   - withdrawParts Claim: beneficiary draws the vested portion
//   - pauseParts    SetPaused: guardian toggles the pause flag
//   - cancelParts   Cancel: locker recovers after recoveryTime
//
// `script` may be injected (tests, reference-script flows); by default the
// bundled blueprint's validator is used and a missing blueprint throws the
// clear error from script.ts.

import {
  output,
  serializePlutusScript,
  spend,
  validity,
  type Asset,
  type PartEntry,
  type PlutusScript,
  type UTxO,
} from "@meshsdk/core";
import {
  assertLockValue,
  authorizationParts,
  type ScriptAuthorizer,
} from "@contracts-library/meshjs";

import {
  assertValidSchedule,
  assertValidVestPayDatum,
  bundleToAssets,
  cancelRedeemer,
  claimRedeemer,
  DEFAULT_MIN_UTXO_LOVELACE,
  requiredRemainder,
  setPausedRedeemer,
  vestPayDatumToData,
  type VestPayDatum,
} from "./datum";
import { vestpayScript } from "./script";

export type { ScriptAuthorizer };

/** Assets a Claim continuation must hold at `validFrom` (ada floored). */
export function continuationAssets(
  datum: VestPayDatum,
  validFrom: number,
  minUtxoLovelace: bigint = DEFAULT_MIN_UTXO_LOVELACE,
): Asset[] {
  return bundleToAssets(requiredRemainder(datum, validFrom), minUtxoLovelace);
}

export interface LockParams {
  datum: VestPayDatum;
  /**
   * Exact assets to lock. Defaults to the datum's bundle with ada floored
   * to `minUtxoLovelace`. Must fully cover every datum total.
   */
  lockAssets?: Asset[];
  /** Permit value beyond the scheduled totals (not schedule-protected). */
  allowUnprotectedValue?: boolean;
  /** Network id of the script address: 0 for test networks, 1 for mainnet. */
  networkId?: number;
  minUtxoLovelace?: bigint;
  /** Validator script override (default: bundled blueprint). */
  script?: PlutusScript;
  /** Lock address override (default: derived from the script + networkId). */
  scriptAddress?: string;
}

/**
 * Lock: send the bundle plus the inline VestPayDatum to the script address.
 * Enforces start < end < recovery, a well-formed bundle, and full coverage
 * of the totals — the validator does not run on lock, so a malformed lock
 * could strand funds.
 */
export function lockParts(p: LockParams): PartEntry[] {
  assertValidVestPayDatum(p.datum);
  const minLovelace = p.minUtxoLovelace ?? DEFAULT_MIN_UTXO_LOVELACE;
  const assets = p.lockAssets ?? bundleToAssets(p.datum.vesting.vesting, minLovelace);
  assertLockValue(p.datum.vesting, assets, {
    minLovelace,
    allowUnprotectedValue: p.allowUnprotectedValue,
  });
  const address =
    p.scriptAddress ??
    serializePlutusScript(p.script ?? vestpayScript(), undefined, p.networkId ?? 0)
      .address;
  return [
    output({
      address,
      value: assets,
      datum: { type: "inline", data: vestPayDatumToData(p.datum) },
    }),
  ];
}

export interface WithdrawParams {
  /** The schedule UTxO being claimed. */
  utxo: UTxO;
  /** Its VestPayDatum (as locked). */
  datum: VestPayDatum;
  /** POSIX ms the tx is valid from — the on-chain "now" for vesting math. */
  validFrom: number;
  /** Required only when the beneficiary is a script credential. */
  authorizer?: ScriptAuthorizer;
  minUtxoLovelace?: bigint;
  script?: PlutusScript;
}

/**
 * Withdraw (Claim): spend the schedule UTxO and, before endTime, return a
 * continuation at the same address with the byte-identical datum holding at
 * least total - vested(validFrom) of every asset (anti-double-withdraw).
 * The claimed portion flows to the payer's change. Throws while paused.
 */
export function withdrawParts(p: WithdrawParams): PartEntry[] {
  const { datum, validFrom } = p;
  if (datum.paused) {
    throw new Error("Cannot withdraw: schedule is paused (guardian must resume first)");
  }
  if (datum.vesting.startTime >= datum.vesting.endTime) {
    throw new Error("Invalid schedule: startTime must be < endTime");
  }
  const minLovelace = p.minUtxoLovelace ?? DEFAULT_MIN_UTXO_LOVELACE;
  const parts: PartEntry[] = [
    spend.plutus({
      utxo: p.utxo,
      script: p.script ?? vestpayScript(),
      redeemer: { data: claimRedeemer() },
    }),
  ];
  if (validFrom < datum.vesting.endTime) {
    parts.push(
      output({
        address: p.utxo.output.address,
        value: continuationAssets(datum, validFrom, minLovelace),
        datum: { type: "inline", data: vestPayDatumToData(datum) },
      }),
    );
  }
  parts.push(...authorizationParts(datum.vesting.beneficiary, p.authorizer));
  parts.push(validity({ from: validFrom }));
  return parts;
}

export interface PauseParams {
  utxo: UTxO;
  datum: VestPayDatum;
  /** Target pause flag: true pauses claims, false resumes them. */
  paused: boolean;
  /** Required only when the guardian is a script credential. */
  authorizer?: ScriptAuthorizer;
  script?: PlutusScript;
}

/**
 * SetPaused: spend the schedule UTxO and continue it at the same address
 * with the full input value and the datum with only `paused` flipped. The
 * guardian must authorize (key guardian = required signer). A pause tx can
 * never move or merge funds.
 */
export function pauseParts(p: PauseParams): PartEntry[] {
  const newDatum: VestPayDatum = { ...p.datum, paused: p.paused };
  return [
    spend.plutus({
      utxo: p.utxo,
      script: p.script ?? vestpayScript(),
      redeemer: { data: setPausedRedeemer(p.paused) },
    }),
    output({
      address: p.utxo.output.address,
      value: p.utxo.output.amount,
      datum: { type: "inline", data: vestPayDatumToData(newDatum) },
    }),
    ...authorizationParts(p.datum.guardian, p.authorizer),
  ];
}

/** Pause claims (guardian). Alias of pauseParts with paused=true. */
export function pauseScheduleParts(p: Omit<PauseParams, "paused">): PartEntry[] {
  return pauseParts({ ...p, paused: true });
}

/** Resume claims (guardian). Alias of pauseParts with paused=false. */
export function resumeScheduleParts(p: Omit<PauseParams, "paused">): PartEntry[] {
  return pauseParts({ ...p, paused: false });
}

export interface CancelParams {
  utxo: UTxO;
  datum: VestPayDatum;
  /** POSIX ms the tx is valid from; must be strictly after recoveryTime. */
  validFrom: number;
  /** Required only when the locker is a script credential. */
  authorizer?: ScriptAuthorizer;
  script?: PlutusScript;
}

/**
 * Cancel: after recoveryTime the locker recovers the whole remainder to
 * the payer's change. Validity must lie entirely after recoveryTime, so
 * `validFrom <= recoveryTime` throws here (the validator also rejects
 * equality). Pause does not block cancel.
 */
export function cancelParts(p: CancelParams): PartEntry[] {
  assertValidSchedule(p.datum.vesting);
  if (p.validFrom <= p.datum.vesting.recoveryTime) {
    throw new Error("Cannot cancel: validFrom must be after recoveryTime");
  }
  return [
    spend.plutus({
      utxo: p.utxo,
      script: p.script ?? vestpayScript(),
      redeemer: { data: cancelRedeemer() },
    }),
    ...authorizationParts(p.datum.vesting.locker, p.authorizer),
    validity({ from: p.validFrom }),
  ];
}

/**
 * The validity lower bound to use for a Cancel submitted at `now`.
 * `slotStart` floors to the current slot's start, which can still be
 * <= recoveryTime for up to a slot after recovery passes; in that window
 * the next slot start after recoveryTime is used (at most ~1 s ahead on
 * preprod, so inclusion is delayed by at most one slot). Returns null
 * while `now` has not passed recoveryTime yet.
 */
export function cancelValidFrom(
  recoveryTime: number,
  now: number,
  slotStart: (time: number) => number,
): number | null {
  if (now <= recoveryTime) return null;
  const aligned = slotStart(now);
  return aligned > recoveryTime ? aligned : slotStart(recoveryTime) + 1000;
}
