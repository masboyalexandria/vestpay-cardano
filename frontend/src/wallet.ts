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

/** Slot-aligned validity lower bound for "now" (POSIX ms). */
export function validFromNow(): number {
  return slotStart(txBuilder(), Date.now());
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

async function submitParts(wallet: IWallet, parts: PartEntry[]): Promise<string> {
  const built = await txBuilder().build(parts, { payer: wallet });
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
): Promise<string> {
  return submitParts(
    connected.wallet,
    withdrawParts({
      utxo: schedule.utxo,
      datum: schedule.datum,
      validFrom: validFromNow(),
    }),
  );
}

/** Guardian: pause or resume claims on a schedule. */
export async function setSchedulePaused(
  connected: ConnectedWallet,
  schedule: Schedule,
  paused: boolean,
): Promise<string> {
  return submitParts(
    connected.wallet,
    pauseParts({ utxo: schedule.utxo, datum: schedule.datum, paused }),
  );
}

/** Locker: recover the remainder after recoveryTime. */
export async function cancelSchedule(
  connected: ConnectedWallet,
  schedule: Schedule,
): Promise<string> {
  const validFrom = cancelValidFrom(schedule.datum.vesting.recoveryTime, Date.now(), (t) =>
    slotStart(txBuilder(), t),
  );
  if (validFrom === null) {
    throw new Error("Cannot cancel yet: the recovery time has not passed.");
  }
  return submitParts(
    connected.wallet,
    cancelParts({ utxo: schedule.utxo, datum: schedule.datum, validFrom }),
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
