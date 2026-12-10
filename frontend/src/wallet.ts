// Wallet + chain client for the VestPay frontend.
//
// Two wallet modes share one client shape (mirroring off-chain/src/node.ts
// VestPayClient):
//   - CIP-30 browser wallet (BrowserWallet.enable) for real preprod wallets
//     such as Lace or Eternl, discovered via window.cardano.
//   - Demo mode: a MeshWallet generated in the browser (MeshWallet.brew),
//     mnemonic kept in localStorage, funded from the public preprod faucet.
//     Testnet-only; keys never leave the browser.
//
// Transactions are built with the Mesh v2 parts API exactly like the node
// client: TxBuilder.build(parts, { payer: wallet }) -> sign -> submit.

import {
  BrowserWallet,
  deserializeAddress,
  MeshWallet,
  output,
  TxBuildError,
  TxBuilder,
  type IWallet,
  type PartEntry,
  type UTxO,
} from "@meshsdk/core";
import { slotStart } from "@contracts-library/meshjs";

import { config } from "./config";
import {
  parseVestPayDatumCbor,
  type Credential,
  type VestPayDatum,
} from "./vestpay/datum";
import { vestpayScriptAddress, vestpayScriptHash } from "./vestpay/script";
import {
  cancelParts,
  cancelValidFrom,
  lockParts,
  pauseParts,
  withdrawParts,
} from "./vestpay/builders";
import {
  collateralParts,
  ensureCollateralUtxo,
  utxoRef,
} from "./vestpay/collateral";
import { deriveChainNowMs, deriveValidFrom } from "./vestpay/time";

export const FAUCET_URL = "https://docs.cardano.org/cardano-testnets/tools/faucet";

export type WalletMode = "cip30" | "demo";

export interface ConnectedWallet {
  mode: WalletMode;
  /** Display name: CIP-30 wallet name, or "Demo wallet". */
  name: string;
  wallet: IWallet;
  changeAddress: string;
  /** Payment key hash (56 hex) of the change address. */
  keyHash: string;
}

export interface Schedule {
  utxo: UTxO;
  datum: VestPayDatum;
  /** "<txHash>#<index>" */
  ref: string;
  lovelace: bigint;
}

export type TxStatus = "pending" | "confirmed" | "unknown";

export interface TxRecord {
  hash: string;
  label: string;
  status: TxStatus;
  submittedAt: number;
}

// ---------------------------------------------------------------------------
// Provider / builder singletons
// ---------------------------------------------------------------------------

let txBuilderSingleton: TxBuilder | null = null;

export function txBuilder(): TxBuilder {
  if (!txBuilderSingleton) {
    txBuilderSingleton = new TxBuilder({ network: "preprod", provider: config.provider });
  }
  return txBuilderSingleton;
}

/** Latest block time (unix seconds) from the provider, or null. */
async function fetchBlockTimeSec(): Promise<number | null> {
  try {
    const block = await config.provider.fetchLatestBlock();
    return typeof block?.time === "number" ? block.time : null;
  } catch {
    return null;
  }
}

/**
 * Chain "now" (POSIX ms) from the provider's latest block time.
 * Validity bounds derive from chain time, never the local clock: a
 * browser clock running ahead of the chain would otherwise put the
 * validity lower bound in a future slot and the ledger would refuse
 * the transaction. Falls back to local time minus a buffer when the
 * tip fetch fails (see vestpay/time.ts).
 */
export async function chainNowMs(): Promise<number> {
  return deriveChainNowMs(await fetchBlockTimeSec(), Date.now());
}

/** Slot-aligned validity lower bound for chain "now" (POSIX ms). */
export async function chainValidFrom(): Promise<number> {
  return deriveValidFrom(await fetchBlockTimeSec(), Date.now(), (t) =>
    slotStart(txBuilder(), t),
  );
}

/** Script identifiers for display (throws without a bundled blueprint). */
export function scriptIdentifiers(): { scriptHash: string; scriptAddress: string } {
  return {
    scriptHash: vestpayScriptHash(),
    scriptAddress: vestpayScriptAddress(config.networkId),
  };
}

