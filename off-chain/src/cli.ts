// VestPay CLI (preprod by default; local Yaci devnet when INDEXER_URL set).
//
//   npm start                                   status: blueprint + env + script ids
//   npx tsx src/cli.ts create-schedule --beneficiary <vkh> --guardian <vkh> \
//       --lovelace <n> --duration-days <d> [--locker <vkh>] [--recovery-days <d>]
//   npx tsx src/cli.ts withdraw <txHash[#index]>
//   npx tsx src/cli.ts pause    <txHash[#index]>
//   npx tsx src/cli.ts resume   <txHash[#index]>
//   npx tsx src/cli.ts cancel   <txHash[#index]>
//   npx tsx src/cli.ts treasury status [walletAddress]
//
// Transactions are signed by the MNEMONIC wallet from the environment
// (see .env.example). The blueprint is bundled from ../blueprint/plutus.json
// before this runs (npm "pre" hooks call scripts/bundle-blueprint.mjs).

import { hasBundledBlueprint } from "./vestpay/script.js";
import { vestedAmounts, type VestPayDatum } from "./vestpay/datum.js";
import {
  createVestPayClient,
  loadEnv,
  topupOnDevnet,
  vestpayIdentifiers,
  type VestPayClient,
} from "./node.js";

function printStatus(): void {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log("Build the on-chain component first:  just build");
    return;
  }
  const env = loadEnv();
  const networkId = env.ok ? env.env.networkId : 0;
  const { scriptHash, scriptAddress } = vestpayIdentifiers(networkId);
  console.log("VestPay validator (bundled blueprint):");
  console.log(`  script hash:    ${scriptHash}`);
  console.log(`  script address: ${scriptAddress} (networkId ${networkId})`);
  console.log("");
  if (env.ok) {
    console.log(`Environment ready (network ${env.env.network}, provider ${env.env.providerKind}).`);
    console.log("Commands:");
    console.log("  npx tsx src/cli.ts create-schedule --beneficiary <vkh> --guardian <vkh> --lovelace <n> --duration-days <d>");
    console.log("  npx tsx src/cli.ts withdraw|pause|resume|cancel <txHash[#index]>");
    console.log("  npx tsx src/cli.ts treasury status [walletAddress]");
  } else {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
  }
}

async function requireClient(): Promise<VestPayClient> {
  if (!hasBundledBlueprint()) {
    throw new Error("No blueprint bundled. Build on-chain first: just build");
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. See .env.example.`,
    );
  }
  const client = await createVestPayClient(env.env);
  const address = await client.wallet.getChangeAddress();
  const topped = await topupOnDevnet(client.provider, address, "10000");
  if (topped) console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  return client;
}

function parseFlags(args: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith("--")) {
      const value = args[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new Error(`Flag ${arg} needs a value`);
      }
      flags[arg.slice(2)] = value;
      i++;
    }
  }
  return flags;
}

const DAY_MS = 86_400_000;

async function createSchedule(args: string[]): Promise<void> {
  const flags = parseFlags(args);
  const beneficiary = flags.beneficiary;
  const guardian = flags.guardian;
  const lovelace = flags.lovelace;
  const durationDays = Number(flags["duration-days"] ?? "30");
  const recoveryDays = Number(flags["recovery-days"] ?? "7");
  if (!beneficiary || !guardian || !lovelace) {
    throw new Error(
      "usage: create-schedule --beneficiary <vkh> --guardian <vkh> --lovelace <n> [--duration-days <d>] [--recovery-days <d>] [--locker <vkh>]",
    );
  }
  const client = await requireClient();
  const now = client.validFromNow();
  const datum: VestPayDatum = {
    vesting: {
      beneficiary: { kind: "key", hash: beneficiary },
      locker: { kind: "key", hash: flags.locker ?? client.walletKeyHash },
      vesting: [{ policyId: "", assetName: "", total: BigInt(lovelace) }],
      startTime: now,
      endTime: now + Math.round(durationDays * DAY_MS),
      recoveryTime: now + Math.round((durationDays + recoveryDays) * DAY_MS),
    },
    guardian: { kind: "key", hash: guardian },
    paused: false,
  };
  const txHash = await client.createSchedule(datum);
  console.log("Schedule created.");
  console.log(`  tx: ${txHash}`);
  console.log(`  withdraw later with: npx tsx src/cli.ts withdraw ${txHash}`);
}

async function scheduleAction(
  action: "withdraw" | "pause" | "resume" | "cancel",
  ref: string | undefined,
): Promise<void> {
  if (!ref) throw new Error(`usage: ${action} <txHash[#index]>`);
  const client = await requireClient();
  const txHash = await client[action](ref);
  console.log(`${action} submitted.`);
  console.log(`  tx: ${txHash}`);
}

async function treasuryStatus(address: string | undefined): Promise<void> {
  const client = await requireClient();
  const { scriptHash, scriptAddress } = vestpayIdentifiers(client.networkId);
  console.log(`VestPay script: ${scriptAddress} (hash ${scriptHash})`);
  const schedules = await client.fetchSchedules();
  console.log(`Schedules at script address: ${schedules.length}`);
  const now = Date.now();
  for (const { utxo, datum } of schedules) {
    const vested = vestedAmounts(datum, now)
      .map((a) => `${a.total} ${a.policyId === "" ? "lovelace" : a.policyId + a.assetName}`)
      .join(", ");
    console.log(
      `  ${utxo.input.txHash}#${utxo.input.outputIndex} paused=${datum.paused} vested: ${vested}`,
    );
  }
  if (address) {
    const utxos = await client.provider.fetchAddressUTxOs(address);
    const lovelace = utxos.reduce(
      (sum, u) =>
        sum + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0"),
      0n,
    );
    console.log(`Treasury wallet ${address}: ${utxos.length} UTxO(s), ${lovelace} lovelace`);
  }
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case undefined:
    case "status":
      printStatus();
      break;
    case "create-schedule":
      await createSchedule(args);
      break;
    case "withdraw":
    case "pause":
    case "resume":
    case "cancel":
      await scheduleAction(command, args[0]);
      break;
    case "treasury":
      if (args[0] !== "status") throw new Error("usage: treasury status [walletAddress]");
      await treasuryStatus(args[1]);
      break;
    default:
      throw new Error(
        `Unknown command "${command}". Use: status | create-schedule | withdraw | pause | resume | cancel | treasury status`,
      );
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
