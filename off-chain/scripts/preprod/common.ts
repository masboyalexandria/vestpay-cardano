// Shared helpers for the VestPay Cardano preprod deployment scripts.
//
// Preprod only. The ops wallet mnemonic is read from OPS_WALLET_FILE
// (default ~/workspace/cardano-devx/ops-wallet.txt) and the beneficiary
// mnemonic from BENEFICIARY_WALLET_FILE (default
// ~/workspace/cardano-devx/ops-wallet-beneficiary.txt, generated on first
// run). Mnemonics are never printed, logged, or written to state.json;
// state.json holds only public chain data (addresses, policy ids, tx
// hashes) so re-runs resume instead of duplicating deployments.

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  deserializeAddress,
  MeshWallet,
  TxBuilder,
  type PartEntry,
  type UTxO,
} from "@meshsdk/core";

// Mesh's provider error parser references the browser-only XMLHttpRequest
// global; without this stub a transient Koios error in Node is masked by
// "XMLHttpRequest is not defined". The stub only needs to exist for the
// `instanceof` check.
(globalThis as Record<string, unknown>).XMLHttpRequest ??= class {};

import { makeProviderWithInfo, type VestPayProvider } from "../../src/provider.js";
import {
  parseVestPayDatumCbor,
  type VestPayDatum,
} from "../../src/vestpay/datum.js";

export const ADA = 1_000_000n;
export const KOIOS_BASE = "https://preprod.koios.rest/api/v1";
export const EXPECTED_SCRIPT_HASH =
  "708b240be7b8e1df94b5f3b010395a3397924cc0d1e908d521b49fd0";
export const EXPECTED_SCRIPT_ADDRESS =
  "addr_test1wpcgkfqtu7uwrhu5khemqypetgee0yjvcrg7jzx4yx6fl5qdfsx2l";
export const EXPECTED_OPS_ADDRESS =
  "addr_test1qpkf6g388nre32fz6j25s04rkkeknn4wl6m2mvl9x986lff75wtmv3tsenzaz4lquecs45uz0dycypag29kdxw59x63qvuy7gu";

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
export const STATE_PATH = join(SCRIPT_DIR, "state.json");
export const REPO_ROOT = join(SCRIPT_DIR, "..", "..", "..");

