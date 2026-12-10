// VestPay preprod deployment + demo sequence (lane D).
//
// Runs the full preprod proof sequence and records every confirmed tx in
// state.json next to this script, so re-runs resume at the first
// unconfirmed step instead of duplicating deployments:
//
//   1. split ops funds (collateral / seed UTxOs) + fund beneficiary wallet
//   2. reference-script deployment (CIP-33) of the vestpay validator
//   3. treasury: Settings launch + Smart Wallet mint (recipient_datum_check
//      spender pinning payouts to VestPay) + 500 tADA deposit
//   4. fund a 100 tADA schedule from the treasury in one transaction
//   5. beneficiary partial withdraw (continuation remainder verified)
//   6. guardian pause (datum paused=true verified on-chain)
//   7. claim attempts while paused (builder + local evaluation must fail;
//      nothing is submitted)
//   8. guardian resume + beneficiary withdraw again
//   9. direct (non-treasury) 10 tADA schedule + withdraw
//
// Usage:  npx tsx scripts/preprod/deploy.ts
// Env:    OPS_WALLET_FILE, BENEFICIARY_WALLET_FILE, KOIOS_API_KEY (optional)
//
// Preprod testnet only; no real funds, no mainnet, no user wallet.

import { writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  output,
  resolveScriptHash,
  spend,
  validity,
  type PartEntry,
  type PlutusScript,
  type UTxO,
} from "@meshsdk/core";
import { authorizationParts, slotStart } from "@contracts-library/meshjs";

import {
  claimRedeemer,
  parseVestPayDatumCbor,
  requiredRemainder,
  vestedAmounts,
  vestPayDatumToData,
  type VestPayDatum,
} from "../../src/vestpay/datum.js";
import {
  vestpayScript,
  vestpayScriptAddress,
  vestpayScriptHash,
} from "../../src/vestpay/script.js";
import {
  lockParts,
  pauseParts,
  resumeScheduleParts,
  withdrawParts,
} from "../../src/vestpay/builders.js";
import {
  depositToWallet,
  fundScheduleFromWallet,
  launchSettings,
  mintWallet,
  type TreasuryConfig,
} from "../../src/treasury/builders.js";

import {
  ADA,
  assert,
  balanceOf,
  datumMatches,
  EXPECTED_OPS_ADDRESS,
  EXPECTED_SCRIPT_ADDRESS,
  EXPECTED_SCRIPT_HASH,
  explorerUrls,
  findSchedule,
  isPureAda,
  koiosAddressUtxos,
  koiosTxInfo,
  loadOrCreateBeneficiaryWallet,
  loadState,
  loadWalletFile,
  log,
  lovelaceOf,
  makeChainContext,
  opsWalletFile,
  outRef,
  REPO_ROOT,
  saveState,
  serializeDatum,
  sleep,
  submitAndConfirm,
  waitFor,
  type ChainContext,
  type DeployState,
  type WalletHandle,
} from "./common.js";

const ctx: ChainContext = makeChainContext();
const state: DeployState = loadState();

let ops: WalletHandle;
let beneficiary: WalletHandle;
let scriptAddress: string;
let refUtxo: UTxO | undefined;

function validFromNow(): number {
  // 5 s safety buffer: a validity lower bound in the node's next slot
  // (clock skew between this machine and the chain) gets the tx refused
  // at submit. The vesting math uses this same validFrom, so the claim
  // amount stays exact.
  return slotStart(ctx.txBuilder, Date.now() - 5_000);
}

/**
 * Script input for vestpay spends: the deployed CIP-33 reference UTxO when
 * available (Mesh `PlutusScriptInput` accepts `{ reference }`), else the
 * embedded script bytes. Builders type the parameter as PlutusScript and
 * pass it through to `spend.plutus`, which accepts both forms.
 */
function spendScriptInput(): { script: PlutusScript; via: string } {
  if (refUtxo) {
    return {
      script: { reference: refUtxo } as unknown as PlutusScript,
      via: `reference script ${outRef(refUtxo)}`,
    };
  }
  return { script: vestpayScript(), via: "embedded script" };
}

async function pickSeedUtxo(label: string): Promise<UTxO> {
  const utxos = await ctx.provider.fetchAddressUTxOs(ops.address);
  const candidates = utxos
    .filter((u) => isPureAda(u) && lovelaceOf(u) >= 15n * ADA)
    .sort((a, b) => (lovelaceOf(a) < lovelaceOf(b) ? -1 : 1));
  const seed = candidates[0];
  assert(seed, `no pure-ADA seed UTxO >= 15 ADA available for ${label}`);
  return seed;
}

function stubSeedUtxo(ref: { txHash: string; outputIndex: number }): UTxO {
  // Script parameterization only reads seedUtxo.input.
  return {
    input: { txHash: ref.txHash, outputIndex: ref.outputIndex },
    output: { address: ops.address, amount: [{ unit: "lovelace", quantity: "20000000" }] },
  };
}

function treasuryConfig(): TreasuryConfig {
  return {
    members: [ops.keyHash],
    threshold: 1,
    admin: { kind: "key", hash: ops.keyHash },
    applyDelay: 0,
  };
}

async function scheduleFromTx(txHash: string): Promise<{ utxo: UTxO; datum: VestPayDatum }> {
  return waitFor(`schedule output of tx ${txHash}`, async () => {
    const utxos = await ctx.provider.fetchUTxOs(txHash);
    const found = utxos.find(
      (u) => u.output.address === scriptAddress && u.output.plutusData,
    );
    return found
      ? { utxo: found, datum: parseVestPayDatumCbor(found.output.plutusData!) }
      : undefined;
  });
}

async function currentSchedule(): Promise<{ utxo: UTxO; datum: VestPayDatum }> {
  assert(state.schedule, "schedule state missing");
  return waitFor("current schedule UTxO", () =>
    findSchedule(ctx.provider, scriptAddress, state.schedule!.datum),
  );
}

// ---------------------------------------------------------------------------
// Steps
// ---------------------------------------------------------------------------

