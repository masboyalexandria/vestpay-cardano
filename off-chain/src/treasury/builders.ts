// VestPay treasury: a ContractsLibrary Smart Wallet that may only fund
// well-formed VestPay schedules.
//
// Composition:
//   1. launchSettings — Settings instance holding WalletConfig {members,
//      threshold} (the M-of-N floor every wallet Spend reads live).
//   2. mintWallet — Smart Wallet with admin = guardian and a spender
//      `recipient_datum_check` pinning payouts to the VestPay script
//      credential to a Constr-0/3-field VestPayDatum shape (field 0 further
//      pinned to a Constr-0/6-field VestingDatum with integer times, field 2
//      to a Bool). The treasury can therefore only fund schedules.
//   3. fundScheduleFromWallet — ONE transaction: wallet Spend (M-of-N +
//      spender scripts approve, settings reference input, NFT continuation)
//      whose payout output is the VestPay lock output with inline datum.
//      `payThenLock` is the two-transaction fallback (stock walletSpendParts
//      payout to the payer, then a plain lock).
//   4. freezeTreasury / unfreezeTreasury — admin UpdatePermissions adding /
//      removing a `lovelace_spending_limit` spender with bound 1 (net
//      outflow < 1 lovelace), halting new schedule funding. Existing
//      schedules keep vesting; pausing claims is the guardian's SetPaused.

import {
  guard,
  mConStr0,
  mConStr1,
  output,
  referenceInput,
  resolveScriptHash,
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
  invokeWithdrawalScript,
  launchParts,
  lovelaceSpendingLimitScript,
  recipientDatumCheckScript,
  SETTINGS_TOKEN_NAME,
  settingsScript,
  smartWalletScript,
  smartWalletScriptAddress,
  walletConfigToData,
  walletDatumToData,
  walletDepositParts,
  walletMintParts,
  walletSpendParts,
  walletSpendRedeemer,
  walletUpdatePermissionsParts,
  type Credential,
  type DataCheck,
  type DelegatedScript,
  type ScriptAuthorizer,
  type WalletConfig,
  type WalletDatum,
} from "@contracts-library/meshjs";

import {
  assertValidVestPayDatum,
  bundleToAssets,
  DEFAULT_MIN_UTXO_LOVELACE,
  vestPayDatumToData,
  type VestPayDatum,
} from "../vestpay/datum.js";
import { vestpayCredential, vestpayScript } from "../vestpay/script.js";
import { lockParts } from "../vestpay/builders.js";

export type { DataCheck, DelegatedScript, WalletConfig, WalletDatum };

/** Default wallet NFT asset name (hex "vestpay"). */
export const DEFAULT_WALLET_TOKEN_NAME = "76657374706179";

/** Stateless delegated scripts carry Data `0` in the wallet datum. */
const STATELESS_DATA = 0;

export interface TreasuryConfig {
  /** Employer signer key hashes (M-of-N members). */
  members: string[];
  /** Signatures required for a wallet Spend. */
  threshold: number;
  /** Wallet admin (mints, UpdatePermissions, Close) — the guardian. */
  admin: Credential;
  /** Settings propose authorization (default: admin). */
  proposeAuth?: Credential;
  /** Settings apply authorization (default: admin). */
  applyAuth?: Credential;
  /** Settings apply delay in ms (default 0). */
  applyDelay?: number;
  settingsTokenName?: string;
  walletTokenName?: string;
}

// ---------------------------------------------------------------------------
// Datum check: what the treasury may pay the VestPay script
// ---------------------------------------------------------------------------

const MAX_TIME = 9_007_199_254_740_991n; // Number.MAX_SAFE_INTEGER

/**
 * DataCheck pinning a payout datum to the VestPayDatum shape:
 * Constr 0 with 3 fields, where field 0 is a Constr-0/6-field
 * VestingDatum (integer start/end/recovery), field 1 (guardian credential)
 * is unconstrained (a credential is Constr 0 or 1 with a variable hash,
 * which a single DataCheck cannot pin exactly), and field 2 is a Bool.
 */
export function vestpayDatumCheck(): DataCheck {
  const time: DataCheck = { kind: "intBetween", min: 0n, max: MAX_TIME };
  return {
    kind: "constr",
    index: 0,
    fields: [
      {
        kind: "constr",
        index: 0,
        fields: [
          { kind: "anything" }, // beneficiary credential
          { kind: "anything" }, // locker credential
          { kind: "anything" }, // vesting bundle list
          time, // start_time
          time, // end_time
          time, // recovery_time
        ],
      },
      { kind: "anything" }, // guardian credential
      { kind: "oneOf", values: [mConStr0([]), mConStr1([])] }, // paused Bool
    ],
  };
}

