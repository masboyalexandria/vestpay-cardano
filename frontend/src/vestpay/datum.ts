// VestPay datum/redeemer encoding, schedule math and bundle validation.
//
// Mirrors off-chain/src/vestpay/datum.ts (the frontend is a standalone
// component: it composes through ../blueprint/plutus.json and .env, never
// through cross-component imports). The on-chain contract is FIXED
// (see spec/vestpay.md):
//   VestPayDatum = Constr 0 [ vesting: VestingDatum, guardian: Credential, paused: Bool ]
//   VestingDatum = Constr 0 [ beneficiary, locker, [VestedAsset], start, end, recovery ]
//   VestedAsset  = Constr 0 [ policy, name, total ]   (ada: policy "" name "")
//   Credential   = Constr 0 [vkh] | Constr 1 [scripthash]
//   Bool         = False Constr 0 [] | True Constr 1 []
//   Redeemer     = Claim Constr 0 [] | Cancel Constr 1 [] | SetPaused Constr 2 [Bool]
//
// Everything in this module is pure (no blueprint, no network). The vesting
// encoders and math are reused from @contracts-library/meshjs where exported.

import {
  deserializeDatum,
  mConStr0,
  mConStr1,
  mConStr2,
  type Data,
} from "@meshsdk/core";
import {
  assertValidBundle as libraryAssertValidBundle,
  cancelRedeemer as libraryCancelRedeemer,
  claimRedeemer as libraryClaimRedeemer,
  credentialToData as libraryCredentialToData,
  requiredRemainder as libraryRequiredRemainder,
  vestedAssetToData as libraryVestedAssetToData,
  vestedQuantity as libraryVestedQuantity,
  vestingDatumToData as libraryVestingDatumToData,
  type Credential,
  type VestedAsset,
  type VestingDatum,
} from "@contracts-library/meshjs";

export type { Credential, VestedAsset, VestingDatum };

/** The datum locked at the VestPay script address (inline, CIP-32). */
export interface VestPayDatum {
  /** ContractsLibrary linear-vesting terms (beneficiary/locker/bundle/times). */
  vesting: VestingDatum;
  /** May pause/resume claims via SetPaused. Cannot move funds. */
  guardian: Credential;
  /** While true, Claim is rejected on-chain; Cancel is unaffected. */
  paused: boolean;
}

/** Default min-UTxO ada floor for lock/continuation outputs (lovelace). */
export const DEFAULT_MIN_UTXO_LOVELACE = 1_500_000n;

// ---------------------------------------------------------------------------
// Encoders
// ---------------------------------------------------------------------------

/** Plutus Bool: False = Constr 0 [], True = Constr 1 []. */
export function boolToData(value: boolean): Data {
  return value ? mConStr1([]) : mConStr0([]);
}

/** Credential = Constr 0 [vkh] (key) | Constr 1 [scripthash] (script). */
export function credentialToData(credential: Credential): Data {
  return libraryCredentialToData(credential);
}

/** VestedAsset = Constr 0 [policyId, assetName, total]. */
export function vestedAssetToData(asset: VestedAsset): Data {
  return libraryVestedAssetToData(asset);
}

/** VestingDatum = Constr 0 [beneficiary, locker, vesting, start, end, recovery]. */
export function vestingDatumToData(datum: VestingDatum): Data {
  return libraryVestingDatumToData(datum);
}

/** VestPayDatum = Constr 0 [vesting, guardian, paused]. */
export function vestPayDatumToData(datum: VestPayDatum): Data {
  return mConStr0([
    vestingDatumToData(datum.vesting),
    credentialToData(datum.guardian),
    boolToData(datum.paused),
  ]);
}

/** Claim redeemer (Constr 0 []): beneficiary withdraws the vested portion. */
export function claimRedeemer(): Data {
  return libraryClaimRedeemer();
}

/** Cancel redeemer (Constr 1 []): locker recovers after recoveryTime. */
export function cancelRedeemer(): Data {
  return libraryCancelRedeemer();
}

/** SetPaused redeemer (Constr 2 [Bool]): guardian toggles the pause flag. */
export function setPausedRedeemer(paused: boolean): Data {
  return mConStr2([boolToData(paused)]);
}

// ---------------------------------------------------------------------------
// Schedule math (mirrors contracts_library/vesting/linear)
// ---------------------------------------------------------------------------

/**
 * Quantity vested by `now` (POSIX ms): 0 at/before start, total at/after
 * end, floored linear in between. Caller guarantees start < end.
 */