async function stepSplitAndFundBeneficiary(): Promise<void> {
  const opsUtxos = await ctx.provider.fetchAddressUTxOs(ops.address);
  const pure = opsUtxos.filter(isPureAda);
  const collateralReady = pure.filter((u) => lovelaceOf(u) >= 5n * ADA).length >= 3;
  if (state.splitTx) {
    log(`Split already done (${state.splitTx.txHash}); skipping`);
  } else if (collateralReady && pure.length >= 4) {
    log("Ops wallet already has enough pure-ADA UTxOs; skipping split");
  } else {
    const parts: PartEntry[] = [20n, 20n, 20n, 2000n].map((ada) =>
      output({
        address: ops.address,
        value: [{ unit: "lovelace", quantity: (ada * ADA).toString() }],
      }),
    );
    state.splitTx = await submitAndConfirm(
      ctx, state, "ops-fund-split", parts, ops.wallet,
      "Split faucet UTxO into collateral/seed UTxOs (3x 20 ADA + 2000 ADA)",
    );
    saveState(state);
  }

  const benBalance = await balanceOf(ctx.provider, beneficiary.address);
  if (state.beneficiaryFundingTx && benBalance >= 40n * ADA) {
    log(`Beneficiary already funded (${state.beneficiaryFundingTx.txHash}); skipping`);
  } else if (benBalance >= 50n * ADA) {
    log("Beneficiary already holds >= 50 ADA; skipping funding");
  } else {
    const parts: PartEntry[] = [30n, 20n].map((ada) =>
      output({
        address: beneficiary.address,
        value: [{ unit: "lovelace", quantity: (ada * ADA).toString() }],
      }),
    );
    state.beneficiaryFundingTx = await submitAndConfirm(
      ctx, state, "beneficiary-funding", parts, ops.wallet,
      "Fund beneficiary test wallet with 50 tADA (30 + 20, so a collateral UTxO stays separate)",
    );
    saveState(state);
  }
  const after = await waitFor("beneficiary balance >= 50 ADA", async () => {
    const b = await balanceOf(ctx.provider, beneficiary.address);
    return b >= 50n * ADA ? b : undefined;
  });
  log(`Beneficiary balance: ${after} lovelace`);
}

async function stepReferenceScript(): Promise<void> {
  const existing = await ctx.provider.fetchAddressUTxOs(ops.address);
  const found = existing.find((u) => u.output.scriptHash === EXPECTED_SCRIPT_HASH);
  if (found) {
    refUtxo = found;
    if (!state.referenceScript) {
      const blockHeight = await waitFor("reference script tx info", async () => {
        const info = await koiosTxInfo(found.input.txHash);
        return info?.block_height;
      });
      state.referenceScript = {
        tx: {
          label: "reference-script-deploy",
          txHash: found.input.txHash,
          blockHeight,
          ...explorerUrls(found.input.txHash),
          confirmedAt: new Date().toISOString(),
          note: "Adopted existing reference-script UTxO found on-chain",
        },
        outputIndex: found.input.outputIndex,
        lovelace: lovelaceOf(found).toString(),
        scriptHash: EXPECTED_SCRIPT_HASH,
      };
      saveState(state);
    }
    log(`Reference script UTxO already deployed: ${outRef(found)}; reusing`);
    return;
  }

  const record = await submitAndConfirm(
    ctx, state, "reference-script-deploy",
    [
      output({
        address: ops.address,
        value: [{ unit: "lovelace", quantity: (20n * ADA).toString() }],
        scriptRef: vestpayScript(),
      }),
    ],
    ops.wallet,
    "CIP-33 reference script UTxO carrying the vestpay validator (20 tADA)",
  );
  refUtxo = await waitFor("reference script UTxO", async () => {
    const utxos = await ctx.provider.fetchUTxOs(record.txHash);
    return utxos.find((u) => u.output.scriptHash === EXPECTED_SCRIPT_HASH);
  });
  // Programmatic verification via Koios extended address_utxos (the
  // plain tx_utxos shape omits reference_script details).
  const koiosUtxos = await koiosAddressUtxos(ops.address);
  const koiosRef = koiosUtxos.find(
    (o) =>
      o.tx_hash === refUtxo!.input.txHash &&
      o.tx_index === refUtxo!.input.outputIndex,
  );
  assert(
    koiosRef?.reference_script?.hash === EXPECTED_SCRIPT_HASH,
    `Koios reference_script hash mismatch: ${JSON.stringify(koiosRef?.reference_script)}`,
  );
  assert(koiosRef.address === ops.address, "reference script UTxO not at ops address");
  state.referenceScript = {
    tx: record,
    outputIndex: refUtxo.input.outputIndex,
    lovelace: lovelaceOf(refUtxo).toString(),
    scriptHash: EXPECTED_SCRIPT_HASH,
  };
  saveState(state);
  log(`Reference script verified via Koios: ${outRef(refUtxo)} hash=${EXPECTED_SCRIPT_HASH}`);
}

async function stepTreasurySettings(): Promise<{
  settingsUtxo: UTxO;
  settingsPolicy: string;
}> {
  state.treasury ??= {};
  const config = treasuryConfig();
  if (state.treasury.settings) {
    const s = state.treasury.settings;
    log(`Settings already launched (policy ${s.policyId}); reusing`);
    const settingsUtxo = await waitFor("settings UTxO", async () => {
      const utxos = await ctx.provider.fetchUTxOs(s.tx.txHash);
      return utxos.find((u) =>
        u.output.amount.some((a) => a.unit === s.policyId + s.tokenName),
      );
    });
    return { settingsUtxo, settingsPolicy: s.policyId };
  }

  const seed = await pickSeedUtxo("settings launch");
  const settings = launchSettings({ seedUtxo: seed, config });
  const record = await submitAndConfirm(
    ctx, state, "treasury-settings-launch", settings.parts, ops.wallet,
    `Settings instance holding WalletConfig {members:[ops], threshold:1}; seed ${outRef(seed)}`,
  );
  const settingsUnit = settings.settingsPolicy + settings.settingsTokenName;
  const settingsUtxo = await waitFor("settings UTxO", async () => {
    const utxos = await ctx.provider.fetchUTxOs(record.txHash);
    return utxos.find((u) => u.output.amount.some((a) => a.unit === settingsUnit));
  });
  state.treasury.settings = {
    seed: { txHash: seed.input.txHash, outputIndex: seed.input.outputIndex },
    policyId: settings.settingsPolicy,
    tokenName: settings.settingsTokenName,
    tx: record,
    utxo: {
      txHash: settingsUtxo.input.txHash,
      outputIndex: settingsUtxo.input.outputIndex,
      address: settingsUtxo.output.address,
    },
  };
  saveState(state);
  log(`Settings policy ${settings.settingsPolicy}; UTxO ${outRef(settingsUtxo)}`);
  return { settingsUtxo, settingsPolicy: settings.settingsPolicy };
}

