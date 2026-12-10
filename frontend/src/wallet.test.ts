import { describe, expect, it } from "vitest";

import { describeTxError } from "./wallet";

describe("describeTxError", () => {
  it("unwraps the cause chain behind a generic wrapper", () => {
    const ledger = new Error("OutsideValidityIntervalUTxO");
    const provider = new Error("submit failed", { cause: ledger });
    const wrapper = new Error(
      "the ledger refused the transaction, and no delivery of it by this object may have gone through",
      { cause: provider },
    );
    const text = describeTxError(wrapper);
    expect(text).toContain("ledger refused");
    expect(text).toContain("submit failed");
    expect(text).toContain("OutsideValidityIntervalUTxO");
  });

  it("includes the error code when present", () => {
    const err = Object.assign(new Error("collateral too small"), {
      code: "INSUFFICIENT_COLLATERAL",
    });
    expect(describeTxError(err)).toContain("[INSUFFICIENT_COLLATERAL]");
  });

  it("surfaces provider response data", () => {
    const err = Object.assign(new Error("Request failed with status code 400"), {
      response: { data: { message: "BadInputsUTxO" } },
    });
    expect(describeTxError(err)).toContain("BadInputsUTxO");
  });

  it("handles non-Error values", () => {
    expect(describeTxError("plain failure")).toBe("plain failure");
    expect(describeTxError(null)).toBe("Transaction failed");
  });

  it("truncates very long messages", () => {
    const err = new Error("x".repeat(2000));
    const text = describeTxError(err);
    expect(text.length).toBeLessThanOrEqual(500);
    expect(text.endsWith("…")).toBe(true);
  });
});