// ---------------------------------------------------------------------------
// Settings launch
// ---------------------------------------------------------------------------

export interface LaunchSettingsResult {
  script: PlutusScript;
  /** Settings NFT policy id = parameterized settings script hash. */
  settingsPolicy: string;
  settingsTokenName: string;
  parts: PartEntry[];
}

/** Launch the Settings instance holding the treasury's WalletConfig. */
export function launchSettings(p: {
  seedUtxo: UTxO;
  config: TreasuryConfig;
  authorizer?: ScriptAuthorizer;
  networkId?: 0 | 1;
}): LaunchSettingsResult {
  const settingsTokenName = p.config.settingsTokenName ?? SETTINGS_TOKEN_NAME;
  const applyAuth = p.config.applyAuth ?? p.config.admin;
  const script = settingsScript({
    seedUtxo: p.seedUtxo.input,
    proposeAuth: p.config.proposeAuth ?? p.config.admin,
    applyAuth,
    applyDelay: p.config.applyDelay ?? 0,
    settingsTokenName,
  });
  const walletConfig: WalletConfig = {
    members: p.config.members,
    threshold: p.config.threshold,
  };
  return {
    script,
    settingsPolicy: resolveScriptHash(script.code, script.version),
    settingsTokenName,
    parts: launchParts({
      script,
      seedUtxo: p.seedUtxo,
      datum: { current: walletConfigToData(walletConfig), next: null, nextApply: null },
      applyAuth,
      authorizer: p.authorizer,
      networkId: p.networkId ?? 0,
    }),
  };
}

// ---------------------------------------------------------------------------
// Wallet mint
// ---------------------------------------------------------------------------

export interface MintWalletResult {
  script: PlutusScript;
  /** Wallet script hash = wallet NFT policy id = wallet payment credential. */
  walletHash: string;
  walletTokenName: string;
  address: string;
  /** The recipient_datum_check spender pinning payouts to VestPay. */
  spenderScript: PlutusScript;
  datum: WalletDatum;
  parts: PartEntry[];
}

/**
 * Mint the treasury Smart Wallet. Its only spender is
 * `recipient_datum_check` on the VestPay credential, so every Spend payout
 * to the VestPay script must carry a well-shaped VestPayDatum. Depositors
 * are empty (open deposits).
 */
export function mintWallet(p: {
  seedUtxo: UTxO;
  settingsPolicy: string;
  config: TreasuryConfig;
  /** VestPay script credential to pin (default: bundled blueprint's). */
  vestpayCredential?: Credential;
  /** VestPay script override used to derive the credential. */
  vestpayScript?: PlutusScript;
  authorizer?: ScriptAuthorizer;
  networkId?: 0 | 1;
}): MintWalletResult {
  const walletTokenName = p.config.walletTokenName ?? DEFAULT_WALLET_TOKEN_NAME;
  const script = smartWalletScript({
    seedUtxo: p.seedUtxo.input,
    settingsPolicy: p.settingsPolicy,
    settingsTokenName: p.config.settingsTokenName ?? SETTINGS_TOKEN_NAME,
    walletTokenName,
    admin: p.config.admin,
  });
  const walletHash = resolveScriptHash(script.code, script.version);
  const spenderScript = recipientDatumCheckScript({
    wallet: { kind: "script", hash: walletHash },
    walletTokenName,
    rules: [
      {
        credential: p.vestpayCredential ?? vestpayCredential(p.vestpayScript),
        check: vestpayDatumCheck(),
      },
    ],
  });
  const datum: WalletDatum = {
    spenders: [
      { scriptHash: resolveScriptHash(spenderScript.code, spenderScript.version), data: STATELESS_DATA },
    ],
    depositors: [],
  };
  return {
    script,
    walletHash,
    walletTokenName,
    address: smartWalletScriptAddress(script, p.networkId ?? 0),
    spenderScript,
    datum,
    parts: walletMintParts({
      script,
      walletTokenName,
      seedUtxo: p.seedUtxo,
      datum,
      admin: p.config.admin,
      authorizer: p.authorizer,
      registerScripts: [spenderScript],
      networkId: p.networkId ?? 0,
    }),
  };
}

// ---------------------------------------------------------------------------
// Deposit
// ---------------------------------------------------------------------------

/** Deposit assets into the treasury (continuation keeps spenders identical). */
export function depositToWallet(p: {
  script: PlutusScript;
  walletUtxo: UTxO;
  datum: WalletDatum;
  deposit: Asset[];
  depositorScripts?: PlutusScript[];
}): PartEntry[] {
  return walletDepositParts(p);
}

// ---------------------------------------------------------------------------
// Funding a schedule from the treasury
// ---------------------------------------------------------------------------