async function stepTreasuryWallet(settingsPolicy: string): Promise<{
  walletUtxo: UTxO;
  wallet: ReturnType<typeof mintWallet>;
}> {
  state.treasury ??= {};
  const config = treasuryConfig();
  if (state.treasury.wallet) {
    const w = state.treasury.wallet;
    log(`Smart wallet already minted (policy ${w.policyId}); reusing`);
    const wallet = mintWallet({
      seedUtxo: stubSeedUtxo(w.seed),
      settingsPolicy,
      config,
    });
    assert(wallet.walletHash === w.policyId, "recomputed wallet hash differs from state");
    assert(wallet.address === w.address, "recomputed wallet address differs from state");
    const walletUtxo = await waitFor("wallet UTxO", async () => {
      const utxos = await ctx.provider.fetchAddressUTxOs(w.address);
      return utxos.find((u) =>
        u.output.amount.some((a) => a.unit === w.policyId + w.tokenName),
      );
    });
    return { walletUtxo, wallet };
  }

  const seed = await pickSeedUtxo("wallet mint");
  const wallet = mintWallet({ seedUtxo: seed, settingsPolicy, config });
  const record = await submitAndConfirm(
    ctx, state, "treasury-wallet-mint", wallet.parts, ops.wallet,
    `Smart Wallet mint; admin=guardian=ops; spender recipient_datum_check pins VestPay credential; seed ${outRef(seed)}`,
  );
  const walletNftUnit = wallet.walletHash + wallet.walletTokenName;
  const walletUtxo = await waitFor("wallet UTxO", async () => {
    const utxos = await ctx.provider.fetchAddressUTxOs(wallet.address);
    return utxos.find((u) => u.output.amount.some((a) => a.unit === walletNftUnit));
  });
  state.treasury.wallet = {
    seed: { txHash: seed.input.txHash, outputIndex: seed.input.outputIndex },
    policyId: wallet.walletHash,
    tokenName: wallet.walletTokenName,
    address: wallet.address,
    spenderScriptHash: resolveScriptHash(
      wallet.spenderScript.code,
      wallet.spenderScript.version,
    ),
    tx: record,
    mintedUtxo: {
      txHash: walletUtxo.input.txHash,
      outputIndex: walletUtxo.input.outputIndex,
      lovelace: lovelaceOf(walletUtxo).toString(),
    },
  };
  saveState(state);
  log(`Wallet policy ${wallet.walletHash}; address ${wallet.address}; UTxO ${outRef(walletUtxo)}`);
  return { walletUtxo, wallet };
}

async function stepTreasuryDeposit(
  wallet: ReturnType<typeof mintWallet>,
  walletUtxo: UTxO,
): Promise<UTxO> {
  state.treasury ??= {};
  const w = state.treasury.wallet!;
  const nftUnit = w.policyId + w.tokenName;
  const freshWalletUtxo = async (): Promise<UTxO> =>
    waitFor("wallet UTxO", async () => {
      const utxos = await ctx.provider.fetchAddressUTxOs(w.address);
      return utxos.find((u) => u.output.amount.some((a) => a.unit === nftUnit));
    });

  if (state.treasury.depositTx) {
    log(`Treasury deposit already done (${state.treasury.depositTx.txHash}); skipping`);
    return freshWalletUtxo();
  }
  const before = lovelaceOf(walletUtxo);
  const record = await submitAndConfirm(
    ctx, state, "treasury-deposit",
    depositToWallet({
      script: wallet.script,
      walletUtxo,
      datum: wallet.datum,
      deposit: [{ unit: "lovelace", quantity: (500n * ADA).toString() }],
    }),
    ops.wallet,
    "Deposit 500 tADA into the treasury smart wallet",
  );
  state.treasury.depositTx = record;
  const funded = await waitFor("funded wallet UTxO", async () => {
    const utxos = await ctx.provider.fetchAddressUTxOs(w.address);
    return utxos.find(
      (u) =>
        u.input.txHash === record.txHash &&
        u.output.amount.some((a) => a.unit === nftUnit),
    );
  });
  assert(
    lovelaceOf(funded) === before + 500n * ADA,
    `wallet lovelace after deposit ${lovelaceOf(funded)} != ${before} + 500 ADA`,
  );
  state.treasury.walletAfterDeposit = { lovelace: lovelaceOf(funded).toString() };
  saveState(state);
  log(`Wallet funded: ${lovelaceOf(funded)} lovelace at ${outRef(funded)}`);
  return funded;
}

