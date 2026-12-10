import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { config } from "./config";
import { CreateForm } from "./components/CreateForm";
import { Header } from "./components/Header";
import { HowItWorks } from "./components/HowItWorks";
import { ScheduleCard } from "./components/ScheduleCard";
import { TxHistory } from "./components/TxHistory";
import { WalletPanel } from "./components/WalletPanel";
import {
  fetchSchedules,
  isMine,
  pollTxStatus,
  scriptAddressMatchesBlueprint,
  walletBalance,
  type ConnectedWallet,
  type Schedule,
  type TxRecord,
} from "./wallet";

export default function App() {
  const [connected, setConnected] = useState<ConnectedWallet | null>(null);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [schedules, setSchedules] = useState<Schedule[]>([]);
  const [loadingSchedules, setLoadingSchedules] = useState(false);
  const [scheduleError, setScheduleError] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [txRecords, setTxRecords] = useState<TxRecord[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const pollingRef = useRef<Set<string>>(new Set());

  // Live ticking clock for vested amounts and countdowns.
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  const refreshBalance = useCallback(async (wallet: ConnectedWallet | null) => {
    if (!wallet) {
      setBalance(null);
      return;
    }
    try {
      setBalance(await walletBalance(wallet.wallet));
    } catch {
      // keep the previous reading; the next refresh will retry
    }
  }, []);

  const refreshSchedules = useCallback(async () => {
    setLoadingSchedules(true);
    try {
      const fetched = await fetchSchedules();
      setSchedules(fetched);
      setScheduleError(null);
    } catch (err) {
      setScheduleError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingSchedules(false);
    }
  }, []);

  useEffect(() => {
    void refreshSchedules();
    const timer = setInterval(() => void refreshSchedules(), 30_000);
    return () => clearInterval(timer);
  }, [refreshSchedules]);

  useEffect(() => {
    void refreshBalance(connected);
    if (!connected) return;
    const timer = setInterval(() => void refreshBalance(connected), 30_000);
    return () => clearInterval(timer);
  }, [connected, refreshBalance]);

  const handleSubmitted = useCallback(
    (txHash: string, label: string) => {
      setTxRecords((prev) => [
        { hash: txHash, label, status: "pending" as const, submittedAt: Date.now() },
        ...prev.filter((r) => r.hash !== txHash),
      ]);
      if (pollingRef.current.has(txHash)) return;
      pollingRef.current.add(txHash);
      void pollTxStatus(txHash, (status) => {
        setTxRecords((prev) =>
          prev.map((r) => (r.hash === txHash ? { ...r, status } : r)),
        );
        if (status === "confirmed") {
          void refreshSchedules();
          void refreshBalance(connected);
        }
      }).finally(() => pollingRef.current.delete(txHash));
    },
    [connected, refreshBalance, refreshSchedules],
  );

  const visibleSchedules = useMemo(() => {
    if (showAll || !connected) return schedules;
    return schedules.filter((s) => isMine(s.datum.vesting.beneficiary, connected));
  }, [schedules, showAll, connected]);

  const blueprintOk = scriptAddressMatchesBlueprint();

  return (
    <div className="page">
      <Header
        connected={connected}
        balance={balance}
        onDisconnect={() => setConnected(null)}
        onRefreshBalance={() => void refreshBalance(connected)}
      />

      {!blueprintOk ? (
        <p className="warning" role="note">
          The bundled blueprint does not derive the configured script address. Transactions are
          disabled until the frontend is rebuilt against the deployed validator.
        </p>
      ) : null}

      <WalletPanel
        connected={connected}
        balance={balance}
        onConnected={setConnected}
        onDisconnected={() => setConnected(null)}
        onRefreshBalance={() => void refreshBalance(connected)}
      />

      <CreateForm connected={connected} balance={balance} onSubmitted={handleSubmitted} />

      <section className="schedules">
        <div className="schedules-head">
          <h2>{connected && !showAll ? "My schedules" : "Schedules on preprod"}</h2>
          <div className="row-actions">
            <label className="toggle">
              <input
                type="checkbox"
                checked={showAll}
                onChange={(e) => setShowAll(e.target.checked)}
              />
              Show all schedules at the script address
            </label>
            <button
              type="button"
              className="btn btn-secondary btn-small"
              onClick={() => void refreshSchedules()}
              disabled={loadingSchedules}
            >
              {loadingSchedules ? "Refreshing…" : "Refresh"}
            </button>
          </div>
        </div>

        {scheduleError ? (
          <p className="error" role="alert">
            Could not load schedules: {scheduleError}
          </p>
        ) : visibleSchedules.length === 0 ? (
          <div className="card empty">
            <p>
              {loadingSchedules
                ? "Loading schedules from preprod…"
                : connected && !showAll
                  ? "No schedules where you are the beneficiary yet. Create one above, or tick “Show all” to browse every schedule at the script address."
                  : "No schedules at the script address yet. Create the first one above."}
            </p>
          </div>
        ) : (
          <div className="schedule-list">
            {visibleSchedules.map((schedule) => (
              <ScheduleCard
                key={schedule.ref}
                schedule={schedule}
                connected={connected}
                now={now}
                onSubmitted={handleSubmitted}
              />
            ))}
          </div>
        )}
      </section>

      <TxHistory records={txRecords} />

      <HowItWorks />

      <footer className="footer">
        <p>
          VestPay on Cardano preprod · provider: {config.providerLabel} · testnet only — tADA has
          no monetary value.
        </p>
      </footer>
    </div>
  );
}