/**
 * Wallet continuation value after paying `payout`: input minus payout per
 * unit. Throws when the wallet cannot cover the payout. The wallet NFT is
 * never part of a payout, so it always remains in the continuation.
 */
export function computeWalletChange(walletUtxo: UTxO, payout: Asset[]): Asset[] {
  const remaining = new Map<string, bigint>();
  for (const a of walletUtxo.output.amount) {
    remaining.set(a.unit, (remaining.get(a.unit) ?? 0n) + BigInt(a.quantity));
  }
  for (const a of payout) {
    const have = remaining.get(a.unit) ?? 0n;
    const need = BigInt(a.quantity);
    if (have < need) {
      throw new Error(
        `Treasury cannot fund schedule: needs ${need} of ${a.unit}, wallet holds ${have}`,
      );
    }
    remaining.set(a.unit, have - need);
  }
  return [...remaining.entries()]
    .filter(([, q]) => q > 0n)
    .map(([unit, q]) => ({ unit, quantity: q.toString() }));
}

export interface FundScheduleParams {
  /** Parameterized smart-wallet script (from mintWallet). */
  script: PlutusScript;
  walletUtxo: UTxO;
  /** Settings UTxO read as reference input for the M-of-N config. */
  settingsUtxo: UTxO;
  /** Wallet continuation datum (spenders keys fixed, data may advance). */
  walletDatum: WalletDatum;
  /** The schedule to fund. */
  vestpayDatum: VestPayDatum;
  /** Member key hashes satisfying the M-of-N floor. */
  signers: string[];
  /** Delegated spender scripts (every entry in walletDatum.spenders). */
  spenderScripts?: PlutusScript[];
  /** Exact lock assets (default: datum bundle, ada floored). */
  lockAssets?: Asset[];
  /** Wallet continuation value (default: wallet value minus lock assets). */
  changeAmount?: Asset[];
  allowUnprotectedValue?: boolean;
  minUtxoLovelace?: bigint;
  networkId?: number;
  /** VestPay script override (default: bundled blueprint). */
  vestpayScript?: PlutusScript;
  vestpayScriptAddress?: string;
  validFrom?: number;
  validUntil?: number;
}

/**
 * ONE transaction: wallet Spend whose payout output is the VestPay lock
 * output (inline VestPayDatum), plus the wallet NFT continuation and the
 * settings reference input. Mirrors the library's walletSpendParts, which
 * cannot attach a datum to its payout — this is the same-tx composition.
 */
export function fundScheduleFromWallet(p: FundScheduleParams): PartEntry[] {
  assertValidVestPayDatum(p.vestpayDatum);
  const minLovelace = p.minUtxoLovelace ?? DEFAULT_MIN_UTXO_LOVELACE;
  const lockAssets =
    p.lockAssets ?? bundleToAssets(p.vestpayDatum.vesting.vesting, minLovelace);
  assertLockValue(p.vestpayDatum.vesting, lockAssets, {
    minLovelace,
    allowUnprotectedValue: p.allowUnprotectedValue,
  });
  const vestpayAddress =
    p.vestpayScriptAddress ??
    serializePlutusScript(p.vestpayScript ?? vestpayScript(), undefined, p.networkId ?? 0)
      .address;
  const changeAmount = p.changeAmount ?? computeWalletChange(p.walletUtxo, lockAssets);
  const bounded = p.validFrom !== undefined || p.validUntil !== undefined;
  const parts: PartEntry[] = [
    ...p.signers.map((keyHash) => guard.pubKey({ keyHash })),
    ...(p.spenderScripts ?? []).map(invokeWithdrawalScript),
  ];
  if (bounded) parts.push(validity({ from: p.validFrom, until: p.validUntil }));
  parts.push(
    spend.plutus({
      utxo: p.walletUtxo,
      script: p.script,
      redeemer: { data: walletSpendRedeemer() },
    }),
    referenceInput({ utxo: p.settingsUtxo }),
    output({
      address: vestpayAddress,
      value: lockAssets,
      datum: { type: "inline", data: vestPayDatumToData(p.vestpayDatum) },
    }),
    output({
      label: "wallet",
      address: p.walletUtxo.output.address,
      value: changeAmount,
      datum: { type: "inline", data: walletDatumToData(p.walletDatum) },
    }),
  );
  return parts;
}

/**
 * Two-transaction fallback: (1) stock wallet Spend paying the schedule
 * amount to `payerAddress`, (2) a plain VestPay lock from the payer.
 * Prefer fundScheduleFromWallet; this exists for flows that cannot
 * assemble the one-tx composition (e.g. payer must top up the lock).
 */