async function stepFundScheduleFromTreasury(
  wallet: ReturnType<typeof mintWallet>,
  walletUtxo: UTxO,
  settingsUtxo: UTxO,
): Promise<void> {
  state.treasury ??= {};
  if (state.schedule && state.treasury.fundScheduleTx) {
    log(`Treasury-funded schedule already created (${state.treasury.fundScheduleTx.txHash}); skipping`);
    const current = await currentSchedule();
    log(`Current schedule UTxO: ${outRef(current.utxo)} paused=${current.datum.paused}`);
    return;
  }

  const now = Date.now();
  const datum: VestPayDatum = {
    vesting: {
      beneficiary: { kind: "key", hash: beneficiary.keyHash },
      locker: { kind: "key", hash: ops.keyHash },
      vesting: [{ policyId: "", assetName: "", total: 100n * ADA }],
      startTime: now - 60_000,
      endTime: now + 1_800_000,
      recoveryTime: now + 1_800_000 + 86_400_000,
    },
    guardian: { kind: "key", hash: ops.keyHash },
    paused: false,
  };
  const walletBefore = lovelaceOf(walletUtxo);
  const record = await submitAndConfirm(
    ctx, state, "treasury-fund-schedule",
    fundScheduleFromWallet({
      script: wallet.script,
      walletUtxo,
      settingsUtxo,
      walletDatum: wallet.datum,
      vestpayDatum: datum,
      signers: [ops.keyHash],
      spenderScripts: [wallet.spenderScript],
    }),
    ops.wallet,
    "One-tx treasury Spend funding a 100 tADA VestPay schedule (start=now-60s, end=now+1800s)",
  );
  state.treasury.fundScheduleTx = record;

  const schedule = await scheduleFromTx(record.txHash);
  assert(datumMatches(schedule.datum, serializeDatum(datum)), "schedule datum mismatch");
  assert(schedule.datum.paused === false, "schedule must start unpaused");
  assert(lovelaceOf(schedule.utxo) === 100n * ADA, "schedule must hold 100 ADA");

  const w = state.treasury.wallet!;
  const continuation = await waitFor("wallet NFT continuation", async () => {
    const utxos = await ctx.provider.fetchAddressUTxOs(w.address);
    return utxos.find(
      (u) =>
        u.input.txHash === record.txHash &&
        u.output.amount.some((a) => a.unit === w.policyId + w.tokenName),
    );
  });
  assert(
    lovelaceOf(continuation) === walletBefore - 100n * ADA,
    `wallet continuation ${lovelaceOf(continuation)} != ${walletBefore} - 100 ADA`,
  );
  state.treasury.walletAfterFund = {
    txHash: continuation.input.txHash,
    outputIndex: continuation.input.outputIndex,
    lovelace: lovelaceOf(continuation).toString(),
  };
  state.schedule = {
    datum: serializeDatum(datum),
    lockTxHash: record.txHash,
    lockUtxo: outRef(schedule.utxo),
  };
  saveState(state);
  log(`Schedule locked: ${outRef(schedule.utxo)} (100 ADA); wallet continuation ${lovelaceOf(continuation)} lovelace`);
}

async function doWithdraw(
  label: "withdraw1" | "withdraw2",
): Promise<void> {
  assert(state.schedule, "schedule missing");
  if (state.schedule[label]) {
    log(`${label} already done (${state.schedule[label]!.tx.txHash}); skipping`);
    return;
  }
  const { utxo, datum } = await currentSchedule();
  assert(datum.paused === false, `${label}: schedule is paused`);
  const validFrom = validFromNow();
  assert(validFrom < datum.vesting.endTime, `${label}: schedule already fully vested`);
  const vested = vestedAmounts(datum, validFrom)[0]!.total;
  assert(vested > 0n, `${label}: nothing vested yet`);
  const required = requiredRemainder(datum, validFrom).find((a) => a.policyId === "")?.total ?? 0n;
  const balanceBefore = await balanceOf(ctx.provider, beneficiary.address);

  const { script, via } = spendScriptInput();
  let viaUsed = via;
  let record;
  try {
    record = await submitAndConfirm(
      ctx, state, `schedule-${label}`,
      withdrawParts({ utxo, datum, validFrom, script }),
      beneficiary.wallet,
      `Beneficiary Claim at validFrom=${validFrom}; vested=${vested} lovelace; script via ${via}`,
    );
  } catch (err) {
    if (!refUtxo) throw err;
    log(`${label} via reference script failed (${String(err).slice(0, 300)}); retrying with embedded script`);
    viaUsed = "embedded script (reference-script submit was refused; see deploy log)";
    record = await submitAndConfirm(
      ctx, state, `schedule-${label}`,
      withdrawParts({ utxo, datum, validFrom, script: vestpayScript() }),
      beneficiary.wallet,
      `Beneficiary Claim at validFrom=${validFrom}; vested=${vested} lovelace; script via embedded (reference-script submit refused)`,
    );
  }

  const continuation = await scheduleFromTx(record.txHash);
  assert(datumMatches(continuation.datum, state.schedule.datum), `${label}: continuation datum changed`);
  assert(
    lovelaceOf(continuation.utxo) >= required,
    `${label}: continuation ${lovelaceOf(continuation.utxo)} < required remainder ${required}`,
  );
  const balanceAfter = await balanceOf(ctx.provider, beneficiary.address);
  const delta = balanceAfter - balanceBefore;
  assert(delta > 0n, `${label}: beneficiary balance did not increase (delta=${delta})`);
  assert(delta <= vested, `${label}: beneficiary delta ${delta} exceeds vested ${vested}`);

  state.schedule[label] = {
    tx: record,
    validFrom,
    vestedLovelace: vested.toString(),
    continuationUtxo: outRef(continuation.utxo),
    continuationLovelace: lovelaceOf(continuation.utxo).toString(),
    beneficiaryDeltaLovelace: delta.toString(),
    scriptInput: viaUsed,
  };
  saveState(state);
  log(`${label}: vested=${vested} continuation=${lovelaceOf(continuation.utxo)} beneficiaryDelta=${delta}`);
}

