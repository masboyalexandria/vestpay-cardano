import {
  pubKeyAddress,
  resolveScriptHash,
  serializeAddressObj,
  serializeData,
  type PartEntry,
  type UTxO,
} from "@meshsdk/core";
import {
  dataCheckProblem,
  vestingScript,
  walletSpendRedeemer,
} from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { vestPayDatumToData, type VestPayDatum } from "../vestpay/datum.js";
import {
  computeWalletChange,
  freezeTreasury,
  fundScheduleFromWallet,
  launchSettings,
  mintWallet,
  payThenLock,
  treasuryFreezeScript,
  unfreezeTreasury,
  vestpayDatumCheck,
  type TreasuryConfig,
} from "./builders.js";

// Pure tests: no blueprint (VestPay credential injected), no network.

const MEMBER = "ab".repeat(28);
const GUARDIAN = "12".repeat(28);
const BENEFICIARY = "34".repeat(28);
const VESTPAY_HASH = "56".repeat(28);
const KEY_ADDRESS = serializeAddressObj(pubKeyAddress(MEMBER), 0);

const config: TreasuryConfig = {
  members: [MEMBER],
  threshold: 1,
  admin: { kind: "key", hash: GUARDIAN },
};

const seedUtxo: UTxO = {
  input: { txHash: "aa".repeat(32), outputIndex: 0 },
  output: {
    address: KEY_ADDRESS,
    amount: [{ unit: "lovelace", quantity: "5000000" }],
  },
};

const vestpayDatum: VestPayDatum = {
  vesting: {
    beneficiary: { kind: "key", hash: BENEFICIARY },
    locker: { kind: "key", hash: MEMBER },
    vesting: [{ policyId: "", assetName: "", total: 10_000_000n }],
    startTime: 1000,
    endTime: 2000,
    recoveryTime: 3000,
  },
  guardian: { kind: "key", hash: GUARDIAN },
  paused: false,
};

type AnyPart = Record<string, any>;
function flatten(parts: PartEntry[]): AnyPart[] {
  return (parts as unknown[]).flat(9).filter(Boolean) as AnyPart[];
}
function outputs(parts: PartEntry[]): AnyPart[] {
  return flatten(parts).filter((p) => p.kind === "output");
}

function setupWallet() {
  const settings = launchSettings({ seedUtxo, config });
  const wallet = mintWallet({
    seedUtxo: { ...seedUtxo, input: { txHash: "bb".repeat(32), outputIndex: 1 } },
    settingsPolicy: settings.settingsPolicy,
    config,
    vestpayCredential: { kind: "script", hash: VESTPAY_HASH },
  });
  const nftUnit = wallet.walletHash + wallet.walletTokenName;
  const walletUtxo: UTxO = {
    input: { txHash: "cc".repeat(32), outputIndex: 0 },
    output: {
      address: wallet.address,
      amount: [
        { unit: "lovelace", quantity: "50000000" },
        { unit: nftUnit, quantity: "1" },
      ],
    },
  };
  const settingsUtxo: UTxO = {
    input: { txHash: "dd".repeat(32), outputIndex: 0 },
    output: {
      address: wallet.address,
      amount: [{ unit: "lovelace", quantity: "2000000" }],
    },
  };
  return { settings, wallet, walletUtxo, settingsUtxo, nftUnit };
}

describe("vestpayDatumCheck", () => {
  it("pins Constr 0 with 3 fields and is satisfiable", () => {
    const check = vestpayDatumCheck();
    expect(check.kind).toBe("constr");
    if (check.kind !== "constr") throw new Error("unreachable");
    expect(check.index).toBe(0);
    expect(check.fields).toHaveLength(3);
    const vesting = check.fields[0]!;
    expect(vesting.kind).toBe("constr");
    if (vesting.kind === "constr") {
      expect(vesting.index).toBe(0);
      expect(vesting.fields).toHaveLength(6);
    }
    expect(dataCheckProblem(check)).toBeNull();
  });
});

describe("launchSettings + mintWallet", () => {
  it("launches settings with a 56-hex policy and mint parts", () => {
    const { settings } = setupWallet();
    expect(settings.settingsPolicy).toMatch(/^[0-9a-f]{56}$/);
    expect(flatten(settings.parts).some((p) => p.kind === "mint")).toBe(true);
  });

  it("mints the wallet with the recipient_datum_check spender registered", () => {
    const { wallet } = setupWallet();
    expect(wallet.walletHash).toMatch(/^[0-9a-f]{56}$/);
    expect(wallet.address.startsWith("addr_test")).toBe(true);
    const spenderHash = resolveScriptHash(
      wallet.spenderScript.code,
      wallet.spenderScript.version,
    );
    expect(wallet.datum.spenders).toEqual([{ scriptHash: spenderHash, data: 0 }]);
    const parts = flatten(wallet.parts);
    expect(parts.some((p) => p.kind === "mint")).toBe(true);
    // Spender script is published (stake registration certificate).
    expect(
      parts.some(
        (p) => p.kind === "certificate" && p.certificate.type === "STAKE_REGISTRATION",
      ),
    ).toBe(true);
    const [out] = outputs(wallet.parts);
    expect(out.output.address).toBe(wallet.address);
    expect(out.output.amount.multiasset[wallet.walletHash][wallet.walletTokenName]).toBe("1");
  });
});

