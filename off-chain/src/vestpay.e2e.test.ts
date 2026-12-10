// VestPay end-to-end test against a local Yaci DevKit devnet.
//
// Runs only when INDEXER_URL is set (devnet/scripts/devnet-test.sh sets it
// and runs `just -f off-chain/Justfile test`); without a devnet the whole
// suite self-skips so plain unit-test runs stay green and fast.
//
// Flow (one shared devnet, sequential legs):
//   1. schedule   employer locks 100 ADA (start 15 s ago, end +240 s,
//                 both in CHAIN time — see chainNowMs)
//   2. withdraw   beneficiary claims the vested portion; continuation holds
//                 at least total - vested(validFrom) (anti-double-withdraw)
//   3. double     a Claim with NO continuation before endTime is rejected
//                 by script evaluation
//   4. pause      guardian pauses; withdrawParts throws and a manual Claim
//                 against the paused UTxO fails evaluation
//   5. resume     guardian resumes
//   6. full claim after endTime the beneficiary takes the whole remainder
//   7. treasury   Settings launch + Smart Wallet mint + deposit +
//                 fundScheduleFromWallet in one tx; the schedule UTxO is
//                 created and the wallet NFT continuation survives
//
// Timing note: devnet chain time drifts behind wall clock under load
// (observed >4 minutes), so every datum window and validity lower bound
// in this suite is derived from the latest block time, never Date.now().
// A validity lower bound ahead of the node slot is refused by the ledger
// (OutsideValidityInterval), which previously cascaded into all-leg
// failures. Submits retry once with freshly built parts, but only after
// the indexer proves the first attempt's tx is absent on-chain.
//
// Wallets are throwaway mnemonics funded from the Yaci faucet (topup API);
// no real funds, no preprod/mainnet keys involved. On a manually assembled
// devnet there is no yaci-cli admin API, so when the topup API is
// unreachable and GENESIS_SKEY/GENESIS_VKEY point at a devnet genesis key
// pair, funding falls back to a cardano-cli payment from the genesis
// address (local devnet only; CI uses the standard admin-API path).

import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import {
  deserializeAddress,
  MeshWallet,
  output,
  spend,
  TxBuilder,
  validity,
  type PartEntry,
  type UTxO,
} from "@meshsdk/core";
import { authorizationParts, slotStart } from "@contracts-library/meshjs";
import { beforeAll, describe, expect, it } from "vitest";

import { makeProviderWithInfo, type ProviderInfo } from "./provider.js";
import { resolveNetwork } from "./node.js";
import {
  claimRedeemer,
  parseVestPayDatumCbor,
  requiredRemainder,
  vestedAmounts,
  vestPayDatumToData,
  type VestPayDatum,
} from "./vestpay/datum.js";
import { vestpayScript, vestpayScriptAddress } from "./vestpay/script.js";
import { lockParts, pauseParts, withdrawParts } from "./vestpay/builders.js";
import {
  depositToWallet,
  fundScheduleFromWallet,
  launchSettings,
  mintWallet,
  type TreasuryConfig,
} from "./treasury/builders.js";

const INDEXER_URL = (process.env.INDEXER_URL ?? "").trim();
const YACI_ADMIN_URL = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();

// Genesis-key funding fallback (manual devnets without the yaci-cli admin
// API). Only used when the topup API is unreachable AND both key paths are
// set; cardano-cli talks to the node socket directly.
const GENESIS_SKEY = (process.env.GENESIS_SKEY ?? "").trim();
const GENESIS_VKEY = (process.env.GENESIS_VKEY ?? "").trim();
const CARDANO_CLI = (process.env.CARDANO_CLI ?? "cardano-cli").trim();
const NODE_SOCKET_PATH = (
  process.env.CARDANO_NODE_SOCKET_PATH ??
  "/root/.yaci-cli/local-clusters/default/node/node.sock"
).trim();
const TESTNET_MAGIC = (process.env.CARDANO_TESTNET_MAGIC ?? "42").trim();
// cardano-cli >= 11 scopes transaction commands under an era subcommand.
const CLI_ERA = (process.env.CARDANO_CLI_ERA ?? "conway").trim();

