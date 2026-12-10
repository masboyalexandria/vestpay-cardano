import { useEffect, useMemo, useRef, useState } from "react";

import { formatAda, formatTime, parseAdaToLovelace } from "../format";
import { assertValidVestPayDatum, type VestPayDatum } from "../vestpay/datum";
import {
  createSchedule,
  credentialFromAddress,
  describeTxError,
  type ConnectedWallet,
} from "../wallet";

interface CreateFormProps {
  connected: ConnectedWallet | null;
  balance: bigint | null;
  onSubmitted: (txHash: string, label: string) => void;
}

const MIN_SCHEDULE_LOVELACE = 2_000_000n; // 2 tADA: min-UTxO floor + headroom

const DURATION_PRESETS: { label: string; ms: number }[] = [
  { label: "10 minutes", ms: 10 * 60_000 },
  { label: "1 hour", ms: 60 * 60_000 },
  { label: "1 day", ms: 24 * 60 * 60_000 },
  { label: "7 days", ms: 7 * 24 * 60 * 60_000 },
  { label: "30 days", ms: 30 * 24 * 60 * 60_000 },
];

const RECOVERY_PRESETS: { label: string; ms: number }[] = [
  { label: "1 day after end", ms: 24 * 60 * 60_000 },
  { label: "7 days after end", ms: 7 * 24 * 60 * 60_000 },
  { label: "30 days after end", ms: 30 * 24 * 60 * 60_000 },
];