export function log(message: string): void {
  console.log(`[${new Date().toISOString()}] ${message}`);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function explorerUrls(txHash: string): { cardanoscan: string; cexplorer: string } {
  return {
    cardanoscan: `https://preprod.cardanoscan.io/transaction/${txHash}`,
    cexplorer: `https://preprod.cexplorer.io/tx/${txHash}`,
  };
}

export function lovelaceOf(utxo: UTxO): bigint {
  const entry = utxo.output.amount.find((a) => a.unit === "lovelace");
  return entry ? BigInt(entry.quantity) : 0n;
}

export function isPureAda(utxo: UTxO): boolean {
  return (
    utxo.output.amount.every((a) => a.unit === "lovelace") &&
    !utxo.output.scriptHash &&
    !utxo.output.scriptRef
  );
}

export function outRef(utxo: UTxO): string {
  return `${utxo.input.txHash}#${utxo.input.outputIndex}`;
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export interface TxRecord {
  label: string;
  txHash: string;
  blockHeight: number;
  cardanoscan: string;
  cexplorer: string;
  confirmedAt: string;
  note?: string;
}

export interface SerializedDatum {
  beneficiaryHash: string;
  lockerHash: string;
  guardianHash: string;
  totalLovelace: string;
  startTime: number;
  endTime: number;
  recoveryTime: number;
}

export interface DeployState {
  network: "preprod";
  vestpay?: { scriptHash: string; scriptAddress: string };
  ops?: { address: string; keyHash: string };
  beneficiary?: { address: string; keyHash: string };
  splitTx?: TxRecord;
  beneficiaryFundingTx?: TxRecord;
  referenceScript?: {
    tx: TxRecord;
    outputIndex: number;
    lovelace: string;
    scriptHash: string;
  };
  treasury?: {
    settings?: {
      seed: { txHash: string; outputIndex: number };
      policyId: string;
      tokenName: string;
      tx: TxRecord;
      utxo: { txHash: string; outputIndex: number; address: string };
    };
    wallet?: {
      seed: { txHash: string; outputIndex: number };
      policyId: string;
      tokenName: string;
      address: string;
      spenderScriptHash: string;
      tx: TxRecord;
      mintedUtxo: { txHash: string; outputIndex: number; lovelace: string };
    };
    depositTx?: TxRecord;
    walletAfterDeposit?: { lovelace: string };
    fundScheduleTx?: TxRecord;
    walletAfterFund?: { txHash: string; outputIndex: number; lovelace: string };
  };
  schedule?: {
    datum: SerializedDatum;
    lockTxHash: string;
    lockUtxo: string;
    withdraw1?: {
      tx: TxRecord;
      validFrom: number;
      vestedLovelace: string;
      continuationUtxo: string;
      continuationLovelace: string;
      beneficiaryDeltaLovelace: string;
      scriptInput: string;
    };
    pause?: { tx: TxRecord; utxo: string; lovelace: string };
    pausedClaim?: { builderError: string; manualBuildError: string; checkedAt: string };
    resume?: { tx: TxRecord; utxo: string };
    withdraw2?: {
      tx: TxRecord;
      validFrom: number;
      vestedLovelace: string;
      continuationUtxo: string;
      continuationLovelace: string;
      beneficiaryDeltaLovelace: string;
      scriptInput: string;
    };
  };
  directSchedule?: {
    datum: SerializedDatum;
    lockTx: TxRecord;
    lockUtxo: string;
    withdraw?: {
      tx: TxRecord;
      validFrom: number;
      continuationUtxo: string;
      continuationLovelace: string;
      beneficiaryDeltaLovelace: string;
    };
  };
  finalBalances?: Record<string, string>;
  txs: TxRecord[];
}

export function loadState(): DeployState {
  if (!existsSync(STATE_PATH)) return { network: "preprod", txs: [] };
  const parsed = JSON.parse(readFileSync(STATE_PATH, "utf8")) as DeployState;
  if (parsed.network !== "preprod") throw new Error("state.json is not for preprod");
  parsed.txs ??= [];
  return parsed;
}

export function saveState(state: DeployState): void {
  const tmp = `${STATE_PATH}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n");
  renameSync(tmp, STATE_PATH);
}

export function recordTx(state: DeployState, record: TxRecord): void {
  state.txs = state.txs.filter((t) => t.label !== record.label);
  state.txs.push(record);
  saveState(state);
}

// ---------------------------------------------------------------------------
// Datum (de)serialization for state.json (bigints as strings)
// ---------------------------------------------------------------------------

export function serializeDatum(datum: VestPayDatum): SerializedDatum {
  const ada = datum.vesting.vesting.find((a) => a.policyId === "");
  if (!ada) throw new Error("Schedule datum has no ada entry");
  return {
    beneficiaryHash: datum.vesting.beneficiary.hash,
    lockerHash: datum.vesting.locker.hash,
    guardianHash: datum.guardian.hash,
    totalLovelace: ada.total.toString(),
    startTime: datum.vesting.startTime,
    endTime: datum.vesting.endTime,
    recoveryTime: datum.vesting.recoveryTime,
  };
}

export function deserializeDatum(s: SerializedDatum, paused: boolean): VestPayDatum {
  return {
    vesting: {
      beneficiary: { kind: "key", hash: s.beneficiaryHash },
      locker: { kind: "key", hash: s.lockerHash },
      vesting: [{ policyId: "", assetName: "", total: BigInt(s.totalLovelace) }],
      startTime: s.startTime,
      endTime: s.endTime,
      recoveryTime: s.recoveryTime,
    },
    guardian: { kind: "key", hash: s.guardianHash },
    paused,
  };
}

export function datumMatches(datum: VestPayDatum, s: SerializedDatum): boolean {
  const ada = datum.vesting.vesting.find((a) => a.policyId === "");
  return (
    datum.vesting.beneficiary.hash === s.beneficiaryHash &&
    datum.vesting.locker.hash === s.lockerHash &&
    datum.guardian.hash === s.guardianHash &&
    ada?.total.toString() === s.totalLovelace &&
    datum.vesting.startTime === s.startTime &&
    datum.vesting.endTime === s.endTime &&
    datum.vesting.recoveryTime === s.recoveryTime
  );
}

// ---------------------------------------------------------------------------
// Koios REST (verification read-back; keyless preprod tier)
// ---------------------------------------------------------------------------

async function koiosPost<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${KOIOS_BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`Koios ${path} HTTP ${res.status}: ${await res.text()}`);
  return (await res.json()) as T;
}

export interface KoiosTxInfo {
  tx_hash: string;
  block_height: number;
  block_time: number;
  epoch_no: number;
  tx_timestamp: number;
}

export async function koiosTxInfo(txHash: string): Promise<KoiosTxInfo | undefined> {
  const rows = await koiosPost<KoiosTxInfo[]>("/tx_info", { _tx_hashes: [txHash] });
  return rows[0];
}

export interface KoiosTxOutput {
  tx_index: number;
  address: string;
  value: string;
  inline_datum?: { bytes: string } | null;
  reference_script?: { hash: string; size: number; type: string } | null;
  asset_list?: { policy_id: string; asset_name: string; quantity: string }[] | null;
}

export async function koiosTxOutputs(txHash: string): Promise<KoiosTxOutput[]> {
  const rows = await koiosPost<{ tx_hash: string; outputs: KoiosTxOutput[] }[]>(
    "/tx_utxos",
    { _tx_hashes: [txHash] },
  );
  return rows[0]?.outputs ?? [];
}

export interface KoiosAddressUtxo {
  tx_hash: string;
  tx_index: number;
  address: string;
  value: string;
  reference_script?: { hash: string; size: number; type: string } | null;
  inline_datum?: { bytes: string } | null;
  asset_list?: { policy_id: string; asset_name: string; quantity: string }[] | null;
}

/**
 * Extended address UTxOs. The plain tx_utxos shape omits reference_script
 * and inline datum details, so reference-script verification reads this
 * endpoint (which carries reference_script {hash, size, type, bytes}).
 */
export async function koiosAddressUtxos(address: string): Promise<KoiosAddressUtxo[]> {
  return koiosPost<KoiosAddressUtxo[]>("/address_utxos", {
    _addresses: [address],
    _extended: true,
  });
}

export async function koiosTip(): Promise<{ block_height: number; abs_slot: number }> {
  const res = await fetch(`${KOIOS_BASE}/tip`);
  if (!res.ok) throw new Error(`Koios /tip HTTP ${res.status}`);
  const rows = (await res.json()) as { block_height: number; abs_slot: number }[];
  return rows[0]!;
}

/** Poll Koios until the tx is in a block; returns its block height. */
export async function waitForConfirmation(
  txHash: string,
  timeoutMs = 600_000,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const info = await koiosTxInfo(txHash);
      if (info && info.block_height > 0) return info.block_height;
    } catch (err) {
      lastErr = err;
    }
    await sleep(5_000);
  }
  throw new Error(
    `Timed out waiting for tx ${txHash} to confirm${lastErr ? ` (last error: ${String(lastErr)})` : ""}`,
  );
}

export async function waitFor<T>(
  label: string,
  fn: () => Promise<T | undefined>,
  timeoutMs = 240_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value !== undefined) return value;
    } catch (err) {
      lastErr = err;
    }
    await sleep(4_000);
  }
  throw new Error(
    `Timed out waiting for ${label}${lastErr ? ` (last error: ${String(lastErr)})` : ""}`,
  );
}

// ---------------------------------------------------------------------------
// Wallets (mnemonics read from files; never printed)
// ---------------------------------------------------------------------------

function expandHome(path: string): string {
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

export function opsWalletFile(): string {
  return expandHome(process.env.OPS_WALLET_FILE ?? "~/workspace/cardano-devx/ops-wallet.txt");
}

export function beneficiaryWalletFile(): string {
  return expandHome(
    process.env.BENEFICIARY_WALLET_FILE ??
      "~/workspace/cardano-devx/ops-wallet-beneficiary.txt",
  );
}

export interface WalletHandle {
  wallet: MeshWallet;
  address: string;
  keyHash: string;
}

export async function walletFromWords(
  provider: VestPayProvider,
  words: string[],
): Promise<WalletHandle> {
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  const keyHash = deserializeAddress(address).pubKeyHash;
  if (!keyHash) throw new Error("Wallet address has no payment key hash");
  return { wallet, address, keyHash };
}

/**
 * Read a mnemonic from a wallet file. The file may contain the bare words
 * or labelled lines; when an expected address is given, the word window
 * that derives that address wins (and no window is ever printed).
 */
export async function loadWalletFile(
  provider: VestPayProvider,
  file: string,
  expectedAddress?: string,
): Promise<WalletHandle> {
  const content = readFileSync(file, "utf8");
  const tokens = (content.match(/[a-zA-Z]+/g) ?? []).map((t) => t.toLowerCase());
  for (const len of [24, 12, 15, 18, 21]) {
    for (let i = 0; i + len <= tokens.length; i++) {
      const words = tokens.slice(i, i + len);
      try {
        const handle = await walletFromWords(provider, words);
        if (!expectedAddress || handle.address === expectedAddress) return handle;
      } catch {
        // Not a valid mnemonic window; keep searching.
      }
    }
  }
  throw new Error(
    `No mnemonic in ${file} derives ${expectedAddress ?? "a wallet"}; refusing to continue`,
  );
}

/** Load the beneficiary wallet, generating and storing its mnemonic once. */
export async function loadOrCreateBeneficiaryWallet(
  provider: VestPayProvider,
): Promise<WalletHandle> {
  const file = beneficiaryWalletFile();
  if (existsSync(file)) return loadWalletFile(provider, file);
  const words = MeshWallet.brew(false, 256) as string[];
  writeFileSync(file, words.join(" ") + "\n", { mode: 0o600 });
  log(`Generated beneficiary test wallet; mnemonic stored at ${file} (mode 600)`);
  return walletFromWords(provider, words);
}

// ---------------------------------------------------------------------------
// Chain context + submission
// ---------------------------------------------------------------------------

export interface ChainContext {
  provider: VestPayProvider;
  txBuilder: TxBuilder;
}

export function makeChainContext(): ChainContext {
  // Explicit env: always Koios preprod, regardless of any local .env seam.
  const info = makeProviderWithInfo({
    CARDANO_NETWORK: "preprod",
    KOIOS_API_KEY: process.env.KOIOS_API_KEY,
  });
  if (info.kind !== "koios" || info.network !== "preprod") {
    throw new Error(`Expected Koios preprod provider, got ${info.kind}/${info.network}`);
  }
  const txBuilder = new TxBuilder({ network: "preprod", provider: info.provider });
  return { provider: info.provider, txBuilder };
}

/**
 * Build, sign, submit, and wait for on-chain confirmation via Koios.
 * `canSelect` keeps reference-script UTxOs out of payment/collateral
 * selection so the deployed reference script is never spent by accident.
 */
export async function submitAndConfirm(
  ctx: ChainContext,
  state: DeployState,
  label: string,
  parts: PartEntry[],
  payer: MeshWallet,
  note?: string,
): Promise<TxRecord> {
  log(`Submitting ${label} ...`);
  // Build retries: protocol-parameter / UTxO fetches against the public
  // Koios tier can fail transiently; nothing is submitted until a build
  // succeeds, so rebuilding is safe.
  let built: Awaited<ReturnType<TxBuilder["build"]>> | undefined;
  let lastBuildError: unknown;
  for (let attempt = 1; attempt <= 4 && !built; attempt++) {
    try {
      built = await ctx.txBuilder.build(parts, {
        payer,
        canSelect: (u) => !u.script,
      });
    } catch (err) {
      lastBuildError = err;
      const text = String(err instanceof Error ? err.message : err);
      const transient =
        /protocol parameters|MISSING_PARAMETER|fetch|network|timeout|429|502|503|504|ECONN|socket/i.test(
          text,
        );
      if (!transient || attempt === 4) throw err;
      log(`  build attempt ${attempt} failed transiently (${text.slice(0, 200)}); retrying ...`);
      await sleep(attempt * 3_000);
    }
  }
  if (!built) throw lastBuildError;
  await built.sign();
  try {
    await built.submit();
  } catch (err) {
    // A submit error can mean the tx still reached the network; check
    // before giving up so a landed tx is not duplicated by a re-run.
    log(`  submit reported an error (${String(err).slice(0, 200)}); checking chain for ${built.txHash} ...`);
    const landed = await waitFor(
      `tx ${built.txHash} after submit error`,
      async () => {
        const info = await koiosTxInfo(built.txHash);
        return info?.block_height ? info : undefined;
      },
      90_000,
    ).catch(() => undefined);
    if (!landed) throw err;
    log(`  tx ${built.txHash} is on-chain despite the submit error; continuing`);
  }
  const txHash = built.txHash;
  log(`  ${label} submitted: ${txHash}; waiting for confirmation ...`);
  const blockHeight = await waitForConfirmation(txHash);
  const urls = explorerUrls(txHash);
  const record: TxRecord = {
    label,
    txHash,
    blockHeight,
    ...urls,
    confirmedAt: new Date().toISOString(),
    note,
  };
  recordTx(state, record);
  log(`  ${label} confirmed at block ${blockHeight}: ${urls.cardanoscan}`);
  return record;
}

export async function balanceOf(provider: VestPayProvider, address: string): Promise<bigint> {
  const utxos = await provider.fetchAddressUTxOs(address);
  return utxos.reduce((sum, u) => sum + lovelaceOf(u), 0n);
}

export async function fetchSchedules(
  provider: VestPayProvider,
  scriptAddress: string,
): Promise<{ utxo: UTxO; datum: VestPayDatum }[]> {
  const utxos = await provider.fetchAddressUTxOs(scriptAddress);
  const schedules: { utxo: UTxO; datum: VestPayDatum }[] = [];
  for (const utxo of utxos) {
    if (!utxo.output.plutusData) continue;
    try {
      schedules.push({ utxo, datum: parseVestPayDatumCbor(utxo.output.plutusData) });
    } catch {
      // Foreign datum at the script address: not a VestPay schedule.
    }
  }
  return schedules;
}

export async function findSchedule(
  provider: VestPayProvider,
  scriptAddress: string,
  key: SerializedDatum,
): Promise<{ utxo: UTxO; datum: VestPayDatum } | undefined> {
  const schedules = await fetchSchedules(provider, scriptAddress);
  return schedules.find((s) => datumMatches(s.datum, key));
}

export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Assertion failed: ${message}`);
}
