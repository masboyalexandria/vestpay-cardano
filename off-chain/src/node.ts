// Node-only helpers: environment loading, a mnemonic-backed wallet, and a
// build/sign/submit client for VestPay on preprod (or a local Yaci devnet
// when INDEXER_URL is set in the shared ../.env).
//
// Secrets come from the environment only (MNEMONIC, provider keys) — never
// hardcode them. See .env.example. Frontends import the package root and
// build their own CIP-30 wallet instead.

import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  customNetwork,
  deserializeAddress,
  MeshWallet,
  TxBuilder,
  YaciProvider,
  type NetworkInput,
  type PartEntry,
  type UTxO,
} from "@meshsdk/core";
import { slotStart } from "@contracts-library/meshjs";

import { makeProviderWithInfo, type ProviderInfo } from "./provider.js";
import {
  parseVestPayDatumCbor,
  type VestPayDatum,
} from "./vestpay/datum.js";
import { vestpayScriptAddress, vestpayScriptHash } from "./vestpay/script.js";
import {
  cancelParts,
  lockParts,
  pauseParts,
  withdrawParts,
} from "./vestpay/builders.js";

export interface VestPayEnv {
  network: ProviderInfo["network"];
  networkId: 0 | 1;
  providerKind: ProviderInfo["kind"];
  mnemonic: string[];
}

export type EnvResult =
  | { ok: true; env: VestPayEnv }
  | { ok: false; missing: string[] };

/**
 * Load configuration from the environment. Reads the shared ../.env (the
 * cardano-init connection seam: CARDANO_NETWORK, INDEXER_URL, …) and the
 * gitignored .env.local / .env for secrets, without overriding process.env.
 * Only MNEMONIC is required: the provider defaults to keyless Koios
 * preprod, so no provider key is needed to transact.
 */
export function loadEnv(
  envFiles = ["../.env", ".env.local", ".env"],
): EnvResult {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }
  const info = makeProviderWithInfo(process.env);
  const mnemonicRaw = (process.env.MNEMONIC ?? "").trim();
  if (!mnemonicRaw) return { ok: false, missing: ["MNEMONIC"] };
  return {
    ok: true,
    env: {
      network: info.network,
      networkId: info.networkId,
      providerKind: info.kind,
      mnemonic: mnemonicRaw.split(/\s+/),
    },
  };
}

/**
 * The network to build for. Public networks are known by name; a local
 * Yaci devnet is described as a customNetwork derived from its latest
 * block (it restarts with a new genesis).
 */
export async function resolveNetwork(info: ProviderInfo): Promise<NetworkInput> {
  if (info.kind !== "yaci") return info.network;
  const provider = info.provider as YaciProvider;
  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0) slotLengthMs = Number(genesis.slot_length) * 1000;
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // No genesis endpoint (Yaci Store): keep the devnet default of 1 s slots.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block to derive its slot timing");
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}

export interface VestPayClient {
  provider: ProviderInfo["provider"];
  providerKind: ProviderInfo["kind"];
  network: ProviderInfo["network"];
  networkId: 0 | 1;
  wallet: MeshWallet;
  txBuilder: TxBuilder;
  /** Wallet payment key hash (56 hex) — the default locker/beneficiary. */
  walletKeyHash: string;
  /** Build parts with the wallet as payer, sign, submit; returns tx hash. */
  submitParts(parts: PartEntry[]): Promise<string>;
  /** Slot-aligned validity lower bound for "now" (POSIX ms). */
  validFromNow(): number;
  /** All schedule UTxOs at the VestPay script address, with parsed datums. */
  fetchSchedules(): Promise<{ utxo: UTxO; datum: VestPayDatum }[]>;
  /** One schedule UTxO by "<txHash>#<index>" or bare txHash. */
  findSchedule(ref: string): Promise<{ utxo: UTxO; datum: VestPayDatum }>;
  createSchedule(datum: VestPayDatum): Promise<string>;
  withdraw(ref: string): Promise<string>;
  pause(ref: string): Promise<string>;
  resume(ref: string): Promise<string>;
  cancel(ref: string): Promise<string>;
}

/** Wire up provider + wallet + TxBuilder from the resolved environment. */
export async function createVestPayClient(env: VestPayEnv): Promise<VestPayClient> {
  const info = makeProviderWithInfo(process.env);
  // Wallet and builder share one provider object: MeshWallet caches UTxO
  // reads for 10 s and a submit through the provider clears that cache.
  const provider = info.provider;
  const wallet = new MeshWallet({
    networkId: env.networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: env.mnemonic },
  });
  await wallet.init();
  const txBuilder = new TxBuilder({
    network: await resolveNetwork(info),
    provider,
  });
  const changeAddress = await wallet.getChangeAddress();
  const walletKeyHash = deserializeAddress(changeAddress).pubKeyHash;
  if (!walletKeyHash) throw new Error("Wallet change address has no payment key hash");

  const scriptAddress = () => vestpayScriptAddress(env.networkId);

  const client: VestPayClient = {
    provider,
    providerKind: info.kind,
    network: env.network,
    networkId: env.networkId,
    wallet,
    txBuilder,
    walletKeyHash,
    async submitParts(parts) {
      const built = await txBuilder.build(parts, { payer: wallet });
      await built.sign();
      await built.submit();
      return built.txHash;
    },
    validFromNow() {
      return slotStart(txBuilder, Date.now());
    },
    async fetchSchedules() {
      const utxos = await provider.fetchAddressUTxOs(scriptAddress());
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
    },
    async findSchedule(ref) {
      const [txHash, indexRaw] = ref.split("#");
      const index = indexRaw === undefined ? undefined : Number(indexRaw);
      const schedules = await client.fetchSchedules();
      const found = schedules.find(
        (s) =>
          s.utxo.input.txHash === txHash &&
          (index === undefined || s.utxo.input.outputIndex === index),
      );
      if (!found) throw new Error(`No VestPay schedule UTxO found for ${ref}`);
      return found;
    },
    async createSchedule(datum) {
      return client.submitParts(lockParts({ datum, networkId: env.networkId }));
    },
    async withdraw(ref) {
      const { utxo, datum } = await client.findSchedule(ref);
      return client.submitParts(
        withdrawParts({ utxo, datum, validFrom: client.validFromNow() }),
      );
    },
    async pause(ref) {
      const { utxo, datum } = await client.findSchedule(ref);
      return client.submitParts(pauseParts({ utxo, datum, paused: true }));
    },
    async resume(ref) {
      const { utxo, datum } = await client.findSchedule(ref);
      return client.submitParts(pauseParts({ utxo, datum, paused: false }));
    },
    async cancel(ref) {
      const { utxo, datum } = await client.findSchedule(ref);
      return client.submitParts(
        cancelParts({ utxo, datum, validFrom: client.validFromNow() }),
      );
    },
  };
  return client;
}

/** Script identifiers for status output (throws without a blueprint). */
export function vestpayIdentifiers(networkId: 0 | 1 = 0): {
  scriptHash: string;
  scriptAddress: string;
} {
  return {
    scriptHash: vestpayScriptHash(),
    scriptAddress: vestpayScriptAddress(networkId),
  };
}

/**
 * On a local Yaci devnet, fund an address from the built-in faucet
 * (amount in ADA). No-op on public networks (use the preprod faucet).
 */
export async function topupOnDevnet(
  provider: ProviderInfo["provider"],
  address: string,
  ada: string,
): Promise<boolean> {
  if (provider instanceof YaciProvider) {
    await provider.addressTopup(address, ada);
    return true;
  }
  return false;
}