async function stepPause(): Promise<void> {
  assert(state.schedule, "schedule missing");
  if (state.schedule.pause) {
    log(`Pause already done (${state.schedule.pause.tx.txHash}); skipping`);
    return;
  }
  const { utxo, datum } = await currentSchedule();
  const valueBefore = lovelaceOf(utxo);
  const { script, via } = spendScriptInput();
  let record;
  try {
    record = await submitAndConfirm(
      ctx, state, "schedule-pause",
      pauseParts({ utxo, datum, paused: true, script }),
      ops.wallet,
      `Guardian SetPaused(true); script via ${via}`,
    );
  } catch (err) {
    if (!refUtxo) throw err;
    log(`Pause via reference script failed (${String(err).slice(0, 300)}); retrying embedded`);
    record = await submitAndConfirm(
      ctx, state, "schedule-pause",
      pauseParts({ utxo, datum, paused: true, script: vestpayScript() }),
      ops.wallet,
      "Guardian SetPaused(true); script via embedded (reference build failed)",
    );
  }
  const paused = await scheduleFromTx(record.txHash);
  assert(paused.datum.paused === true, "datum paused must be true after pause tx");
  assert(
    lovelaceOf(paused.utxo) === valueBefore,
    `pause moved funds: ${lovelaceOf(paused.utxo)} != ${valueBefore}`,
  );
  state.schedule.pause = {
    tx: record,
    utxo: outRef(paused.utxo),
    lovelace: lovelaceOf(paused.utxo).toString(),
  };
  saveState(state);
  log(`Paused schedule verified on-chain: ${outRef(paused.utxo)} paused=true`);
}

async function stepPausedClaimAttempt(): Promise<void> {
  assert(state.schedule, "schedule missing");
  if (state.schedule.pausedClaim) {
    log("Paused-claim attempt already recorded; skipping");
    return;
  }
  const { utxo, datum } = await currentSchedule();
  assert(datum.paused === true, "schedule must be paused for this step");

  // (a) The builder itself refuses.
  let builderError = "";
  try {
    withdrawParts({ utxo, datum, validFrom: validFromNow() });
    throw new Error("withdrawParts unexpectedly succeeded on a paused schedule");
  } catch (err) {
    builderError = String(err instanceof Error ? err.message : err);
  }
  assert(/paused/i.test(builderError), `builder error should mention paused: ${builderError}`);

  // (b) A hand-built Claim against the paused UTxO fails local evaluation.
  const validFrom = validFromNow();
  const manualClaim: PartEntry[] = [
    spend.plutus({
      utxo,
      script: vestpayScript(),
      redeemer: { data: claimRedeemer() },
    }),
    output({
      address: scriptAddress,
      value: utxo.output.amount,
      datum: { type: "inline", data: vestPayDatumToData(datum) },
    }),
    ...authorizationParts(datum.vesting.beneficiary, undefined),
    validity({ from: validFrom }),
  ];
  let manualBuildError = "";
  try {
    const built = await ctx.txBuilder.build(manualClaim, {
      payer: beneficiary.wallet,
      canSelect: (u) => !u.script,
    });
    // Build unexpectedly succeeded: do NOT sign or submit.
    throw new Error(
      `manual Claim against paused schedule unexpectedly built (txHash=${built.txHash}); not submitted`,
    );
  } catch (err) {
    manualBuildError = String(err instanceof Error ? err.message : err).slice(0, 1200);
  }
  assert(
    !/unexpectedly built/.test(manualBuildError),
    manualBuildError,
  );

  state.schedule.pausedClaim = {
    builderError,
    manualBuildError,
    checkedAt: new Date().toISOString(),
  };
  saveState(state);
  log(`Paused claim rejected. Builder: ${builderError}`);
  log(`Paused claim rejected. Manual build: ${manualBuildError.slice(0, 300)}`);

  // The schedule UTxO must be untouched.
  const after = await currentSchedule();
  assert(outRef(after.utxo) === outRef(utxo), "paused schedule UTxO changed during claim attempt");
}

async function stepResume(): Promise<void> {
  assert(state.schedule, "schedule missing");
  if (state.schedule.resume) {
    log(`Resume already done (${state.schedule.resume.tx.txHash}); skipping`);
    return;
  }
  const { utxo, datum } = await currentSchedule();
  assert(datum.paused === true, "schedule must be paused before resume");
  const { script, via } = spendScriptInput();
  let record;
  try {
    record = await submitAndConfirm(
      ctx, state, "schedule-resume",
      resumeScheduleParts({ utxo, datum, script }),
      ops.wallet,
      `Guardian SetPaused(false); script via ${via}`,
    );
  } catch (err) {
    if (!refUtxo) throw err;
    log(`Resume via reference script failed (${String(err).slice(0, 300)}); retrying embedded`);
    record = await submitAndConfirm(
      ctx, state, "schedule-resume",
      resumeScheduleParts({ utxo, datum, script: vestpayScript() }),
      ops.wallet,
      "Guardian SetPaused(false); script via embedded (reference build failed)",
    );
  }
  const resumed = await scheduleFromTx(record.txHash);
  assert(resumed.datum.paused === false, "datum paused must be false after resume");
  state.schedule.resume = { tx: record, utxo: outRef(resumed.utxo) };
  saveState(state);
  log(`Resumed schedule verified: ${outRef(resumed.utxo)} paused=false`);
}

