import { useState } from "react";

import { txExplorerUrl } from "../config";
import { formatAda, formatCountdown, formatTime, shorten } from "../format";
import {
  adaClaimableNow,
  adaTotal,
  adaVestedAt,
  adaWithdrawn,
  type Credential,
} from "../vestpay/datum";
import {
  cancelSchedule,
  describeTxError,
  isMine,
  setSchedulePaused,
  withdrawSchedule,
  type ConnectedWallet,
  type Schedule,
} from "../wallet";
import { Copyable } from "./Copyable";

interface ScheduleCardProps {
  schedule: Schedule;
  connected: ConnectedWallet | null;
  now: number;
  onSubmitted: (txHash: string, label: string) => void;
}

function credentialLabel(credential: Credential): string {
  return credential.kind === "key" ? shorten(credential.hash, 8, 4) : `script ${shorten(credential.hash, 8, 4)}`;
}

export function ScheduleCard({ schedule, connected, now, onSubmitted }: ScheduleCardProps) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const { datum, lovelace } = schedule;
  const total = adaTotal(datum);
  const vested = adaVestedAt(datum, now);
  const withdrawn = adaWithdrawn(datum, lovelace);
  const claimable = adaClaimableNow(datum, lovelace, now);
  const progress = total > 0n ? Math.min(100, Number((vested * 10000n) / total) / 100) : 0;
  const fullyVested = now >= datum.vesting.endTime;
  const recoveryOpen = now > datum.vesting.recoveryTime;

  const mineBeneficiary = isMine(datum.vesting.beneficiary, connected);
  const mineGuardian = isMine(datum.guardian, connected);
  const mineLocker = isMine(datum.vesting.locker, connected);

  const otherAssets = datum.vesting.vesting.filter((a) => a.policyId !== "");

  async function run(
    label: string,
    action: (onStatus: (status: string) => void) => Promise<string>,
  ) {
    if (!connected) return;
    setBusyAction(label);
    setStatus(null);
    setError(null);
    try {
      const txHash = await action(setStatus);
      onSubmitted(txHash, label);
    } catch (err) {
      setError(describeTxError(err));
    } finally {
      setBusyAction(null);
      setStatus(null);
    }
  }

  const busy = busyAction !== null;

  return (
    <article className="card schedule-card">
      <div className="schedule-head">
        <div>
          <h3>{formatAda(total)} tADA schedule</h3>
          <Copyable value={schedule.ref} label="UTxO" href={txExplorerUrl(schedule.utxo.input.txHash)} head={10} tail={4} />
        </div>
        <div className="badge-row">
          {datum.paused ? <span className="badge badge-paused">Paused</span> : null}
          {fullyVested ? <span className="badge badge-done">Fully vested</span> : null}
          {mineBeneficiary ? <span className="badge badge-role">You are beneficiary</span> : null}
          {mineGuardian && !mineBeneficiary ? <span className="badge badge-role">You are guardian</span> : null}
          {mineLocker && !mineBeneficiary && !mineGuardian ? (
            <span className="badge badge-role">You are locker</span>
          ) : null}
        </div>
      </div>

      <div className="progress" aria-label={`${progress.toFixed(1)}% vested`}>
        <div className="progress-bar" style={{ width: `${progress}%` }} />
      </div>
      <div className="progress-labels">
        <span>{progress.toFixed(1)}% vested</span>
        <span>{fullyVested ? "Vesting complete" : `Ends ${formatCountdown(datum.vesting.endTime, now)}`}</span>
      </div>

      <dl className="stats">
        <div>
          <dt>Total</dt>
          <dd>{formatAda(total)} tADA</dd>
        </div>
        <div>
          <dt>Vested now</dt>
          <dd>{formatAda(vested)} tADA</dd>
        </div>
        <div>
          <dt>Withdrawn</dt>
          <dd>{formatAda(withdrawn)} tADA</dd>
        </div>
        <div>
          <dt>Claimable now</dt>
          <dd className="claimable">{formatAda(claimable)} tADA</dd>
        </div>
        <div>
          <dt>Still locked</dt>
          <dd>{formatAda(lovelace)} tADA</dd>
        </div>
      </dl>

      {otherAssets.length > 0 ? (
        <p className="muted">
          Also vests:{" "}
          {otherAssets
            .map((a) => `${a.total.toString()} × ${shorten(a.policyId + a.assetName, 10, 4)}`)
            .join(", ")}
        </p>
      ) : null}

      <dl className="times">
        <div>
          <dt>Started</dt>
          <dd>{formatTime(datum.vesting.startTime)}</dd>
        </div>
        <div>
          <dt>Ends</dt>
          <dd>
            {formatTime(datum.vesting.endTime)} ({formatCountdown(datum.vesting.endTime, now)})
          </dd>
        </div>
        <div>
          <dt>Recovery</dt>
          <dd>
            {formatTime(datum.vesting.recoveryTime)} ({formatCountdown(datum.vesting.recoveryTime, now)})
          </dd>
        </div>
        <div>
          <dt>Beneficiary</dt>
          <dd className="mono">{credentialLabel(datum.vesting.beneficiary)}</dd>
        </div>
        <div>
          <dt>Locker</dt>
          <dd className="mono">{credentialLabel(datum.vesting.locker)}</dd>
        </div>
        <div>
          <dt>Guardian</dt>
          <dd className="mono">{credentialLabel(datum.guardian)}</dd>
        </div>
      </dl>

      {connected ? (
        <div className="row-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !mineBeneficiary || claimable <= 0n}
            title={
              !mineBeneficiary
                ? "Only the beneficiary can withdraw"
                : datum.paused
                  ? "Schedule is paused"
                  : claimable <= 0n
                    ? "Nothing vested yet"
                    : undefined
            }
            onClick={() =>
              run(`Withdraw ${formatAda(claimable)} tADA`, (onStatus) =>
                withdrawSchedule(connected, schedule, onStatus),
              )
            }
          >
            {busyAction?.startsWith("Withdraw")
              ? "Withdrawing…"
              : `Withdraw vested${claimable > 0n ? ` (${formatAda(claimable)} tADA)` : ""}`}
          </button>

          {datum.paused ? (
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy || !mineGuardian}
              title={!mineGuardian ? "Only the guardian can resume" : undefined}
              onClick={() =>
                run("Resume schedule", (onStatus) =>
                  setSchedulePaused(connected, schedule, false, onStatus),
                )
              }
            >
              {busyAction === "Resume schedule" ? "Resuming…" : "Resume (guardian)"}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-secondary"
              disabled={busy || !mineGuardian}
              title={!mineGuardian ? "Only the guardian can pause" : undefined}
              onClick={() =>
                run("Pause schedule", (onStatus) =>
                  setSchedulePaused(connected, schedule, true, onStatus),
                )
              }
            >
              {busyAction === "Pause schedule" ? "Pausing…" : "Pause (guardian)"}
            </button>
          )}

          <button
            type="button"
            className="btn btn-danger"
            disabled={busy || !mineLocker || !recoveryOpen}
            title={
              !mineLocker
                ? "Only the locker can cancel"
                : !recoveryOpen
                  ? `Recovery opens ${formatCountdown(datum.vesting.recoveryTime, now)}`
                  : undefined
            }
            onClick={() =>
              run("Cancel & recover", (onStatus) =>
                cancelSchedule(connected, schedule, onStatus),
              )
            }
          >
            {busyAction === "Cancel & recover" ? "Cancelling…" : "Cancel & recover (locker)"}
          </button>
        </div>
      ) : (
        <p className="muted">Connect a wallet to act on this schedule.</p>
      )}

      {busy && status ? (
        <p className="muted" role="status">
          {status}
        </p>
      ) : null}

      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}
    </article>
  );
}