const execFileAsync = promisify(execFile);

// Throwaway devnet-only mnemonics (never used anywhere else).
const EMPLOYER_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const BENEFICIARY_MNEMONIC =
  "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo wrong";

const ADA = 1_000_000n;
const TOTAL_LOVELACE = 100n * ADA;
const TEST_TIMEOUT_MS = 600_000;

function lovelaceOf(utxo: UTxO | undefined): bigint {
  if (!utxo?.output?.amount) {
    throw new Error(
      "lovelaceOf: missing UTxO or output (indexer lag or a previous leg did not produce the UTxO)",
    );
  }
  const entry = utxo.output.amount.find((a) => a.unit === "lovelace");
  return entry ? BigInt(entry.quantity) : 0n;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe.skipIf(!INDEXER_URL)("VestPay devnet e2e", () => {
  let info: ProviderInfo;
  let provider: ProviderInfo["provider"];
  let txBuilder: TxBuilder;
  let employer: MeshWallet;
  let beneficiary: MeshWallet;
  let employerAddress: string;
  let beneficiaryAddress: string;
  let employerKeyHash: string;
  let beneficiaryKeyHash: string;
  let scriptAddress: string;

  // Shared schedule state across legs.
  let datum: VestPayDatum;
  let scheduleUtxo: UTxO;
  const txHashes: Record<string, string> = {};

  async function topup(address: string, adaAmount: number): Promise<void> {
    // Primary path: the yaci-cli admin topup API (standard devnet / CI).
    // The faucet occasionally fails a topup while its local-state query
    // races the previous topup's inclusion, so HTTP failures retry. A
    // connection failure means there is no admin API (manually assembled
    // devnet) — fall through to the genesis-key fallback immediately.
    let lastError = "";
    for (let attempt = 1; attempt <= 15; attempt++) {
      let res: Response;
      try {
        res = await fetch(
          `${YACI_ADMIN_URL}/local-cluster/api/addresses/topup`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ address, adaAmount }),
          },
        );
      } catch (err) {
        lastError = `admin API unreachable: ${String(err)}`;
        break;
      }
      if (res.ok) return;
      lastError = `HTTP ${res.status} ${await res.text()}`;
      await sleep(2_000);
    }
    if (GENESIS_SKEY && GENESIS_VKEY) {
      await genesisTopup(address, adaAmount);
      return;
    }
    throw new Error(`Yaci topup failed after retries: ${lastError}`);
  }

  // Fallback funding for manual devnets: pay the target address from a
  // genesis UTxO with cardano-cli (build -> sign -> submit via the node
  // socket), then wait until the payment is visible through the indexer
  // so sequential topups never race the same genesis UTxO.
  let genesisAddress: string | undefined;

  async function cardanoCli(args: string[]): Promise<string> {
    const { stdout } = await execFileAsync(CARDANO_CLI, args, {
      env: { ...process.env, CARDANO_NODE_SOCKET_PATH: NODE_SOCKET_PATH },
    });
    return stdout;
  }

  async function genesisTopup(
    address: string,
    adaAmount: number,
  ): Promise<void> {
    if (!genesisAddress) {
      genesisAddress = (
        await cardanoCli([
          "address",
          "build",
          "--payment-verification-key-file",
          GENESIS_VKEY,
          "--testnet-magic",
          TESTNET_MAGIC,
        ])
      ).trim();
    }
    const lovelace = BigInt(adaAmount) * ADA;
    const balanceBefore = await balanceOf(address);
    const dir = mkdtempSync(join(tmpdir(), "vestpay-topup-"));
    try {
      const utxosFile = join(dir, "utxos.json");
      await cardanoCli([
        "query",
        "utxo",
        "--address",
        genesisAddress,
        "--testnet-magic",
        TESTNET_MAGIC,
        "--out-file",
        utxosFile,
      ]);
      const utxos = JSON.parse(readFileSync(utxosFile, "utf8")) as Record<
        string,
        { value?: { lovelace?: number } }
      >;
      const input = Object.entries(utxos)
        .map(([ref, u]) => ({ ref, lovelace: BigInt(u.value?.lovelace ?? 0) }))
        .filter((u) => u.lovelace >= lovelace + 2n * ADA)
        .sort((a, b) => (a.lovelace > b.lovelace ? -1 : 1))[0];
      if (!input) {
        throw new Error(
          `genesis address ${genesisAddress} has no UTxO covering ${adaAmount} ADA`,
        );
      }
      const rawFile = join(dir, "tx.raw");
      const signedFile = join(dir, "tx.signed");
      await cardanoCli([
        CLI_ERA,
        "transaction",
        "build",
        "--tx-in",
        input.ref,
        "--tx-out",
        `${address}+${lovelace.toString()}`,
        "--change-address",
        genesisAddress,
        "--testnet-magic",
        TESTNET_MAGIC,
        "--out-file",
        rawFile,
      ]);
      await cardanoCli([
        CLI_ERA,
        "transaction",
        "sign",
        "--tx-body-file",
        rawFile,
        "--signing-key-file",
        GENESIS_SKEY,
        "--testnet-magic",
        TESTNET_MAGIC,
        "--out-file",
        signedFile,
      ]);
      const txHash = (
        await cardanoCli([
          CLI_ERA,
          "transaction",
          "txid",
          "--tx-file",
          signedFile,
          "--output-text",
        ])
      ).trim();
      await cardanoCli([
        CLI_ERA,
        "transaction",
        "submit",
        "--tx-file",
        signedFile,
        "--testnet-magic",
        TESTNET_MAGIC,
      ]);
      console.log(
        `[e2e] genesis topup ${adaAmount} ADA -> ${address} tx ${txHash}`,
      );
      await waitFor(`genesis topup of ${adaAmount} ADA to land`, async () => {
        const balance = await balanceOf(address);
        return balance >= balanceBefore + lovelace ? balance : undefined;
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async function waitFor<T>(
    label: string,
    fn: () => Promise<T | undefined>,
    timeoutMs = 180_000,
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
      await sleep(2_000);
    }
    throw new Error(
      `Timed out waiting for ${label}${lastErr ? ` (last error: ${String(lastErr)})` : ""}`,
    );
  }

  async function waitForTx(txHash: string): Promise<void> {
    await waitFor(`tx ${txHash} to be indexed`, async () => {
      try {
        await provider.fetchTxInfo(txHash);
        return true;
      } catch {
        return undefined;
      }
    });
  }

  // True once the indexer can see the tx. Used after a submit error: Mesh
  // warns a refused tx may still have landed, so a rebuild is only safe
  // once the tx is proven absent here.
  async function txOnChain(txHash: string, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      try {
        await provider.fetchTxInfo(txHash);
        return true;
      } catch {
        // Not indexed (yet): keep polling until the deadline.
      }
      await sleep(2_000);
    }
    return false;
  }

  // Submit with one rebuild-retry. `makeParts` is re-invoked per attempt
  // so the retry gets fresh payer/seed UTxOs and a fresh validity lower
  // bound; the same signed tx is never blindly resubmitted.
  async function submitParts(
    label: string,
    makeParts: () => Promise<{ parts: PartEntry[]; validFrom?: number }>,
    payer: MeshWallet,
  ): Promise<{ txHash: string; validFrom?: number }> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= 2; attempt++) {
      const { parts, validFrom } = await makeParts();
      let builtHash: string | undefined;
      try {
        const built = await txBuilder.build(parts, { payer });
        builtHash = built.txHash;
        await built.sign();
        await built.submit();
        txHashes[label] = built.txHash;
        console.log(
          `[e2e] ${label}: ${built.txHash}${attempt > 1 ? " (retry)" : ""}`,
        );
        await waitForTx(built.txHash);
        return { txHash: built.txHash, validFrom };
      } catch (err) {
        lastError = err;
        console.log(
          `[e2e] ${label} attempt ${attempt} failed: ${String(err).slice(0, 300)}`,
        );
        if (builtHash && (await txOnChain(builtHash, 30_000))) {
          txHashes[label] = builtHash;
          console.log(
            `[e2e] ${label}: ${builtHash} found on-chain despite the submit error`,
          );
          return { txHash: builtHash, validFrom };
        }
        if (attempt < 2) await sleep(3_000);
      }
    }
    throw new Error(
      `${label} failed after 2 attempts: ${String(lastError).slice(0, 500)}`,
    );
  }

  // Latest block time in POSIX ms, straight from the indexer. All test
  // timing derives from this: the devnet's slot clock drifts behind wall
  // clock under load, so Date.now()-based validity bounds end up ahead of
  // the node slot and get refused by the ledger.
  async function chainNowMs(): Promise<number> {
    const res = await fetch(`${INDEXER_URL.replace(/\/$/, "")}/blocks/latest`);
    if (!res.ok) throw new Error(`blocks/latest HTTP ${res.status}`);
    const block = (await res.json()) as { time?: number };
    if (typeof block.time !== "number") {
      throw new Error("blocks/latest: response has no numeric time");
    }
    return block.time * 1000;
  }

  async function validFromNow(): Promise<number> {
    // Last block time minus a 3 s buffer: always <= the current node slot,
    // so the ledger accepts the validity lower bound even while the chain
    // clock lags wall clock. Vesting math uses this same value, keeping
    // the test's expectations consistent with the on-chain "now".
    return slotStart(txBuilder, (await chainNowMs()) - 3_000);
  }

  async function fetchSchedules(): Promise<{ utxo: UTxO; datum: VestPayDatum }[]> {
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

  async function waitForSchedule(
    txHash: string,
    label: string,
  ): Promise<{ utxo: UTxO; datum: VestPayDatum }> {
    return waitFor(`${label} (schedule UTxO from tx ${txHash})`, async () => {
      const schedules = await fetchSchedules();
      return schedules.find((s) => s.utxo.input.txHash === txHash);
    });
  }

  // The shared schedule UTxO, recovered from the chain if an earlier leg
  // submitted its tx but failed before recording the continuation. Turns
  // cascade TypeErrors into either recovery or one clear failure.
  async function requireScheduleUtxo(): Promise<UTxO> {
    if (scheduleUtxo) return scheduleUtxo;
    const lastHash =
      txHashes["resume"] ??
      txHashes["pause"] ??
      txHashes["partial-withdraw"] ??
      txHashes["create-schedule"];
    if (lastHash) {
      const found = await waitForSchedule(lastHash, "recovered schedule UTxO");
      scheduleUtxo = found.utxo;
      datum = found.datum;
      return scheduleUtxo;
    }
    throw new Error(
      "schedule UTxO missing: the create-schedule leg did not produce one",
    );
  }

  async function balanceOf(address: string): Promise<bigint> {
    const utxos = await provider.fetchAddressUTxOs(address);
    return utxos.reduce((sum, u) => sum + lovelaceOf(u), 0n);
  }

  // Poll until the address balance has moved by an amount satisfying the
  // predicate; address UTxOs can lag tx indexing in the store.
  async function waitForBalanceDelta(
    address: string,
    before: bigint,
    predicate: (delta: bigint) => boolean,
    label: string,
  ): Promise<bigint> {
    return waitFor(label, async () => {
      const delta = (await balanceOf(address)) - before;
      return predicate(delta) ? delta : undefined;
    });
  }

  async function makeWallet(mnemonic: string): Promise<MeshWallet> {
    const wallet = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words: mnemonic.split(/\s+/) },
    });
    await wallet.init();
    return wallet;
  }

  beforeAll(async () => {
    info = makeProviderWithInfo(process.env);
    expect(info.kind).toBe("yaci");
    provider = info.provider;
    txBuilder = new TxBuilder({
      network: await resolveNetwork(info),
      provider,
    });
    scriptAddress = vestpayScriptAddress(0);
    console.log(`[e2e] VestPay script address: ${scriptAddress}`);
    const chainNow = await chainNowMs();
    console.log(
      `[e2e] chain time ${new Date(chainNow).toISOString()} (wall-clock lag ${Math.round((Date.now() - chainNow) / 1000)}s)`,
    );

    employer = await makeWallet(EMPLOYER_MNEMONIC);
    beneficiary = await makeWallet(BENEFICIARY_MNEMONIC);
    employerAddress = await employer.getChangeAddress();
    beneficiaryAddress = await beneficiary.getChangeAddress();
    employerKeyHash = deserializeAddress(employerAddress).pubKeyHash!;
    beneficiaryKeyHash = deserializeAddress(beneficiaryAddress).pubKeyHash!;
    console.log(`[e2e] employer:    ${employerAddress} (${employerKeyHash})`);
    console.log(`[e2e] beneficiary: ${beneficiaryAddress} (${beneficiaryKeyHash})`);

    // Two topups each: Plutus spends need a collateral UTxO distinct from
    // the fee inputs, so each wallet starts with at least two pure-ADA UTxOs.
    await topup(employerAddress, 1000);
    await topup(employerAddress, 200);
    await topup(beneficiaryAddress, 100);
    await topup(beneficiaryAddress, 50);
    await waitFor("employer funding", async () =>
      (await balanceOf(employerAddress)) >= 1200n * ADA ? true : undefined,
    );
    await waitFor("beneficiary funding", async () =>
      (await balanceOf(beneficiaryAddress)) >= 150n * ADA ? true : undefined,
    );
  }, TEST_TIMEOUT_MS);

  it(
    "creates a schedule: locks 100 ADA with an inline VestPayDatum",
    async () => {
      // Chain-relative window: start 15 s before the latest block, end
      // 240 chain-seconds later — generous against indexer lag and the
      // chain clock's drift behind wall clock.
      const chainNow = await chainNowMs();
      datum = {
        vesting: {
          beneficiary: { kind: "key", hash: beneficiaryKeyHash },
          locker: { kind: "key", hash: employerKeyHash },
          vesting: [{ policyId: "", assetName: "", total: TOTAL_LOVELACE }],
          startTime: chainNow - 15_000,
          endTime: chainNow + 240_000,
          recoveryTime: chainNow + 240_000 + 3_600_000,
        },
        guardian: { kind: "key", hash: employerKeyHash },
        paused: false,
      };

      const { txHash } = await submitParts(
        "create-schedule",
        async () => ({ parts: lockParts({ datum, networkId: 0 }) }),
        employer,
      );

      const found = await waitForSchedule(txHash, "schedule UTxO at script address");
      scheduleUtxo = found.utxo;
      expect(found.datum).toEqual(datum);
      expect(lovelaceOf(scheduleUtxo)).toBe(TOTAL_LOVELACE);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "partial withdraw: beneficiary claims vested, continuation keeps the remainder",
    async () => {
      await requireScheduleUtxo();
      const balanceBefore = await balanceOf(beneficiaryAddress);

      const { txHash, validFrom } = await submitParts(
        "partial-withdraw",
        async () => {
          const vf = await validFromNow();
          expect(vf).toBeLessThan(datum.vesting.endTime);
          return {
            parts: withdrawParts({ utxo: scheduleUtxo, datum, validFrom: vf }),
            validFrom: vf,
          };
        },
        beneficiary,
      );
      expect(validFrom).toBeDefined();

      const found = await waitForSchedule(txHash, "continuation UTxO");
      scheduleUtxo = found.utxo;
      // Byte-identical datum on the continuation.
      expect(found.datum).toEqual(datum);
      // Anti-double-withdraw: continuation holds at least total - vested(now).
      const required = requiredRemainder(datum, validFrom!);
      const requiredAda = required.find((a) => a.policyId === "")?.total ?? 0n;
      expect(lovelaceOf(scheduleUtxo)).toBeGreaterThanOrEqual(requiredAda);
      // Beneficiary actually received value (vested portion minus fee);
      // poll, since address UTxOs can lag tx indexing.
      const vested = vestedAmounts(datum, validFrom!)[0]!.total;
      expect(vested).toBeGreaterThan(0n);
      const delta = await waitForBalanceDelta(
        beneficiaryAddress,
        balanceBefore,
        (d) => d > 0n,
        "beneficiary balance to increase after partial withdraw",
      );
      expect(delta).toBeLessThanOrEqual(vested);
      console.log(
        `[e2e] partial withdraw: vested=${vested} continuation=${lovelaceOf(scheduleUtxo)} beneficiaryDelta=${delta}`,
      );
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "anti-double-withdraw: Claim without a continuation before endTime is rejected",
    async () => {
      await requireScheduleUtxo();
      const validFrom = await validFromNow();
      expect(validFrom).toBeLessThan(datum.vesting.endTime);
      // Manual Claim parts: spend the schedule UTxO with the Claim redeemer
      // and NO continuation output — tries to take more than vested(now).
      const tampered: PartEntry[] = [
        spend.plutus({
          utxo: scheduleUtxo,
          script: vestpayScript(),
          redeemer: { data: claimRedeemer() },
        }),
        ...authorizationParts(datum.vesting.beneficiary),
        validity({ from: validFrom }),
      ];
      let error: unknown;
      try {
        const built = await txBuilder.build(tampered, { payer: beneficiary });
        await built.sign();
        await built.submit();
      } catch (err) {
        error = err;
      }
      expect(error, "tampered claim must fail build/evaluation/submit").toBeDefined();
      console.log(`[e2e] double-withdraw rejected with: ${String(error).slice(0, 400)}`);
      // The schedule UTxO is untouched.
      await waitFor(
        "schedule UTxO still present after rejected claim",
        async () => {
          const schedules = await fetchSchedules();
          return schedules.some(
            (s) =>
              s.utxo.input.txHash === scheduleUtxo.input.txHash &&
              s.utxo.input.outputIndex === scheduleUtxo.input.outputIndex,
          )
            ? true
            : undefined;
        },
        60_000,
      );
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "pause: guardian pauses; beneficiary claims are rejected while paused",
    async () => {
      await requireScheduleUtxo();
      const valueBeforePause = lovelaceOf(scheduleUtxo);
      const { txHash } = await submitParts(
        "pause",
        async () => ({
          parts: pauseParts({ utxo: scheduleUtxo, datum, paused: true }),
        }),
        employer,
      );
      const found = await waitForSchedule(txHash, "paused continuation UTxO");
      scheduleUtxo = found.utxo;
      datum = found.datum;
      expect(datum.paused).toBe(true);
      // Pause never moves funds: continuation holds the full input value.
      expect(lovelaceOf(scheduleUtxo)).toBe(valueBeforePause);

      // Builder-level guard.
      const guardValidFrom = await validFromNow();
      expect(() =>
        withdrawParts({ utxo: scheduleUtxo, datum, validFrom: guardValidFrom }),
      ).toThrow(/paused/);

      // On-chain guard: a manual Claim against the paused UTxO fails.
      const validFrom = await validFromNow();
      const manualClaim: PartEntry[] = [
        spend.plutus({
          utxo: scheduleUtxo,
          script: vestpayScript(),
          redeemer: { data: claimRedeemer() },
        }),
        output({
          address: scriptAddress,
          value: scheduleUtxo.output.amount,
          datum: { type: "inline", data: vestPayDatumToData(datum) },
        }),
        ...authorizationParts(datum.vesting.beneficiary),
        validity({ from: validFrom }),
      ];
      let error: unknown;
      try {
        const built = await txBuilder.build(manualClaim, { payer: beneficiary });
        await built.sign();
        await built.submit();
      } catch (err) {
        error = err;
      }
      expect(error, "claim against paused schedule must fail").toBeDefined();
      console.log(`[e2e] paused claim rejected with: ${String(error).slice(0, 400)}`);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "resume + full claim: after endTime the beneficiary takes the whole remainder",
    async () => {
      await requireScheduleUtxo();
      const { txHash: resumeTx } = await submitParts(
        "resume",
        async () => ({
          parts: pauseParts({ utxo: scheduleUtxo, datum, paused: false }),
        }),
        employer,
      );
      const found = await waitForSchedule(resumeTx, "resumed continuation UTxO");
      scheduleUtxo = found.utxo;
      datum = found.datum;
      expect(datum.paused).toBe(false);
      const remainder = lovelaceOf(scheduleUtxo);

      // Wait until chain time has passed endTime (with margin for the
      // validFrom buffer), polling the indexer rather than sleeping on
      // wall clock — the chain clock drifts behind wall clock.
      await waitFor(
        "chain time to pass endTime",
        async () =>
          (await chainNowMs()) >= datum.vesting.endTime + 5_000
            ? true
            : undefined,
        420_000,
      );

      const balanceBefore = await balanceOf(beneficiaryAddress);
      const { txHash: claimTx, validFrom } = await submitParts(
        "full-claim",
        async () => {
          const vf = await validFromNow();
          expect(vf).toBeGreaterThanOrEqual(datum.vesting.endTime);
          return {
            parts: withdrawParts({ utxo: scheduleUtxo, datum, validFrom: vf }),
            validFrom: vf,
          };
        },
        beneficiary,
      );
      expect(validFrom).toBeDefined();

      // Schedule UTxO is gone (no continuation at/after endTime).
      await waitFor("schedule UTxO spent", async () => {
        const schedules = await fetchSchedules();
        return schedules.some(
          (s) =>
            s.utxo.input.txHash === scheduleUtxo.input.txHash &&
            s.utxo.input.outputIndex === scheduleUtxo.input.outputIndex,
        )
          ? undefined
          : true;
      });
      // Remainder minus the claim fee (well under 5 ADA on the devnet).
      const delta = await waitForBalanceDelta(
        beneficiaryAddress,
        balanceBefore,
        (d) => d > remainder - 5n * ADA,
        "beneficiary balance to increase by the full remainder",
      );
      expect(delta).toBeLessThanOrEqual(remainder);
      console.log(
        `[e2e] full claim: remainder=${remainder} beneficiaryDelta=${delta} tx=${claimTx}`,
      );
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "treasury: settings + wallet mint + deposit + one-tx schedule funding",
    async () => {
      const config: TreasuryConfig = {
        members: [employerKeyHash],
        threshold: 1,
        admin: { kind: "key", hash: employerKeyHash },
      };

      // Seed UTxOs are consumed by the settings launch and wallet mint.
      // Poll for a fresh pure-ADA UTxO (indexer lag can briefly resurrect
      // a spent seed) and never reuse a seed across steps or retries.
      const usedSeeds = new Set<string>();
      async function employerSeedUtxo(label: string): Promise<UTxO> {
        const seed = await waitFor(`employer seed UTxO for ${label}`, async () => {
          const utxos = await provider.fetchAddressUTxOs(employerAddress);
          return utxos
            .filter(
              (u) =>
                u.output.amount.every((a) => a.unit === "lovelace") &&
                lovelaceOf(u) >= 10n * ADA &&
                !usedSeeds.has(`${u.input.txHash}#${u.input.outputIndex}`),
            )
            .sort((a, b) => (lovelaceOf(b) > lovelaceOf(a) ? 1 : -1))[0];
        });
        usedSeeds.add(`${seed.input.txHash}#${seed.input.outputIndex}`);
        return seed;
      }

      // 1. Launch the Settings instance holding WalletConfig.
      let settings: ReturnType<typeof launchSettings> | undefined;
      await submitParts(
        "treasury-settings-launch",
        async () => {
          settings = launchSettings({
            seedUtxo: await employerSeedUtxo("settings launch"),
            config,
          });
          return { parts: settings.parts };
        },
        employer,
      );
      const settingsUnit = settings!.settingsPolicy + settings!.settingsTokenName;
      // Settings UTxO lives at the settings script address; find it via the
      // launch tx outputs instead of guessing the address.
      const settingsUtxo = await waitFor("settings UTxO", async () => {
        const txUtxos = await provider.fetchUTxOs(txHashes["treasury-settings-launch"]!);
        return txUtxos.find(
          (u) =>
            u.output.plutusData &&
            u.output.amount.some((a) => a.unit === settingsUnit),
        );
      });
      console.log(
        `[e2e] settings UTxO: ${settingsUtxo.input.txHash}#${settingsUtxo.input.outputIndex} policy=${settings!.settingsPolicy}`,
      );

      // 2. Mint the Smart Wallet treasury (admin = guardian = employer).
      let wallet: ReturnType<typeof mintWallet> | undefined;
      await submitParts(
        "treasury-wallet-mint",
        async () => {
          wallet = mintWallet({
            seedUtxo: await employerSeedUtxo("wallet mint"),
            settingsPolicy: settings!.settingsPolicy,
            config,
          });
          return { parts: wallet.parts };
        },
        employer,
      );
      const walletNftUnit = wallet!.walletHash + wallet!.walletTokenName;
      const mintedWalletUtxo = await waitFor("wallet UTxO", async () => {
        const utxos = await provider.fetchAddressUTxOs(wallet!.address);
        return utxos.find(
          (u) =>
            u.output.plutusData &&
            u.output.amount.some((a) => a.unit === walletNftUnit),
        );
      });
      console.log(
        `[e2e] wallet minted: ${wallet!.address} nft=${walletNftUnit} utxo=${mintedWalletUtxo.input.txHash}#${mintedWalletUtxo.input.outputIndex}`,
      );

      // 3. Deposit 50 ADA into the treasury.
      await submitParts(
        "treasury-deposit",
        async () => ({
          parts: depositToWallet({
            script: wallet!.script,
            walletUtxo: mintedWalletUtxo,
            datum: wallet!.datum,
            deposit: [{ unit: "lovelace", quantity: (50n * ADA).toString() }],
          }),
        }),
        employer,
      );
      const fundedWalletUtxo = await waitFor("funded wallet UTxO", async () => {
        const utxos = await provider.fetchAddressUTxOs(wallet!.address);
        return utxos.find(
          (u) =>
            u.output.plutusData &&
            u.output.amount.some((a) => a.unit === walletNftUnit) &&
            lovelaceOf(u) >= 50n * ADA,
        );
      });
      const walletBalanceBefore = lovelaceOf(fundedWalletUtxo);

      // 4. Fund a 20 ADA schedule from the treasury in ONE transaction.
      const chainNow = await chainNowMs();
      const treasuryDatum: VestPayDatum = {
        vesting: {
          beneficiary: { kind: "key", hash: beneficiaryKeyHash },
          locker: { kind: "key", hash: employerKeyHash },
          vesting: [{ policyId: "", assetName: "", total: 20n * ADA }],
          startTime: chainNow - 10_000,
          endTime: chainNow + 600_000,
          recoveryTime: chainNow + 600_000 + 3_600_000,
        },
        guardian: { kind: "key", hash: employerKeyHash },
        paused: false,
      };
      const { txHash: fundTx } = await submitParts(
        "treasury-fund-schedule",
        async () => ({
          parts: fundScheduleFromWallet({
            script: wallet!.script,
            walletUtxo: fundedWalletUtxo,
            settingsUtxo,
            walletDatum: wallet!.datum,
            vestpayDatum: treasuryDatum,
            signers: [employerKeyHash],
            spenderScripts: [wallet!.spenderScript],
          }),
        }),
        employer,
      );

      // Schedule UTxO created with the treasury datum...
      const schedule = await waitForSchedule(fundTx, "treasury-funded schedule UTxO");
      expect(schedule.datum).toEqual(treasuryDatum);
      expect(lovelaceOf(schedule.utxo)).toBe(20n * ADA);

      // ...and the wallet NFT continuation survives with balance - 20 ADA.
      const continuation = await waitFor("wallet NFT continuation", async () => {
        const utxos = await provider.fetchAddressUTxOs(wallet!.address);
        return utxos.find(
          (u) =>
            u.input.txHash === fundTx &&
            u.output.amount.some((a) => a.unit === walletNftUnit),
        );
      });
      expect(lovelaceOf(continuation)).toBe(walletBalanceBefore - 20n * ADA);
      console.log(
        `[e2e] treasury funded schedule ${schedule.utxo.input.txHash}#${schedule.utxo.input.outputIndex}; wallet continuation ${lovelaceOf(continuation)} lovelace`,
      );
    },
    TEST_TIMEOUT_MS,
  );
});
