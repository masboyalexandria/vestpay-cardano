import { vestingScript } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  findVestPayValidator,
  hasBundledBlueprint,
  vestpayScript,
  vestpayScriptAddress,
  vestpayScriptHash,
  type Blueprint,
} from "./script.js";

// The fake blueprint reuses a real compiled script as its compiledCode so
// address/hash derivation runs offline; the bundled-blueprint cases run
// only when ../blueprint/plutus.json exists at bundle time.

const fakeBlueprint: Blueprint = {
  validators: [
    { title: "vestpay.vestpay.else", compiledCode: "5900" },
    { title: "vestpay.vestpay.spend", compiledCode: vestingScript().code },
    { title: "other.thing.spend", compiledCode: "5900" },
  ],
};

describe("findVestPayValidator", () => {
  it("prefers the /vestpay/ spend entry", () => {
    expect(findVestPayValidator(fakeBlueprint)).toBe(vestingScript().code);
  });

  it("throws listing available validators when no vestpay entry exists", () => {
    expect(() =>
      findVestPayValidator({
        validators: [{ title: "other.thing.spend", compiledCode: "5900" }],
      }),
    ).toThrow(/not found in blueprint/);
  });
});

describe("vestpayScript", () => {
  it("throws a clear run-just-build-first error without a blueprint", () => {
    expect(() => vestpayScript(null)).toThrow(/just build/);
  });

  it("derives hash and testnet address from a blueprint", () => {
    const script = vestpayScript(fakeBlueprint);
    expect(vestpayScriptHash(script)).toMatch(/^[0-9a-f]{56}$/);
    expect(vestpayScriptAddress(0, script).startsWith("addr_test")).toBe(true);
  });

  it.runIf(hasBundledBlueprint())("loads the bundled blueprint validator", () => {
    expect(vestpayScriptHash()).toMatch(/^[0-9a-f]{56}$/);
    expect(vestpayScriptAddress(0).startsWith("addr_test")).toBe(true);
  });
});