/** True when the configured script address matches the bundled blueprint. */
export function scriptAddressMatchesBlueprint(): boolean {
  try {
    return scriptIdentifiers().scriptAddress === config.scriptAddress;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Wallet connection
// ---------------------------------------------------------------------------

export interface InstalledWallet {
  name: string;
  icon?: string;
  version?: string;
}

export function installedWallets(): InstalledWallet[] {
  try {
    return BrowserWallet.getInstalledWallets().map((w) => ({
      name: w.name,
      icon: w.icon,
      version: w.version,
    }));
  } catch {
    return [];
  }
}

async function describeWallet(
  mode: WalletMode,
  name: string,
  wallet: IWallet,
): Promise<ConnectedWallet> {
  const changeAddress = await wallet.getChangeAddress();
  const keyHash = deserializeAddress(changeAddress).pubKeyHash;
  if (!keyHash) throw new Error("Wallet change address has no payment key hash");
  return { mode, name, wallet, changeAddress, keyHash };
}

/** Connect a CIP-30 browser wallet by name (e.g. "lace", "eternl"). */
export async function connectCip30(walletName: string): Promise<ConnectedWallet> {
  const wallet = await BrowserWallet.enable(walletName);
  const networkId = await wallet.getNetworkId();
  if (networkId !== 0) {
    throw new Error(
      "This wallet is on mainnet. Switch it to the Cardano preprod testnet and reconnect.",
    );
  }
  return describeWallet("cip30", walletName, wallet);
}

const DEMO_MNEMONIC_KEY = "vestpay.demo.mnemonic";

/** Whether a demo wallet mnemonic is already stored in this browser. */
export function hasDemoWallet(): boolean {
  try {
    return Boolean(window.localStorage.getItem(DEMO_MNEMONIC_KEY));
  } catch {
    return false;
  }
}

/** Forget the stored demo wallet (its testnet funds stay on-chain). */
export function forgetDemoWallet(): void {
  try {
    window.localStorage.removeItem(DEMO_MNEMONIC_KEY);
  } catch {
    // storage unavailable: nothing to forget
  }
}

/**
 * Connect the in-browser demo wallet, generating and storing a fresh
 * mnemonic on first use. Testnet-only; the mnemonic never leaves the
 * browser and is stored in localStorage.
 */
export async function connectDemo(): Promise<ConnectedWallet> {
  let words: string[] | null = null;
  try {
    const stored = window.localStorage.getItem(DEMO_MNEMONIC_KEY);
    if (stored) words = stored.split(/\s+/).filter(Boolean);
  } catch {
    words = null;
  }
  if (!words || words.length < 12) {
    const brewed = MeshWallet.brew();
    words = Array.isArray(brewed) ? brewed : brewed.split(/\s+/).filter(Boolean);
    try {
      window.localStorage.setItem(DEMO_MNEMONIC_KEY, words.join(" "));
    } catch {
      // storage unavailable: the wallet still works for this session
    }
  }
  const wallet = new MeshWallet({
    networkId: config.networkId,
    fetcher: config.provider,
    submitter: config.provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  return describeWallet("demo", "Demo wallet", wallet);
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/** Wallet balance in lovelace (sum of the lovelace entries). */
export async function walletBalance(wallet: IWallet): Promise<bigint> {
  const balance = await wallet.getBalance();
  const ada = balance.find((a) => a.unit === "lovelace");
  return ada ? BigInt(ada.quantity) : 0n;
}

/** All schedule UTxOs at the VestPay script address, with parsed datums. */
export async function fetchSchedules(): Promise<Schedule[]> {
  const utxos = await config.provider.fetchAddressUTxOs(config.scriptAddress);
  const schedules: Schedule[] = [];
  for (const utxo of utxos) {
    if (!utxo.output.plutusData) continue;
    try {
      const datum = parseVestPayDatumCbor(utxo.output.plutusData);
      const lovelaceEntry = utxo.output.amount.find((a) => a.unit === "lovelace");
      schedules.push({
        utxo,
        datum,
        ref: `${utxo.input.txHash}#${utxo.input.outputIndex}`,
        lovelace: lovelaceEntry ? BigInt(lovelaceEntry.quantity) : 0n,
      });
    } catch {
      // Foreign datum at the script address: not a VestPay schedule.
    }
  }
  schedules.sort((a, b) => a.datum.vesting.startTime - b.datum.vesting.startTime);
  return schedules;
}

/** Whether a tx hash is visible on-chain yet. */
export async function fetchTxStatus(txHash: string): Promise<TxStatus> {
  try {
    const info = await config.provider.fetchTxInfo(txHash);
    return info ? "confirmed" : "pending";
  } catch {
    return "pending";
  }
}

/**
 * Poll until the tx is confirmed on-chain (or `timeoutMs` elapses).
 * Calls `onStatus` on every change; resolves with the final status.
 */
export async function pollTxStatus(
  txHash: string,
  onStatus: (status: TxStatus) => void,
  timeoutMs = 5 * 60_000,
  intervalMs = 5_000,
): Promise<TxStatus> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = await fetchTxStatus(txHash);
    onStatus(status);
    if (status === "confirmed") return status;
    if (Date.now() >= deadline) return "unknown";
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

// ---------------------------------------------------------------------------
// Writes (build -> sign -> submit, like the node client)
// ---------------------------------------------------------------------------

/** Progress reporter for multi-step submissions (e.g. collateral prep). */
export type StatusReporter = (status: string) => void;

async function submitParts(wallet: IWallet, parts: PartEntry[]): Promise<string> {
  const built = await txBuilder().build(parts, { payer: wallet });
  await built.sign();
  await built.submit();
  return built.txHash;
}

/**
 * Human-readable error text with the underlying cause unwrapped.
 * Mesh wraps submit failures in a generic TxPlanError ("the ledger
 * refused the transaction…"); the actionable reason (ledger error,
 * provider response) sits in the cause chain, so walk it and surface
 * every distinct message, truncated for display.
 */
export function describeTxError(err: unknown): string {
  const messages: string[] = [];
  let current: unknown = err;
  for (let depth = 0; depth < 6 && current != null; depth++) {
    if (current instanceof Error) {
      if (current.message) messages.push(current.message);
      const anyErr = current as {
        code?: unknown;
        details?: unknown;
        cause?: unknown;
        response?: { data?: unknown };
      };
      if (typeof anyErr.code === "string" && anyErr.code) {
        messages.push(`[${anyErr.code}]`);
      }
      const data = anyErr.response?.data;
      if (data != null) {
        messages.push(typeof data === "string" ? data : JSON.stringify(data));
      } else if (anyErr.details != null) {
        const detailsJson = JSON.stringify(anyErr.details);
        if (detailsJson && detailsJson.length <= 300) messages.push(detailsJson);
      }
      current = anyErr.cause;
    } else if (typeof current === "string") {
      messages.push(current);
      break;
    } else {
      messages.push(String(current));
      break;
    }
  }
  const unique = [...new Set(messages.map((m) => m.trim()).filter(Boolean))];
  const text = unique.join(" — ") || "Transaction failed";
  return text.length > 500 ? `${text.slice(0, 497)}…` : text;
}

/** Plain self-payment that splits off a dedicated collateral UTxO. */
async function submitSplitTx(
  connected: ConnectedWallet,
  lovelace: bigint,
): Promise<string> {
  return submitParts(connected.wallet, [
    output({
      address: connected.changeAddress,
      value: [{ unit: "lovelace", quantity: lovelace.toString() }],
    }),
  ]);
}

/**
 * Ensure the wallet has a UTxO that can serve as collateral for a
 * script spend, splitting one off first when it has none (the normal
 * shape of a fresh faucet-funded wallet is a single UTxO, which the
 * ledger will not accept as both funding input and collateral).
 */
async function ensureCollateral(
  connected: ConnectedWallet,
  onStatus?: StatusReporter,
): Promise<UTxO> {
  return ensureCollateralUtxo({
    getUtxos: () => connected.wallet.getUtxos(),
    submitSplit: (lovelace) => submitSplitTx(connected, lovelace),
    onStatus,
  });
}

/**
 * Submit a script-spending transaction (withdraw / pause / cancel)
 * with an explicitly chosen collateral UTxO. Collateral is ensured
 * first; `makeParts` runs afterwards so validity bounds use the time
 * the transaction is actually built. The collateral UTxO is excluded
 * from payment selection, and the builder is told not to top the
 * collateral up from other UTxOs — unless the chosen UTxO turns out
 * too small for the final fee, in which case the build retries with
 * top-up enabled.
 */
async function submitScriptParts(
  connected: ConnectedWallet,
  makeParts: () => Promise<PartEntry[]> | PartEntry[],
  onStatus?: StatusReporter,
): Promise<string> {
  const candidate = await ensureCollateral(connected, onStatus);
  const candidateRef = utxoRef(candidate);
  const parts = [
    ...(await makeParts()),
    ...collateralParts(candidate, connected.changeAddress),
  ];
  const build = (topUpCollateral: boolean) =>
    txBuilder().build(parts, {
      payer: connected.wallet,
      topUpCollateral,
      canSelect: (u) => `${u.txHash}#${u.outputIndex}` !== candidateRef,
    });
  let built;
  try {
    built = await build(false);
  } catch (err) {
    if (!TxBuildError.is(err, "INSUFFICIENT_COLLATERAL")) throw err;
    built = await build(true);
  }
  await built.sign();
  await built.submit();
  return built.txHash;
}

/** Create a vesting schedule (lock) paid by the connected wallet. */
export async function createSchedule(
  connected: ConnectedWallet,
  datum: VestPayDatum,
): Promise<string> {
  return submitParts(
    connected.wallet,
    lockParts({ datum, networkId: config.networkId, scriptAddress: config.scriptAddress }),
  );
}

/** Claim the currently vested amount for a schedule. */
export async function withdrawSchedule(
  connected: ConnectedWallet,
  schedule: Schedule,
  onStatus?: StatusReporter,
): Promise<string> {
  // Fail before any collateral prep (which may ask for a signature).
  if (schedule.datum.paused) {
    throw new Error("Cannot withdraw: schedule is paused (guardian must resume first)");
  }
  return submitScriptParts(
    connected,
    async () =>
      withdrawParts({
        utxo: schedule.utxo,
        datum: schedule.datum,
        validFrom: await chainValidFrom(),
      }),
    onStatus,
  );
}

/** Guardian: pause or resume claims on a schedule. */
export async function setSchedulePaused(
  connected: ConnectedWallet,
  schedule: Schedule,
  paused: boolean,
  onStatus?: StatusReporter,
): Promise<string> {
  return submitScriptParts(
    connected,
    () => pauseParts({ utxo: schedule.utxo, datum: schedule.datum, paused }),
    onStatus,
  );
}

/** Locker: recover the remainder after recoveryTime. */
export async function cancelSchedule(
  connected: ConnectedWallet,
  schedule: Schedule,
  onStatus?: StatusReporter,
): Promise<string> {
  // Fail before any collateral prep (which may ask for a signature).
  // Recovery is judged against chain time: the validator compares
  // the validity interval to recoveryTime in slot terms.
  const recoveryTime = schedule.datum.vesting.recoveryTime;
  const slotStartFn = (t: number) => slotStart(txBuilder(), t);
  if (cancelValidFrom(recoveryTime, await chainNowMs(), slotStartFn) === null) {
    throw new Error("Cannot cancel yet: the recovery time has not passed.");
  }
  return submitScriptParts(
    connected,
    async () => {
      const validFrom = cancelValidFrom(
        recoveryTime,
        await chainNowMs(),
        slotStartFn,
      );
      if (validFrom === null) {
        throw new Error("Cannot cancel yet: the recovery time has not passed.");
      }
      return cancelParts({ utxo: schedule.utxo, datum: schedule.datum, validFrom });
    },
    onStatus,
  );
}

// ---------------------------------------------------------------------------
// Address helpers
// ---------------------------------------------------------------------------

/** Credential (key or script) for a bech32 address; throws on bad input. */
export function credentialFromAddress(address: string): Credential {
  const trimmed = address.trim();
  if (!trimmed) throw new Error("Address is empty");
  let deserialized;
  try {
    deserialized = deserializeAddress(trimmed);
  } catch {
    throw new Error("That does not look like a valid Cardano address");
  }
  if (deserialized.pubKeyHash) return { kind: "key", hash: deserialized.pubKeyHash };
  if (deserialized.scriptHash) return { kind: "script", hash: deserialized.scriptHash };
  throw new Error("Address has no payment credential");
}

/** Whether a credential belongs to the connected wallet's payment key. */
export function isMine(credential: Credential, connected: ConnectedWallet | null): boolean {
  return Boolean(
    connected && credential.kind === "key" && credential.hash === connected.keyHash,
  );
}
