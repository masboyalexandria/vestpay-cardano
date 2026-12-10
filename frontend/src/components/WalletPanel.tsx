import { useEffect, useState } from "react";

import { formatAda } from "../format";
import {
  connectCip30,
  connectDemo,
  FAUCET_URL,
  forgetDemoWallet,
  hasDemoWallet,
  installedWallets,
  type ConnectedWallet,
  type InstalledWallet,
} from "../wallet";
import { Copyable } from "./Copyable";

interface WalletPanelProps {
  connected: ConnectedWallet | null;
  balance: bigint | null;
  onConnected: (wallet: ConnectedWallet) => void;
  onDisconnected: () => void;
  onRefreshBalance: () => void;
}

/** Wallet connection: CIP-30 browser wallets, plus a labelled demo mode. */
export function WalletPanel({
  connected,
  balance,
  onConnected,
  onDisconnected,
  onRefreshBalance,
}: WalletPanelProps) {
  const [wallets, setWallets] = useState<InstalledWallet[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [demoExists, setDemoExists] = useState<boolean>(() => hasDemoWallet());

  useEffect(() => {
    setWallets(installedWallets());
    // Wallet extensions inject asynchronously; re-check a few times.
    const timers = [300, 1000, 2500].map((ms) =>
      setTimeout(() => setWallets(installedWallets()), ms),
    );
    return () => timers.forEach(clearTimeout);
  }, []);

  async function run(label: string, action: () => Promise<ConnectedWallet>) {
    setBusy(label);
    setError(null);
    try {
      const wallet = await action();
      onConnected(wallet);
      setDemoExists(hasDemoWallet());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  }

  if (connected?.mode === "demo") {
    return (
      <section className="card wallet-panel">
        <div className="demo-banner" role="note">
          <strong>Demo mode — testnet only.</strong> This wallet was generated in your browser and
          its keys stay in this browser (localStorage). It holds worthless preprod test ADA. Never
          send real funds to it.
        </div>
        <div className="demo-details">
          <div>
            <span className="meta-label">Demo address</span>
            <Copyable value={connected.changeAddress} head={18} tail={8} />
          </div>
          <div>
            <span className="meta-label">Balance</span>
            <span className="wallet-balance">
              {balance === null ? "…" : `${formatAda(balance)} tADA`}
            </span>
          </div>
        </div>
        <p className="muted">
          Need test ADA?{" "}
          <a href={FAUCET_URL} target="_blank" rel="noreferrer">
            Get tADA from the Cardano preprod faucet
          </a>{" "}
          — paste the demo address above, then refresh the balance here. A schedule needs the
          amount you lock plus ~0.3 tADA for fees and collateral.
        </p>
        <div className="row-actions">
          <button type="button" className="btn btn-secondary" onClick={onRefreshBalance}>
            Refresh balance
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => {
              forgetDemoWallet();
              setDemoExists(false);
              onDisconnected();
            }}
          >
            Forget demo wallet
          </button>
        </div>
      </section>
    );
  }

  if (connected) {
    return (
      <section className="card wallet-panel">
        <p className="muted">
          Connected with <strong>{connected.name}</strong> on Cardano preprod. Use the form below
          to create a schedule, or claim from your schedules.
        </p>
      </section>
    );
  }

  return (
    <section className="card wallet-panel">
      <h2>Connect a wallet</h2>
      <p className="muted">
        Connect a Cardano wallet set to the <strong>preprod</strong> testnet (Lace, Eternl, …), or
        use the built-in demo wallet — no extension needed.
      </p>

      {wallets.length > 0 ? (
        <div className="wallet-list">
          {wallets.map((w) => (
            <button
              key={w.name}
              type="button"
              className="btn btn-secondary wallet-btn"
              disabled={busy !== null}
              onClick={() => run(w.name, () => connectCip30(w.name))}
            >
              {w.icon ? <img src={w.icon} alt="" className="wallet-icon" /> : null}
              {busy === w.name ? "Connecting…" : `Connect ${w.name}`}
            </button>
          ))}
        </div>
      ) : (
        <p className="muted">No CIP-30 wallet extension detected in this browser.</p>
      )}

      <div className="demo-box">
        <h3>Demo mode — no wallet extension needed</h3>
        <p className="muted">
          Generates a throwaway preprod wallet in your browser (keys stay in localStorage,
          testnet-only). Fund it from the{" "}
          <a href={FAUCET_URL} target="_blank" rel="noreferrer">
            Cardano preprod faucet
          </a>
          , then create and withdraw from a vesting schedule end to end.
        </p>
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy !== null}
          onClick={() => run("demo", connectDemo)}
        >
          {busy === "demo"
            ? "Creating demo wallet…"
            : demoExists
              ? "Use my demo wallet"
              : "Create demo wallet"}
        </button>
      </div>

      {error ? (
        <p className="error" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