export function vestedQuantity(
  total: bigint,
  start: number,
  end: number,
  now: number,
): bigint {
  return libraryVestedQuantity(total, start, end, now);
}

function asVestingDatum(datum: VestPayDatum | VestingDatum): VestingDatum {
  return "vesting" in datum && "guardian" in datum
    ? (datum as VestPayDatum).vesting
    : (datum as VestingDatum);
}

/**
 * Per-asset quantity that must REMAIN locked in a Claim continuation at
 * `now`: `total - vested(now)` (the anti-double-withdraw rule). Zero
 * entries are dropped; [] means fully vested.
 */
export function requiredRemainder(
  datum: VestPayDatum | VestingDatum,
  now: number,
): VestedAsset[] {
  return libraryRequiredRemainder(asVestingDatum(datum), now);
}

/** Per-asset quantity vested (claimable in total) at `now`. */
export function vestedAmounts(
  datum: VestPayDatum | VestingDatum,
  now: number,
): VestedAsset[] {
  const vesting = asVestingDatum(datum);
  return vesting.vesting.map((a) => ({
    ...a,
    total: vestedQuantity(a.total, vesting.startTime, vesting.endTime, now),
  }));
}

/** The ada entry's scheduled total (0 when the bundle carries no ada). */
export function adaTotal(datum: VestPayDatum): bigint {
  const ada = datum.vesting.vesting.find((a) => a.policyId === "");
  return ada ? ada.total : 0n;
}

/** Ada vested (cumulatively claimable) at `now`. */
export function adaVestedAt(datum: VestPayDatum, now: number): bigint {
  return vestedQuantity(
    adaTotal(datum),
    datum.vesting.startTime,
    datum.vesting.endTime,
    now,
  );
}

/**
 * Ada already withdrawn from a schedule UTxO: scheduled total minus what
 * the UTxO still holds. The Claim continuation rule makes this exact for
 * ada-only schedules (each claim leaves at least total - vested(now)).
 */
export function adaWithdrawn(datum: VestPayDatum, utxoLovelace: bigint): bigint {
  const withdrawn = adaTotal(datum) - utxoLovelace;
  return withdrawn > 0n ? withdrawn : 0n;
}

/**
 * Ada the beneficiary can withdraw right now from this UTxO:
 * vested(now) - already withdrawn, never more than the UTxO holds, and 0
 * while the schedule is paused.
 */
export function adaClaimableNow(
  datum: VestPayDatum,
  utxoLovelace: bigint,
  now: number,
): bigint {
  if (datum.paused) return 0n;
  const claimable = adaVestedAt(datum, now) - adaWithdrawn(datum, utxoLovelace);
  if (claimable <= 0n) return 0n;
  return claimable < utxoLovelace ? claimable : utxoLovelace;
}

// ---------------------------------------------------------------------------
// Validation (mirrors the library lockParts checks + the VestPay wrapper)
// ---------------------------------------------------------------------------

const HASH_HEX = /^[0-9a-fA-F]{56}$/;

function assertCredential(credential: Credential, label: string): void {
  if (!HASH_HEX.test(credential.hash)) {
    throw new Error(
      `Invalid ${label} credential: hash must be 56 hex chars (28 bytes), got "${credential.hash}"`,
    );
  }
}

/**
 * Throws unless the bundle is well-formed: entries strictly ascending by
 * (policyId, assetName), no duplicates, every total >= 0.
 */
export function assertValidBundle(vesting: VestedAsset[]): void {
  libraryAssertValidBundle(vesting);
}

/** Throws unless startTime < endTime < recoveryTime (POSIX ms). */
export function assertValidSchedule(vesting: VestingDatum): void {
  const { startTime, endTime, recoveryTime } = vesting;
  if (!(startTime < endTime && endTime < recoveryTime)) {
    throw new Error(
      "Invalid schedule: require startTime < endTime < recoveryTime",
    );
  }
}

/**
 * Full lock-time validation for a VestPay datum. A malformed lock is not
 * rejected on-chain (locking runs no validator) and can strand funds, so
 * builders must enforce this before sending value to the script.
 */
export function assertValidVestPayDatum(datum: VestPayDatum): void {
  assertValidSchedule(datum.vesting);
  assertValidBundle(datum.vesting.vesting);
  assertCredential(datum.vesting.beneficiary, "beneficiary");
  assertCredential(datum.vesting.locker, "locker");
  assertCredential(datum.guardian, "guardian");
}