export function payThenLock(p: FundScheduleParams & { payerAddress: string }): {
  payParts: PartEntry[];
  lockParts: PartEntry[];
} {
  assertValidVestPayDatum(p.vestpayDatum);
  const minLovelace = p.minUtxoLovelace ?? DEFAULT_MIN_UTXO_LOVELACE;
  const lockAssets =
    p.lockAssets ?? bundleToAssets(p.vestpayDatum.vesting.vesting, minLovelace);
  const changeAmount = p.changeAmount ?? computeWalletChange(p.walletUtxo, lockAssets);
  return {
    payParts: walletSpendParts({
      script: p.script,
      walletUtxo: p.walletUtxo,
      settingsUtxo: p.settingsUtxo,
      datum: p.walletDatum,
      payoutAddress: p.payerAddress,
      payoutAmount: lockAssets,
      changeAmount,
      signers: p.signers,
      spenderScripts: p.spenderScripts,
      validFrom: p.validFrom,
      validUntil: p.validUntil,
    }),
    lockParts: lockParts({
      datum: p.vestpayDatum,
      lockAssets,
      allowUnprotectedValue: p.allowUnprotectedValue,
      networkId: p.networkId,
      minUtxoLovelace: p.minUtxoLovelace,
      script: p.vestpayScript,
      scriptAddress: p.vestpayScriptAddress,
    }),
  };
}

// ---------------------------------------------------------------------------
// Freeze / unfreeze
// ---------------------------------------------------------------------------

/** The bound-1 lovelace_spending_limit spender that freezes the treasury. */
export function treasuryFreezeScript(p: {
  walletHash: string;
  walletTokenName?: string;
}): PlutusScript {
  return lovelaceSpendingLimitScript({
    wallet: { kind: "script", hash: p.walletHash },
    walletTokenName: p.walletTokenName ?? DEFAULT_WALLET_TOKEN_NAME,
    // Library type is number; bound 1 => net outflow < 1 lovelace.
    bound: 1,
  });
}

export interface FreezeResult {
  parts: PartEntry[];
  newDatum: WalletDatum;
  limitScript: PlutusScript;
}

/**
 * Freeze: admin adds the bound-1 spending-limit spender. New schedule
 * funding halts; existing schedules keep vesting. Note the library
 * constraint: a kept script's Data cannot be reset by UpdatePermissions —
 * re-initializing a script needs remove-then-re-add in separate txs
 * (unfreeze removes it, so a later freeze re-adds cleanly).
 */
export function freezeTreasury(p: {
  script: PlutusScript;
  walletUtxo: UTxO;
  datum: WalletDatum;
  admin: Credential;
  authorizer?: ScriptAuthorizer;
  walletTokenName?: string;
}): FreezeResult {
  const walletHash = resolveScriptHash(p.script.code, p.script.version);
  const limitScript = treasuryFreezeScript({ walletHash, walletTokenName: p.walletTokenName });
  const limitHash = resolveScriptHash(limitScript.code, limitScript.version);
  if (p.datum.spenders.some((s) => s.scriptHash === limitHash)) {
    throw new Error("Treasury is already frozen (spending-limit spender present)");
  }
  const newDatum: WalletDatum = {
    spenders: [...p.datum.spenders, { scriptHash: limitHash, data: STATELESS_DATA }],
    depositors: p.datum.depositors,
  };
  return {
    limitScript,
    newDatum,
    parts: walletUpdatePermissionsParts({
      script: p.script,
      walletUtxo: p.walletUtxo,
      newDatum,
      admin: p.admin,
      authorizer: p.authorizer,
      registerScripts: [limitScript],
    }),
  };
}

/** Unfreeze: admin removes the bound-1 spending-limit spender. */
export function unfreezeTreasury(p: {
  script: PlutusScript;
  walletUtxo: UTxO;
  datum: WalletDatum;
  admin: Credential;
  authorizer?: ScriptAuthorizer;
  walletTokenName?: string;
}): FreezeResult {
  const walletHash = resolveScriptHash(p.script.code, p.script.version);
  const limitScript = treasuryFreezeScript({ walletHash, walletTokenName: p.walletTokenName });
  const limitHash = resolveScriptHash(limitScript.code, limitScript.version);
  if (!p.datum.spenders.some((s) => s.scriptHash === limitHash)) {
    throw new Error("Treasury is not frozen (spending-limit spender absent)");
  }
  const newDatum: WalletDatum = {
    spenders: p.datum.spenders.filter((s) => s.scriptHash !== limitHash),
    depositors: p.datum.depositors,
  };
  return {
    limitScript,
    newDatum,
    parts: walletUpdatePermissionsParts({
      script: p.script,
      walletUtxo: p.walletUtxo,
      newDatum,
      admin: p.admin,
      authorizer: p.authorizer,
      deregisterScripts: [limitScript],
    }),
  };
}
