// Display formatting helpers (pure).

const LOVELACE_PER_ADA = 1_000_000n;

/** Lovelace -> "12.345678" style ADA string (trailing zeros trimmed). */
export function formatAda(lovelace: bigint, maxDecimals = 6): string {
  const negative = lovelace < 0n;
  const abs = negative ? -lovelace : lovelace;
  const whole = abs / LOVELACE_PER_ADA;
  const frac = (abs % LOVELACE_PER_ADA).toString().padStart(6, "0").slice(0, maxDecimals);
  const trimmed = frac.replace(/0+$/, "");
  const body = trimmed ? `${whole}.${trimmed}` : whole.toString();
  return negative ? `-${body}` : body;
}

/** Parse a user-entered ADA amount into lovelace; null when invalid. */
export function parseAdaToLovelace(input: string): bigint | null {
  const trimmed = input.trim();
  if (!/^\d+(\.\d{1,6})?$/.test(trimmed)) return null;
  const [whole, frac = ""] = trimmed.split(".");
  return BigInt(whole!) * LOVELACE_PER_ADA + BigInt(frac.padEnd(6, "0") || "0");
}

/** Shorten a long identifier for display: "addr_test1wp…dfsx2l". */
export function shorten(value: string, head = 12, tail = 6): string {
  if (value.length <= head + tail + 1) return value;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}

/** "10 Dec 2026, 19:05" in the viewer's locale. */
export function formatTime(ms: number): string {
  return new Date(ms).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

/** Compact relative countdown: "in 3d 4h", "in 12m 05s", "ended". */
export function formatCountdown(targetMs: number, now: number): string {
  const diff = targetMs - now;
  if (diff <= 0) return "passed";
  const seconds = Math.floor(diff / 1000);
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  if (days > 0) return `in ${days}d ${hours}h`;
  if (hours > 0) return `in ${hours}h ${minutes}m`;
  if (minutes > 0) return `in ${minutes}m ${secs.toString().padStart(2, "0")}s`;
  return `in ${secs}s`;
}

/** Human duration label for a millisecond span. */
export function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = minutes / 60;
  if (hours < 48) return `${Number.isInteger(hours) ? hours : hours.toFixed(1)} hours`;
  const days = hours / 24;
  return `${Number.isInteger(days) ? days : days.toFixed(1)} days`;
}
