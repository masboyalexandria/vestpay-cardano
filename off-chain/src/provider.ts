// Chain provider selection for VestPay (preprod by default).
//
// Precedence (reacting to the .env seam keys, never to which tool set them):
//   1. INDEXER_URL set        -> YaciProvider (local devnet is up)
//   2. BLOCKFROST_PROJECT_ID  -> BlockfrostProvider (project id)
//      BLOCKFROST_URL         -> BlockfrostProvider (custom endpoint URL)
//   3. DEMETER_API_KEY        -> BlockfrostProvider (Demeter preprod host)
//   4. otherwise              -> KoiosProvider("preprod"), keyless
//      (KOIOS_API_KEY optional, raises rate limits)
//
// Koios preprod needs no key and is the default so the demo runs without
// any signup; hosted blockfrost.io is closing, so Demeter is the keyed
// Blockfrost-compatible alternative. Network id is 0 for preprod.

import {
  BlockfrostProvider,
  KoiosProvider,
  YaciProvider,
} from "@meshsdk/core";

export type VestPayProvider = BlockfrostProvider | KoiosProvider | YaciProvider;

export type ProviderKind = "yaci" | "blockfrost" | "koios";

export interface ProviderInfo {
  provider: VestPayProvider;
  kind: ProviderKind;
  network: "preprod" | "preview" | "mainnet";
  networkId: 0 | 1;
}

const NETWORK_IDS = { preprod: 0, preview: 0, mainnet: 1 } as const;

function resolveNetwork(env: Record<string, string | undefined>): keyof typeof NETWORK_IDS {
  const raw = (env.CARDANO_NETWORK ?? "preprod").trim().toLowerCase();
  return raw in NETWORK_IDS ? (raw as keyof typeof NETWORK_IDS) : "preprod";
}

const demeterUrl = (network: string, apiKey: string) =>
  `https://${apiKey}.cardano-${network}.blockfrost-m1.dmtr.host/api/v0`;

/** Build the provider described by `env`, with its kind/network metadata. */
export function makeProviderWithInfo(
  env: Record<string, string | undefined> = process.env,
): ProviderInfo {
  const network = resolveNetwork(env);
  const networkId = NETWORK_IDS[network];

  const indexerUrl = (env.INDEXER_URL ?? "").trim();
  if (indexerUrl) {
    const adminUrl = (env.YACI_ADMIN_URL ?? "").trim();
    return {
      provider: adminUrl ? new YaciProvider(indexerUrl, adminUrl) : new YaciProvider(indexerUrl),
      kind: "yaci",
      network,
      networkId,
    };
  }

  const blockfrostUrl = (env.BLOCKFROST_URL ?? "").trim();
  if (blockfrostUrl) {
    return { provider: new BlockfrostProvider(blockfrostUrl), kind: "blockfrost", network, networkId };
  }
  const blockfrostProjectId = (env.BLOCKFROST_PROJECT_ID ?? "").trim();
  if (blockfrostProjectId) {
    return {
      provider: new BlockfrostProvider(blockfrostProjectId),
      kind: "blockfrost",
      network,
      networkId,
    };
  }
  const demeterKey = (env.DEMETER_API_KEY ?? "").trim();
  if (demeterKey) {
    return {
      provider: new BlockfrostProvider(demeterUrl(network, demeterKey)),
      kind: "blockfrost",
      network,
      networkId,
    };
  }

  const koiosKey = (env.KOIOS_API_KEY ?? "").trim();
  const koiosNetwork = network === "mainnet" ? "api" : network;
  return {
    provider: koiosKey
      ? new KoiosProvider(koiosNetwork, koiosKey)
      : new KoiosProvider(koiosNetwork),
    kind: "koios",
    network,
    networkId,
  };
}

/** Build the chain provider described by `env` (default: Koios preprod). */
export function makeProvider(
  env: Record<string, string | undefined> = process.env,
): VestPayProvider {
  return makeProviderWithInfo(env).provider;
}
