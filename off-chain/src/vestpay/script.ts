// Loading the VestPay validator from the bundled CIP-57 blueprint.
//
// The blueprint is the on-chain -> off-chain contract: on-chain `build`
// writes ../blueprint/plutus.json, scripts/bundle-blueprint.mjs inlines it
// into src/blueprint.generated.ts before every build/test/start. The file
// may be absent before the first on-chain build; script-loading functions
// then throw a clear "run just build first" error, while the pure
// encoding/math modules stay importable (golden rule: degrade gracefully).

import {
  applyCborEncoding,
  resolveScriptHash,
  serializePlutusScript,
  type PlutusScript,
} from "@meshsdk/core";

import { bundledBlueprint } from "../blueprint.generated.js";
import type { Credential } from "./datum.js";

/** Plutus language version the VestPay validator is compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`.
 * Only the fields this library reads are named; index signatures tolerate
 * the many other fields a real plutus.json carries.
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

const NO_BLUEPRINT_ERROR =
  "VestPay blueprint not found: blueprint/plutus.json is missing. " +
  "Run `just build` first (the on-chain build writes the blueprint), " +
  "then rebuild the off-chain component.";

/**
 * Find the VestPay spend validator's compiled code in a blueprint: the
 * entry whose title matches /vestpay/ and ends in `.spend`
 * (e.g. "vestpay.vestpay.spend"); falls back to any /vestpay/ entry.
 */
export function findVestPayValidator(blueprint: Blueprint): string {
  const candidates = blueprint.validators.filter((v) => /vestpay/i.test(v.title));
  const spend = candidates.find((v) => v.title.endsWith(".spend"));
  const validator = spend ?? candidates[0];
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `VestPay spend validator not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

/**
 * The VestPay Plutus V3 script (double-CBOR-encoded for Mesh), from the
 * bundled blueprint unless one is passed explicitly. The validator takes
 * no parameters, so this script is the whole deployment.
 */
export function vestpayScript(blueprint: Blueprint | null = bundledBlueprint): PlutusScript {
  if (blueprint === null) throw new Error(NO_BLUEPRINT_ERROR);
  return {
    code: applyCborEncoding(findVestPayValidator(blueprint)),
    version: LANGUAGE_VERSION,
  };
}

/** Script hash (56 hex) of the VestPay validator — its payment credential. */
export function vestpayScriptHash(script: PlutusScript = vestpayScript()): string {
  return resolveScriptHash(script.code, script.version);
}

/** The VestPay script credential, e.g. for treasury datum-check rules. */
export function vestpayCredential(script: PlutusScript = vestpayScript()): Credential {
  return { kind: "script", hash: vestpayScriptHash(script) };
}

/** Bech32 enterprise address of the VestPay script (0 = test networks). */
export function vestpayScriptAddress(
  networkId = 0,
  script: PlutusScript = vestpayScript(),
): string {
  return serializePlutusScript(script, undefined, networkId).address;
}
