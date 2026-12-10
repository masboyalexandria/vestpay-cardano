// Frontend configuration from Vite env vars (see .env.example).
// Defaults work keyless: Koios preprod, the deployed VestPay validator,
// and the preprod CardanoScan explorer.

import { BlockfrostProvider, KoiosProvider } from "@meshsdk/core";

export type ProviderKind = "koios" | "blockfrost" | "demeter";

export interface AppConfig {
  providerKind: ProviderKind;
  provider: KoiosProvider | BlockfrostProvider;
  /** Human label for the active provider, shown in the footer. */
  providerLabel: string;
  scriptAddress: string;
  explorerBase: string;
  networkId: 0;
  networkLabel: string;
}

const DEFAULT_SCRIPT_ADDRESS =
  "addr_test1wpcgkfqtu7uwrhu5khemqypetgee0yjvcrg7jzx4yx6fl5qdfsx2l";
const DEFAULT_EXPLORER_BASE = "https://preprod.cardanoscan.io";

const demeterUrl = (apiKey: string) =>
  `https://${apiKey}.cardano-preprod.blockfrost-m1.dmtr.host/api/v0`;

function env(name: string): string {
  const value = (import.meta.env[name] as string | undefined) ?? "";
  return value.trim();
}

export function loadConfig(): AppConfig {
  const requested = env("VITE_PROVIDER").toLowerCase();
  const blockfrostKey = env("VITE_BLOCKFROST_PROJECT_ID");
  const demeterKey = env("VITE_DEMETER_API_KEY");
  const koiosKey = env("VITE_KOIOS_API_KEY");

  let providerKind: ProviderKind = "koios";
  let provider: KoiosProvider | BlockfrostProvider;
  let providerLabel = "Koios preprod (keyless)";

  if (requested === "blockfrost" && blockfrostKey) {
    providerKind = "blockfrost";
    provider = new BlockfrostProvider(blockfrostKey);
    providerLabel = "Blockfrost preprod";
  } else if (requested === "demeter" && demeterKey) {
    providerKind = "demeter";
    provider = new BlockfrostProvider(demeterUrl(demeterKey));
    providerLabel = "Demeter preprod (Blockfrost-compatible)";
  } else if (requested === "blockfrost" && demeterKey) {
    providerKind = "demeter";
    provider = new BlockfrostProvider(demeterUrl(demeterKey));
    providerLabel = "Demeter preprod (Blockfrost-compatible)";
  } else {
    provider = koiosKey
      ? new KoiosProvider("preprod", koiosKey)
      : new KoiosProvider("preprod");
    if (koiosKey) providerLabel = "Koios preprod";
  }

  return {
    providerKind,
    provider,
    providerLabel,
    scriptAddress: env("VITE_VESTPAY_SCRIPT_ADDRESS") || DEFAULT_SCRIPT_ADDRESS,
    explorerBase: (env("VITE_EXPLORER_BASE") || DEFAULT_EXPLORER_BASE).replace(/\/$/, ""),
    networkId: 0,
    networkLabel: "Cardano Preprod",
  };
}

export const config: AppConfig = loadConfig();

export function txExplorerUrl(txHash: string): string {
  return `${config.explorerBase}/transaction/${txHash}`;
}

export function addressExplorerUrl(address: string): string {
  return `${config.explorerBase}/address/${address}`;
}