describe("fundScheduleFromWallet (one transaction)", () => {
  it("wallet Spend + VestPay lock output + NFT continuation + settings ref input", () => {
    const { wallet, walletUtxo, settingsUtxo, nftUnit } = setupWallet();
    const parts = fundScheduleFromWallet({
      script: wallet.script,
      walletUtxo,
      settingsUtxo,
      walletDatum: wallet.datum,
      vestpayDatum,
      signers: [MEMBER],
      spenderScripts: [wallet.spenderScript],
      vestpayScript: vestingScript(),
    });
    const flat = flatten(parts);
    // Settings reference input + member guard + spender withdraw-0.
    expect(flat.some((p) => p.kind === "referenceInput")).toBe(true);
    expect(flat.some((p) => p.kind === "guard" && p.credential.value === MEMBER)).toBe(true);
    expect(flat.some((p) => p.kind === "withdrawal")).toBe(true);
    // Wallet spend with the Spend redeemer.
    const spendPart = flat.find((p) => p.kind === "spend")!;
    expect(spendPart.witness.redeemer.data.hex).toBe(
      serializeData(walletSpendRedeemer()),
    );
    const [lockOut, walletOut] = outputs(parts);
    // Payout output is the VestPay lock: 10M lovelace + inline datum.
    expect(lockOut.output.amount.coin).toBe("10000000");
    expect(lockOut.output.plutus_data.value.hex).toBe(
      serializeData(vestPayDatumToData(vestpayDatum)),
    );
    // Wallet continuation: 50M - 10M lovelace, NFT preserved.
    expect(walletOut.output.address).toBe(wallet.address);
    expect(walletOut.output.amount.coin).toBe("40000000");
    expect(
      walletOut.output.amount.multiasset[wallet.walletHash][wallet.walletTokenName],
    ).toBe("1");
    expect(nftUnit).toBe(wallet.walletHash + wallet.walletTokenName);
  });

  it("computeWalletChange throws when the wallet cannot cover the payout", () => {
    const { walletUtxo } = setupWallet();
    expect(() =>
      computeWalletChange(walletUtxo, [{ unit: "lovelace", quantity: "60000000" }]),
    ).toThrow(/cannot fund/);
  });

  it("payThenLock fallback returns a stock spend plus a lock", () => {
    const { wallet, walletUtxo, settingsUtxo } = setupWallet();
    const { payParts, lockParts } = payThenLock({
      script: wallet.script,
      walletUtxo,
      settingsUtxo,
      walletDatum: wallet.datum,
      vestpayDatum,
      signers: [MEMBER],
      spenderScripts: [wallet.spenderScript],
      vestpayScript: vestingScript(),
      payerAddress: KEY_ADDRESS,
    });
    const payOuts = outputs(payParts);
    expect(payOuts.some((o) => o.output.address === KEY_ADDRESS)).toBe(true);
    const [lockOut] = outputs(lockParts);
    expect(lockOut.output.plutus_data.value.hex).toBe(
      serializeData(vestPayDatumToData(vestpayDatum)),
    );
  });
});

describe("freeze / unfreeze", () => {
  it("freeze adds the bound-1 limit spender; unfreeze removes it", () => {
    const { wallet, walletUtxo } = setupWallet();
    const frozen = freezeTreasury({
      script: wallet.script,
      walletUtxo,
      datum: wallet.datum,
      admin: config.admin,
    });
    const limitHash = resolveScriptHash(
      frozen.limitScript.code,
      frozen.limitScript.version,
    );
    expect(frozen.newDatum.spenders.map((s) => s.scriptHash)).toContain(limitHash);
    expect(frozen.newDatum.spenders).toHaveLength(wallet.datum.spenders.length + 1);
    expect(
      flatten(frozen.parts).some(
        (p) => p.kind === "certificate" && p.certificate.type === "STAKE_REGISTRATION",
      ),
    ).toBe(true);

    const unfrozen = unfreezeTreasury({
      script: wallet.script,
      walletUtxo,
      datum: frozen.newDatum,
      admin: config.admin,
    });
    expect(unfrozen.newDatum.spenders).toEqual(wallet.datum.spenders);
    expect(
      flatten(unfrozen.parts).some(
        (p) => p.kind === "certificate" && p.certificate.type === "STAKE_DEREGISTRATION",
      ),
    ).toBe(true);
  });

  it("freeze/unfreeze reject the wrong state", () => {
    const { wallet, walletUtxo } = setupWallet();
    expect(() =>
      unfreezeTreasury({
        script: wallet.script,
        walletUtxo,
        datum: wallet.datum,
        admin: config.admin,
      }),
    ).toThrow(/not frozen/);
    const frozen = freezeTreasury({
      script: wallet.script,
      walletUtxo,
      datum: wallet.datum,
      admin: config.admin,
    });
    expect(() =>
      freezeTreasury({
        script: wallet.script,
        walletUtxo,
        datum: frozen.newDatum,
        admin: config.admin,
      }),
    ).toThrow(/already frozen/);
  });

  it("freeze script is the bound-1 lovelace_spending_limit for this wallet", () => {
    const { wallet } = setupWallet();
    const script = treasuryFreezeScript({ walletHash: wallet.walletHash });
    expect(resolveScriptHash(script.code, script.version)).toMatch(/^[0-9a-f]{56}$/);
    // A different bound is a different script instance.
    expect(script.code).not.toBe(wallet.spenderScript.code);
  });
});