async function stepDirectSchedule(): Promise<void> {
  if (!state.directSchedule) {
    const now = Date.now();
    const datum: VestPayDatum = {
      vesting: {
        beneficiary: { kind: "key", hash: beneficiary.keyHash },
        locker: { kind: "key", hash: ops.keyHash },
        vesting: [{ policyId: "", assetName: "", total: 10n * ADA }],
        startTime: now - 30_000,
        endTime: now + 600_000,
        recoveryTime: now + 600_000 + 86_400_000,
      },
      guardian: { kind: "key", hash: ops.keyHash },
      paused: false,
    };
    const record = await submitAndConfirm(
      ctx, state, "direct-schedule-lock",
      lockParts({ datum, networkId: 0 }),
      ops.wallet,
      "Direct (non-treasury) lock of 10 tADA from the ops wallet",
    );
    const schedule = await scheduleFromTx(record.txHash);
    assert(lovelaceOf(schedule.utxo) === 10n * ADA, "direct schedule must hold 10 ADA");
    state.directSchedule = {
      datum: serializeDatum(datum),
      lockTx: record,
      lockUtxo: outRef(schedule.utxo),
    };
    saveState(state);
    log(`Direct schedule locked: ${outRef(schedule.utxo)}`);
  } else {
    log(`Direct schedule already locked (${state.directSchedule.lockTx.txHash}); skipping lock`);
  }

  if (state.directSchedule.withdraw) {
    log("Direct schedule withdraw already done; skipping");
    return;
  }
  const key = state.directSchedule.datum;
  const found = await waitFor("direct schedule UTxO", () =>
    findSchedule(ctx.provider, scriptAddress, key),
  );
  // Give vesting a moment so the claim is meaningfully partial.
  const vestedNow = vestedAmounts(found.datum, validFromNow())[0]!.total;
  if (vestedNow < ADA / 2n) {
    log("Waiting 45s so the direct schedule vests a visible amount ...");
    await sleep(45_000);
  }
  const current = await waitFor("direct schedule UTxO", () =>
    findSchedule(ctx.provider, scriptAddress, key),
  );
  const validFrom = validFromNow();
  assert(validFrom < current.datum.vesting.endTime, "direct schedule already ended");
  const required =
    requiredRemainder(current.datum, validFrom).find((a) => a.policyId === "")?.total ?? 0n;
  const balanceBefore = await balanceOf(ctx.provider, beneficiary.address);
  const { script, via } = spendScriptInput();
  let record;
  try {
    record = await submitAndConfirm(
      ctx, state, "direct-schedule-withdraw",
      withdrawParts({ utxo: current.utxo, datum: current.datum, validFrom, script }),
      beneficiary.wallet,
      `Beneficiary Claim on the direct schedule; script via ${via}`,
    );
  } catch (err) {
    if (!refUtxo) throw err;
    log(`Direct withdraw via reference script failed (${String(err).slice(0, 300)}); retrying embedded`);
    record = await submitAndConfirm(
      ctx, state, "direct-schedule-withdraw",
      withdrawParts({ utxo: current.utxo, datum: current.datum, validFrom, script: vestpayScript() }),
      beneficiary.wallet,
      "Beneficiary Claim on the direct schedule; script via embedded",
    );
  }
  const continuation = await scheduleFromTx(record.txHash);
  assert(datumMatches(continuation.datum, key), "direct continuation datum changed");
  assert(
    lovelaceOf(continuation.utxo) >= required,
    `direct continuation ${lovelaceOf(continuation.utxo)} < required ${required}`,
  );
  const delta = (await balanceOf(ctx.provider, beneficiary.address)) - balanceBefore;
  assert(delta > 0n, "direct withdraw: beneficiary balance did not increase");
  state.directSchedule.withdraw = {
    tx: record,
    validFrom,
    continuationUtxo: outRef(continuation.utxo),
    continuationLovelace: lovelaceOf(continuation.utxo).toString(),
    beneficiaryDeltaLovelace: delta.toString(),
  };
  saveState(state);
  log(`Direct withdraw: continuation=${lovelaceOf(continuation.utxo)} beneficiaryDelta=${delta}`);
}

// ---------------------------------------------------------------------------
// DEPLOYMENT.md
// ---------------------------------------------------------------------------