// ---------------------------------------------------------------------------
// Asset helpers
// ---------------------------------------------------------------------------

/** Mesh asset unit for a bundle entry: "lovelace" for ada, else policy+name. */
export function assetUnit(asset: Pick<VestedAsset, "policyId" | "assetName">): string {
  return asset.policyId === "" ? "lovelace" : asset.policyId + asset.assetName;
}

/**
 * Convert bundle entries to Mesh output assets, flooring ada to
 * `minLovelace` (adding an ada entry when the bundle has none) and dropping
 * zero-quantity entries. Used for lock outputs and Claim continuations.
 */
export function bundleToAssets(
  bundle: VestedAsset[],
  minLovelace: bigint = DEFAULT_MIN_UTXO_LOVELACE,
): { unit: string; quantity: string }[] {
  const assets: { unit: string; quantity: string }[] = [];
  let hasAda = false;
  for (const a of bundle) {
    const unit = assetUnit(a);
    if (unit === "lovelace") {
      hasAda = true;
      const quantity = a.total < minLovelace ? minLovelace : a.total;
      if (quantity > 0n) assets.push({ unit, quantity: quantity.toString() });
    } else if (a.total > 0n) {
      assets.push({ unit, quantity: a.total.toString() });
    }
  }
  if (!hasAda && minLovelace > 0n) {
    assets.unshift({ unit: "lovelace", quantity: minLovelace.toString() });
  }
  return assets;
}

// ---------------------------------------------------------------------------
// Decoding (read a VestPayDatum back from an on-chain inline datum)
// ---------------------------------------------------------------------------

type PlutusDataJson = {
  constructor?: bigint;
  fields?: PlutusDataJson[];
  bytes?: string;
  int?: bigint;
  list?: PlutusDataJson[];
};

function expectConstr(
  data: PlutusDataJson,
  alternative: bigint,
  fieldCount: number,
  label: string,
): PlutusDataJson[] {
  if (data.constructor !== alternative || !data.fields || data.fields.length !== fieldCount) {
    throw new Error(
      `Cannot parse ${label}: expected Constr ${alternative} with ${fieldCount} fields`,
    );
  }
  return data.fields;
}

function parseCredential(data: PlutusDataJson, label: string): Credential {
  if (data.constructor === 0n) {
    return { kind: "key", hash: expectConstr(data, 0n, 1, label)[0]!.bytes! };
  }
  if (data.constructor === 1n) {
    return { kind: "script", hash: expectConstr(data, 1n, 1, label)[0]!.bytes! };
  }
  throw new Error(`Cannot parse ${label}: credential must be Constr 0 or 1`);
}

function parseBool(data: PlutusDataJson, label: string): boolean {
  if (data.constructor === 0n && data.fields?.length === 0) return false;
  if (data.constructor === 1n && data.fields?.length === 0) return true;
  throw new Error(`Cannot parse ${label}: Bool must be Constr 0 [] or Constr 1 []`);
}

function parseVestingDatum(data: PlutusDataJson): VestingDatum {
  const fields = expectConstr(data, 0n, 6, "VestingDatum");
  const bundle = fields[2]!.list;
  if (!bundle) throw new Error("Cannot parse VestingDatum: vesting must be a list");
  return {
    beneficiary: parseCredential(fields[0]!, "beneficiary"),
    locker: parseCredential(fields[1]!, "locker"),
    vesting: bundle.map((entry) => {
      const f = expectConstr(entry, 0n, 3, "VestedAsset");
      return { policyId: f[0]!.bytes!, assetName: f[1]!.bytes!, total: f[2]!.int! };
    }),
    startTime: Number(fields[3]!.int!),
    endTime: Number(fields[4]!.int!),
    recoveryTime: Number(fields[5]!.int!),
  };
}

/** Parse a VestPayDatum from Mesh's deserialized Plutus-data JSON shape. */
export function vestPayDatumFromData(data: unknown): VestPayDatum {
  const fields = expectConstr(data as PlutusDataJson, 0n, 3, "VestPayDatum");
  return {
    vesting: parseVestingDatum(fields[0]!),
    guardian: parseCredential(fields[1]!, "guardian"),
    paused: parseBool(fields[2]!, "paused"),
  };
}

/** Parse a VestPayDatum from inline-datum CBOR hex (e.g. UTxO `plutusData`). */
export function parseVestPayDatumCbor(cborHex: string): VestPayDatum {
  return vestPayDatumFromData(deserializeDatum(cborHex));
}