export function CreateForm({ connected, balance, onSubmitted }: CreateFormProps) {
  const [beneficiary, setBeneficiary] = useState("");
  const [amountAda, setAmountAda] = useState("5");
  const [durationMs, setDurationMs] = useState(DURATION_PRESETS[1]!.ms);
  const [customMinutes, setCustomMinutes] = useState("");
  const [recoveryMs, setRecoveryMs] = useState(RECOVERY_PRESETS[1]!.ms);
  const [customRecoveryHours, setCustomRecoveryHours] = useState("");
  const [guardian, setGuardian] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Default the beneficiary to the connected wallet (editable). The
  // auto-filled value follows wallet changes (forget/recreate, switching
  // wallets); an address the user typed manually is kept.
  const autoBeneficiaryRef = useRef<string>("");
  useEffect(() => {
    setBeneficiary((prev) => {
      if (!connected) {
        return prev === autoBeneficiaryRef.current ? "" : prev;
      }
      if (prev === "" || prev === autoBeneficiaryRef.current) {
        autoBeneficiaryRef.current = connected.changeAddress;
        return connected.changeAddress;
      }
      return prev;
    });
  }, [connected]);

  const effectiveDurationMs = useMemo(() => {
    const custom = Number(customMinutes);
    return customMinutes.trim() && Number.isFinite(custom) && custom > 0
      ? Math.round(custom * 60_000)
      : durationMs;
  }, [customMinutes, durationMs]);

  const effectiveRecoveryMs = useMemo(() => {
    const custom = Number(customRecoveryHours);
    return customRecoveryHours.trim() && Number.isFinite(custom) && custom > 0
      ? Math.round(custom * 3_600_000)
      : recoveryMs;
  }, [customRecoveryHours, recoveryMs]);

  const preview = useMemo(() => {
    const now = Date.now();
    return {
      start: now,
      end: now + effectiveDurationMs,
      recovery: now + effectiveDurationMs + effectiveRecoveryMs,
    };
  }, [effectiveDurationMs, effectiveRecoveryMs]);

  const amountLovelace = parseAdaToLovelace(amountAda);
  const insufficient =
    connected !== null &&
    balance !== null &&
    amountLovelace !== null &&
    balance < amountLovelace + 500_000n;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!connected) return;
    setError(null);

    const lovelace = parseAdaToLovelace(amountAda);
    if (lovelace === null) {
      setError("Enter a valid ADA amount (up to 6 decimal places).");
      return;
    }
    if (lovelace < MIN_SCHEDULE_LOVELACE) {
      setError(`Minimum schedule is ${formatAda(MIN_SCHEDULE_LOVELACE)} tADA (min-UTxO floor plus headroom).`);
      return;
    }
    if (effectiveDurationMs < 60_000) {
      setError("Duration must be at least 1 minute.");
      return;
    }
    if (effectiveRecoveryMs < 60_000) {
      setError("Recovery delay must be at least 1 minute after the end.");
      return;
    }

    let datum: VestPayDatum;
    try {
      const now = Date.now();
      datum = {
        vesting: {
          beneficiary: credentialFromAddress(beneficiary || connected.changeAddress),
          locker: { kind: "key", hash: connected.keyHash },
          vesting: [{ policyId: "", assetName: "", total: lovelace }],
          startTime: now,
          endTime: now + effectiveDurationMs,
          recoveryTime: now + effectiveDurationMs + effectiveRecoveryMs,
        },
        guardian: guardian.trim()
          ? credentialFromAddress(guardian)
          : { kind: "key", hash: connected.keyHash },
        paused: false,
      };
      assertValidVestPayDatum(datum);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return;
    }

    setBusy(true);
    try {
      const txHash = await createSchedule(connected, datum);
      onSubmitted(txHash, `Create schedule · ${formatAda(lovelace)} tADA`);
    } catch (err) {
      setError(describeTxError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card">
      <h2>Create a vesting schedule</h2>
      <p className="muted">
        Lock tADA into a schedule that vests linearly to the beneficiary. The beneficiary can
        withdraw the vested portion at any time; you (the locker) can only recover what is left
        after the recovery time.
      </p>

      <form onSubmit={submit} className="form">
        <label className="field">
          <span>Beneficiary address</span>
          <input
            type="text"
            value={beneficiary}
            onChange={(e) => setBeneficiary(e.target.value)}
            placeholder="addr_test1…"
            disabled={!connected || busy}
            spellCheck={false}
          />
          <span className="field-hint">Who receives the vested funds. Defaults to your wallet.</span>
        </label>

        <label className="field">
          <span>Amount (tADA)</span>
          <input
            type="text"
            inputMode="decimal"
            value={amountAda}
            onChange={(e) => setAmountAda(e.target.value)}
            disabled={!connected || busy}
          />
          <span className="field-hint">
            Minimum {formatAda(MIN_SCHEDULE_LOVELACE)} tADA.
            {balance !== null && connected ? ` Wallet balance: ${formatAda(balance)} tADA.` : ""}
          </span>
        </label>

        <div className="field">
          <span>Vesting duration</span>
          <div className="preset-row" role="group" aria-label="Vesting duration">
            {DURATION_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                className={`chip ${!customMinutes && durationMs === preset.ms ? "chip-active" : ""}`}
                onClick={() => {
                  setDurationMs(preset.ms);
                  setCustomMinutes("");
                }}
                disabled={!connected || busy}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <label className="inline-field">
            Custom minutes
            <input
              type="number"
              min={1}
              value={customMinutes}
              onChange={(e) => setCustomMinutes(e.target.value)}
              placeholder="e.g. 45"
              disabled={!connected || busy}
            />
          </label>
          <span className="field-hint">Vesting starts immediately and runs linearly to the end.</span>
        </div>

        <div className="field">
          <span>Recovery delay</span>
          <div className="preset-row" role="group" aria-label="Recovery delay">
            {RECOVERY_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                className={`chip ${!customRecoveryHours && recoveryMs === preset.ms ? "chip-active" : ""}`}
                onClick={() => {
                  setRecoveryMs(preset.ms);
                  setCustomRecoveryHours("");
                }}
                disabled={!connected || busy}
              >
                {preset.label}
              </button>
            ))}
          </div>
          <label className="inline-field">
            Custom hours after end
            <input
              type="number"
              min={0.1}
              step="any"
              value={customRecoveryHours}
              onChange={(e) => setCustomRecoveryHours(e.target.value)}
              placeholder="e.g. 2"
              disabled={!connected || busy}
            />
          </label>
          <span className="field-hint">
            After the recovery time, the locker may reclaim whatever the beneficiary has not
            withdrawn.
          </span>
        </div>

        <button
          type="button"
          className="btn btn-ghost btn-small advanced-toggle"
          onClick={() => setShowAdvanced((v) => !v)}
        >
          {showAdvanced ? "Hide advanced" : "Advanced: guardian"}
        </button>
        {showAdvanced ? (
          <label className="field">
            <span>Guardian address (optional)</span>
            <input
              type="text"
              value={guardian}
              onChange={(e) => setGuardian(e.target.value)}
              placeholder="Defaults to your wallet"
              disabled={!connected || busy}
              spellCheck={false}
            />
            <span className="field-hint">
              The guardian can pause/resume claims in an emergency but can never move funds.
            </span>
          </label>
        ) : null}

        <div className="preview-box">
          <div>
            <span className="meta-label">Starts</span>
            <span>{formatTime(preview.start)} (now)</span>
          </div>
          <div>
            <span className="meta-label">Fully vested</span>
            <span>{formatTime(preview.end)}</span>
          </div>
          <div>
            <span className="meta-label">Recovery opens</span>
            <span>{formatTime(preview.recovery)}</span>
          </div>
        </div>

        {insufficient ? (
          <p className="warning" role="note">
            Your balance looks too low for this amount plus fees (~0.5 tADA headroom). Top up from
            the faucet first.
          </p>
        ) : null}
        {error ? (
          <p className="error" role="alert">
            {error}
          </p>
        ) : null}

        <button type="submit" className="btn btn-primary" disabled={!connected || busy}>
          {busy ? "Building & submitting…" : connected ? "Create schedule" : "Connect a wallet first"}
        </button>
      </form>
    </section>
  );
}