function ada(lovelace: string | bigint): string {
  const v = BigInt(lovelace);
  const whole = v / ADA;
  const frac = (v % ADA).toString().padStart(6, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : `${whole}`;
}

function writeDeploymentDoc(): void {
  const s = state;
  const txRow = (label: string, r?: { txHash: string; blockHeight: number; cardanoscan: string; cexplorer: string }) =>
    r
      ? `| ${label} | [\`${r.txHash}\`](${r.cardanoscan}) | ${r.blockHeight} | [cexplorer](${r.cexplorer}) |`
      : `| ${label} | pending | | |`;

  const sched = s.schedule;
  const direct = s.directSchedule;
  const lines: string[] = [
    "# VestPay — Cardano preprod deployment",
    "",
    "Live deployment and demo evidence for VestPay on the Cardano **preprod**",
    "testnet. All amounts are test ADA (tADA) from the public preprod faucet;",
    "no real funds are involved. Every transaction below was confirmed on",
    "preprod and read back programmatically through Koios",
    "(`tx_info` / `tx_utxos` / `address_utxos`); explorer links are provided",
    "for manual inspection.",
    "",
    "## Contracts",
    "",
    "| Item | Value |",
    "|---|---|",
    `| Network | Cardano preprod (network id 0) |`,
    `| VestPay validator script hash | \`${s.vestpay?.scriptHash ?? ""}\` |`,
    `| VestPay script address | \`${s.vestpay?.scriptAddress ?? ""}\` |`,
    `| Reference script UTxO (CIP-33) | \`${s.referenceScript ? `${s.referenceScript.tx.txHash}#${s.referenceScript.outputIndex}` : ""}\` (${s.referenceScript ? ada(s.referenceScript.lovelace) : ""} tADA, parked at the ops wallet address) |`,
    `| Treasury Settings policy id | \`${s.treasury?.settings?.policyId ?? ""}\` |`,
    `| Settings token name (hex) | \`${s.treasury?.settings?.tokenName ?? ""}\` |`,
    `| Settings UTxO | \`${s.treasury?.settings ? `${s.treasury.settings.utxo.txHash}#${s.treasury.settings.utxo.outputIndex}` : ""}\` |`,
    `| Treasury Smart Wallet policy id (= wallet script hash) | \`${s.treasury?.wallet?.policyId ?? ""}\` |`,
    `| Wallet token name (hex) | \`${s.treasury?.wallet?.tokenName ?? ""}\` |`,
    `| Wallet address | \`${s.treasury?.wallet?.address ?? ""}\` |`,
    `| Spender script hash (recipient_datum_check) | \`${s.treasury?.wallet?.spenderScriptHash ?? ""}\` |`,
    "",
    "The VestPay validator has no minting policy of its own; the only minted",
    "tokens above are the ContractsLibrary Settings and Smart Wallet NFTs.",
    "The wallet's spender script pins any payout to the VestPay script",
    "credential to a datum with the VestPayDatum shape, so the treasury can",
    "only fund well-formed schedules.",
    "",
    "## Demo wallets (testnet only)",
    "",
    "| Role | Address |",
    "|---|---|",
    `| Ops wallet (employer / locker / guardian / treasury admin+member) | \`${s.ops?.address ?? ""}\` |`,
    `| Beneficiary wallet (worker) | \`${s.beneficiary?.address ?? ""}\` |`,
    "",
    "## Demo transactions",
    "",
    "| Step | Transaction (Cardanoscan preprod) | Block height | Mirror |",
    "|---|---|---|---|",
    txRow("Ops fund split (collateral/seed UTxOs)", s.splitTx),
    txRow("Beneficiary funding (50 tADA)", s.beneficiaryFundingTx),
    txRow("Reference script deployment (CIP-33)", s.referenceScript?.tx),
    txRow("Treasury Settings launch", s.treasury?.settings?.tx),
    txRow("Treasury Smart Wallet mint", s.treasury?.wallet?.tx),
    txRow("Treasury deposit (500 tADA)", s.treasury?.depositTx),
    txRow("Fund schedule from treasury (one tx, 100 tADA)", s.treasury?.fundScheduleTx),
    txRow("Beneficiary partial withdraw #1", sched?.withdraw1?.tx),
    txRow("Guardian pause", sched?.pause?.tx),
    txRow("Guardian resume", sched?.resume?.tx),
    txRow("Beneficiary withdraw #2 (after resume)", sched?.withdraw2?.tx),
    txRow("Direct schedule lock (10 tADA, non-treasury)", direct?.lockTx),
    txRow("Direct schedule withdraw", direct?.withdraw?.tx),
    "",
    "## Treasury-funded schedule",
    "",
  ];
  if (sched) {
    lines.push(
      "| Field | Value |",
      "|---|---|",
      `| Total | ${ada(sched.datum.totalLovelace)} tADA |`,
      `| Start (POSIX ms) | ${sched.datum.startTime} |`,
      `| End (POSIX ms) | ${sched.datum.endTime} |`,
      `| Recovery (POSIX ms) | ${sched.datum.recoveryTime} |`,
      `| Beneficiary key hash | \`${sched.datum.beneficiaryHash}\` |`,
      `| Locker key hash | \`${sched.datum.lockerHash}\` |`,
      `| Guardian key hash | \`${sched.datum.guardianHash}\` |`,
      `| Lock UTxO | \`${sched.lockUtxo}\` |`,
      ...(sched.withdraw1
        ? [
            `| Withdraw #1 | vested ${ada(sched.withdraw1.vestedLovelace)} tADA; continuation \`${sched.withdraw1.continuationUtxo}\` holding ${ada(sched.withdraw1.continuationLovelace)} tADA; beneficiary received ${ada(sched.withdraw1.beneficiaryDeltaLovelace)} tADA (vested minus fee) |`,
          ]
        : []),
      ...(sched.pause
        ? [`| Pause | continuation \`${sched.pause.utxo}\` with datum \`paused=true\`, value unchanged (${ada(sched.pause.lovelace)} tADA) |`]
        : []),
      ...(sched.withdraw2
        ? [
            `| Withdraw #2 | vested ${ada(sched.withdraw2.vestedLovelace)} tADA cumulative; continuation \`${sched.withdraw2.continuationUtxo}\` holding ${ada(sched.withdraw2.continuationLovelace)} tADA; beneficiary received ${ada(sched.withdraw2.beneficiaryDeltaLovelace)} tADA |`,
          ]
        : []),
      "",
    );
  }
  if (sched?.pausedClaim) {
    lines.push(
      "### Claim attempts while paused (rejected locally, nothing submitted)",
      "",
      `Checked at ${sched.pausedClaim.checkedAt}. The off-chain builder refuses`,
      "to build a Claim for a paused schedule:",
      "",
      "```",
      sched.pausedClaim.builderError,
      "```",
      "",
      "A hand-built Claim transaction against the paused UTxO also fails",
      "script evaluation during transaction building, so it cannot be",
      "submitted:",
      "",
      "```",
      sched.pausedClaim.manualBuildError,
      "```",
      "",
    );
  }
  if (direct) {
    lines.push(
      "## Direct schedule (non-treasury path)",
      "",
      "| Field | Value |",
      "|---|---|",
      `| Total | ${ada(direct.datum.totalLovelace)} tADA |`,
      `| Start / end / recovery (POSIX ms) | ${direct.datum.startTime} / ${direct.datum.endTime} / ${direct.datum.recoveryTime} |`,
      `| Lock UTxO | \`${direct.lockUtxo}\` |`,
      ...(direct.withdraw
        ? [
            `| Withdraw | continuation \`${direct.withdraw.continuationUtxo}\` holding ${ada(direct.withdraw.continuationLovelace)} tADA; beneficiary received ${ada(direct.withdraw.beneficiaryDeltaLovelace)} tADA |`,
          ]
        : []),
      "",
    );
  }
  if (s.finalBalances) {
    lines.push(
      "## Final balances (at end of demo run)",
      "",
      "| Wallet / UTxO | tADA |",
      "|---|---|",
      ...Object.entries(s.finalBalances).map(([k, v]) => `| ${k} | ${ada(v)} |`),
      "",
    );
  }
  lines.push(
    "## Reproduce",
    "",
    "Prerequisites: Node.js 20+, an ops test wallet funded from the",
    "[preprod faucet](https://docs.cardano.org/cardano-testnets/tools/faucet)",
    "(10,000 tADA per request). The provider defaults to keyless Koios",
    "preprod; `KOIOS_API_KEY` is optional.",
    "",
    "```bash",
    "cd off-chain",
    "npm install",
    "npm run build            # bundles blueprint/plutus.json and compiles",
    "OPS_WALLET_FILE=~/workspace/cardano-devx/ops-wallet.txt \\",
    "  npx tsx scripts/preprod/deploy.ts",
    "npx tsx scripts/preprod/verify.ts",
    "```",
    "",
    "The deploy script is resumable: confirmed steps are recorded in",
    "`off-chain/scripts/preprod/state.json` (public chain data only) and",
    "skipped on re-runs. It regenerates this file from that state.",
    "The beneficiary test wallet mnemonic is generated on first run at",
    "`BENEFICIARY_WALLET_FILE` (default",
    "`~/workspace/cardano-devx/ops-wallet-beneficiary.txt`, mode 600) and",
    "funded with 50 tADA from the ops wallet.",
    "",
    "## Notes",
    "",
    "- Withdraw/pause transactions use the deployed CIP-33 reference script",
    "  where the build accepts it; the exact script input used per",
    "  transaction is recorded in `state.json`.",
    "- The anti-double-withdraw rule is enforced on-chain by the",
    "  continuation-remainder predicate: each Claim continuation holds at",
    "  least `total - vested(validFrom)`, which the demo verifies after",
    "  every withdraw.",
    "- Pause never moves funds: the pause continuation holds the full",
    "  input value with only the `paused` flag changed.",
    "",
  );
  writeFileSync(join(REPO_ROOT, "DEPLOYMENT.md"), lines.join("\n"));
  log("Wrote DEPLOYMENT.md");
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const scriptHash = vestpayScriptHash();
  scriptAddress = vestpayScriptAddress(0);
  assert(scriptHash === EXPECTED_SCRIPT_HASH, `script hash ${scriptHash} != expected`);
  assert(scriptAddress === EXPECTED_SCRIPT_ADDRESS, `script address ${scriptAddress} != expected`);
  state.vestpay = { scriptHash, scriptAddress };
  log(`VestPay script ${scriptHash} at ${scriptAddress}`);

  ops = await loadWalletFile(ctx.provider, opsWalletFile(), EXPECTED_OPS_ADDRESS);
  state.ops = { address: ops.address, keyHash: ops.keyHash };
  beneficiary = await loadOrCreateBeneficiaryWallet(ctx.provider);
  state.beneficiary = { address: beneficiary.address, keyHash: beneficiary.keyHash };
  saveState(state);
  log(`Ops wallet: ${ops.address} (key hash ${ops.keyHash})`);
  log(`Beneficiary wallet: ${beneficiary.address} (key hash ${beneficiary.keyHash})`);
  log(`Ops balance: ${await balanceOf(ctx.provider, ops.address)} lovelace`);

  await stepSplitAndFundBeneficiary();
  await stepReferenceScript();
  const { settingsUtxo, settingsPolicy } = await stepTreasurySettings();
  const { walletUtxo, wallet } = await stepTreasuryWallet(settingsPolicy);
  const fundedWalletUtxo = await stepTreasuryDeposit(wallet, walletUtxo);
  await stepFundScheduleFromTreasury(wallet, fundedWalletUtxo, settingsUtxo);
  await doWithdraw("withdraw1");
  await stepPause();
  await stepPausedClaimAttempt();
  await stepResume();

  // Withdraw #2 must show a smaller remainder than withdraw #1 left.
  // (Only asserted when withdraw2 runs in this process; on a resume run
  // the current UTxO already IS the withdraw2 continuation.)
  const withdraw2AlreadyDone = !!state.schedule?.withdraw2;
  const beforeW2 = await currentSchedule();
  await doWithdraw("withdraw2");
  if (!withdraw2AlreadyDone && state.schedule?.withdraw1 && state.schedule?.withdraw2) {
    assert(
      BigInt(state.schedule.withdraw2.continuationLovelace) <
        BigInt(state.schedule.withdraw1.continuationLovelace),
      "withdraw2 remainder must be smaller than withdraw1 remainder",
    );
    assert(
      BigInt(state.schedule.withdraw2.continuationLovelace) < lovelaceOf(beforeW2.utxo),
      "withdraw2 remainder must decrease",
    );
  }

  await stepDirectSchedule();

  // Final read-back: reference script still unspent, balances.
  if (state.referenceScript) {
    const opsUtxos = await ctx.provider.fetchAddressUTxOs(ops.address);
    const stillThere = opsUtxos.some(
      (u) =>
        u.input.txHash === state.referenceScript!.tx.txHash &&
        u.input.outputIndex === state.referenceScript!.outputIndex &&
        u.output.scriptHash === EXPECTED_SCRIPT_HASH,
    );
    assert(stillThere, "reference script UTxO was spent during the demo");
    log("Reference script UTxO still unspent at ops address");
  }

  const scheduleNow = await currentSchedule();
  const walletNow = await waitFor("wallet UTxO", async () => {
    const w = state.treasury!.wallet!;
    const utxos = await ctx.provider.fetchAddressUTxOs(w.address);
    return utxos.find((u) =>
      u.output.amount.some((a) => a.unit === w.policyId + w.tokenName),
    );
  });
  const directNow = state.directSchedule
    ? await findSchedule(ctx.provider, scriptAddress, state.directSchedule.datum)
    : undefined;
  state.finalBalances = {
    "Ops wallet": (await balanceOf(ctx.provider, ops.address)).toString(),
    "Beneficiary wallet": (await balanceOf(ctx.provider, beneficiary.address)).toString(),
    "Treasury smart wallet": lovelaceOf(walletNow).toString(),
    [`Treasury-funded schedule remainder (${outRef(scheduleNow.utxo)})`]:
      lovelaceOf(scheduleNow.utxo).toString(),
    ...(directNow
      ? {
          [`Direct schedule remainder (${outRef(directNow.utxo)})`]:
            lovelaceOf(directNow.utxo).toString(),
        }
      : {}),
  };
  saveState(state);
  writeDeploymentDoc();
  log("Preprod deployment + demo sequence complete.");
  log(`Final balances: ${JSON.stringify(state.finalBalances)}`);
}

main().catch((err) => {
  saveState(state);
  console.error(`DEPLOY FAILED: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exit(1);
});
