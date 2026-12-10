// Read-back verification for the VestPay preprod deployment.
//
// Loads scripts/preprod/state.json and checks every recorded claim
// against the live preprod chain through Koios (tx_info / tx_utxos /
// address UTxOs via the Mesh Koios provider):
//
//   - every recorded tx exists with the recorded block height
//   - the reference-script UTxO is unspent and carries the vestpay script
//   - the Settings and Smart Wallet NFTs exist at their addresses
//   - the treasury-funded schedule UTxO parses, is unpaused, and its
//     remainder is consistent with the recorded withdraws
//   - the direct schedule UTxO parses
//   - wallet balances are printed
//
// Usage:  npx tsx scripts/preprod/verify.ts
// Exits non-zero if any check fails. Read-only: submits nothing.

import { vestpayScriptAddress, vestpayScriptHash } from "../../src/vestpay/script.js";

import {
  ADA,
  balanceOf,
  EXPECTED_SCRIPT_ADDRESS,
  EXPECTED_SCRIPT_HASH,
  findSchedule,
  koiosAddressUtxos,
  koiosTip,
  koiosTxInfo,
  loadState,
  log,
  lovelaceOf,
  makeChainContext,
  outRef,
} from "./common.js";

let failures = 0;
function check(ok: boolean, label: string, detail = ""): void {
  if (ok) {
    log(`OK   ${label}${detail ? ` — ${detail}` : ""}`);
  } else {
    failures++;
    log(`FAIL ${label}${detail ? ` — ${detail}` : ""}`);
  }
}

async function main(): Promise<void> {
  const state = loadState();
  const ctx = makeChainContext();
  const tip = await koiosTip();
  log(`Preprod tip: block ${tip.block_height}, slot ${tip.abs_slot}`);

  check(vestpayScriptHash() === EXPECTED_SCRIPT_HASH, "script hash matches blueprint");
  check(vestpayScriptAddress(0) === EXPECTED_SCRIPT_ADDRESS, "script address matches");
  const scriptAddress = EXPECTED_SCRIPT_ADDRESS;

  // Every recorded tx confirmed at the recorded height.
  for (const tx of state.txs) {
    const info = await koiosTxInfo(tx.txHash);
    check(
      info?.block_height === tx.blockHeight,
      `tx ${tx.label}`,
      info
        ? `${tx.txHash} at block ${info.block_height} (recorded ${tx.blockHeight})`
        : `${tx.txHash} not found on Koios`,
    );
  }

  // Reference script: tx output carries the script; UTxO still unspent.
  if (state.referenceScript) {
    const ref = state.referenceScript;
    const koiosUtxos = await koiosAddressUtxos(state.ops!.address);
    const out = koiosUtxos.find(
      (o) => o.tx_hash === ref.tx.txHash && o.tx_index === ref.outputIndex,
    );
    check(
      out?.reference_script?.hash === EXPECTED_SCRIPT_HASH,
      "reference script hash in Koios extended address_utxos",
      `hash=${out?.reference_script?.hash ?? "none"}`,
    );
    const opsUtxos = await ctx.provider.fetchAddressUTxOs(state.ops!.address);
    const unspent = opsUtxos.some(
      (u) =>
        u.input.txHash === ref.tx.txHash &&
        u.input.outputIndex === ref.outputIndex &&
        u.output.scriptHash === EXPECTED_SCRIPT_HASH,
    );
    check(unspent, "reference script UTxO unspent at ops address", `${ref.tx.txHash}#${ref.outputIndex}`);
  } else {
    check(false, "reference script recorded in state");
  }

  // Treasury NFTs.
  const settings = state.treasury?.settings;
  if (settings) {
    const utxos = await ctx.provider.fetchAddressUTxOs(settings.utxo.address);
    check(
      utxos.some((u) =>
        u.output.amount.some((a) => a.unit === settings.policyId + settings.tokenName),
      ),
      "Settings NFT present",
      `policy ${settings.policyId}`,
    );
  } else {
    check(false, "settings recorded in state");
  }

  const wallet = state.treasury?.wallet;
  if (wallet) {
    const utxos = await ctx.provider.fetchAddressUTxOs(wallet.address);
    const walletUtxo = utxos.find((u) =>
      u.output.amount.some((a) => a.unit === wallet.policyId + wallet.tokenName),
    );
    check(!!walletUtxo, "Smart Wallet NFT present", `policy ${wallet.policyId}`);
    if (walletUtxo) {
      log(`     wallet UTxO ${outRef(walletUtxo)} holds ${lovelaceOf(walletUtxo)} lovelace`);
    }
  } else {
    check(false, "wallet recorded in state");
  }

  // Treasury-funded schedule.
  if (state.schedule) {
    const found = await findSchedule(ctx.provider, scriptAddress, state.schedule.datum);
    check(!!found, "treasury-funded schedule UTxO present");
    if (found) {
      check(found.datum.paused === false, "schedule is unpaused after demo");
      log(
        `     schedule ${outRef(found.utxo)} holds ${lovelaceOf(found.utxo)} lovelace ` +
          `(total ${state.schedule.datum.totalLovelace}, end ${state.schedule.datum.endTime})`,
      );
      if (state.schedule.withdraw2) {
        check(
          outRef(found.utxo) === state.schedule.withdraw2.continuationUtxo &&
            lovelaceOf(found.utxo).toString() === state.schedule.withdraw2.continuationLovelace,
          "schedule remainder matches withdraw2 continuation",
        );
      }
    }
    check(!!state.schedule.pausedClaim, "paused-claim rejection recorded");
  } else {
    check(false, "schedule recorded in state");
  }

  // Direct schedule.
  if (state.directSchedule) {
    const found = await findSchedule(
      ctx.provider,
      scriptAddress,
      state.directSchedule.datum,
    );
    check(!!found, "direct schedule UTxO present");
    if (found) {
      log(`     direct schedule ${outRef(found.utxo)} holds ${lovelaceOf(found.utxo)} lovelace`);
    }
  } else {
    check(false, "direct schedule recorded in state");
  }

  // Balances.
  if (state.ops) {
    log(`Ops balance: ${await balanceOf(ctx.provider, state.ops.address)} lovelace`);
  }
  if (state.beneficiary) {
    const b = await balanceOf(ctx.provider, state.beneficiary.address);
    log(`Beneficiary balance: ${b} lovelace`);
    check(b > 50n * ADA, "beneficiary balance grew beyond the 50 tADA funding");
  }

  if (failures > 0) {
    log(`Verification FAILED with ${failures} failing check(s)`);
    process.exit(1);
  }
  log("All preprod deployment checks passed.");
}

main().catch((err) => {
  console.error(`VERIFY FAILED: ${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exit(1);
});
