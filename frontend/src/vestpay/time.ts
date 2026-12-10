// Chain-time derivation for transaction validity bounds.
//
// A transaction's validity lower bound must not land in a future slot
// or the ledger refuses it (OutsideValidityInterval). The browser's
// local clock can run ahead of chain time, so deriving validFrom from
// Date.now() is unsafe. Instead, derive it from the latest block's
// time reported by the provider: block time is always at or behind
// the current chain slot, so local clock skew cannot push validity
// into the future. Vesting math uses the same validFrom, so a
// slightly older bound only ever claims slightly less — always
// validator-safe.

/** Buffer subtracted from local time when no block time is available. */
export const VALID_FROM_FALLBACK_BUFFER_MS = 120_000;

/**
 * Chain "now" in POSIX ms from a provider block time (unix seconds,
 * as BlockInfo.time reports on Koios and Blockfrost). Falls back to
 * local time minus a buffer when the block time is missing or
 * implausible (e.g. a millisecond-scale value from a misbehaving
 * provider).
 */
export function deriveChainNowMs(
  blockTimeSec: number | null | undefined,
  nowMs: number,
): number {
  if (
    typeof blockTimeSec === "number" &&
    Number.isFinite(blockTimeSec) &&
    blockTimeSec > 0 &&
    // Seconds-scale sanity bound (year 2286); rejects ms-scale values.
    blockTimeSec < 10_000_000_000
  ) {
    return blockTimeSec * 1000;
  }
  return nowMs - VALID_FROM_FALLBACK_BUFFER_MS;
}

/** Slot-aligned validity lower bound derived from chain time. */
export function deriveValidFrom(
  blockTimeSec: number | null | undefined,
  nowMs: number,
  slotStart: (timeMs: number) => number,
): number {
  return slotStart(deriveChainNowMs(blockTimeSec, nowMs));
}
