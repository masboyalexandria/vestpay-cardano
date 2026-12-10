import { addressExplorerUrl, config } from "../config";
import { formatAda } from "../format";
import { scriptIdentifiers, type ConnectedWallet } from "../wallet";
import { Copyable } from "./Copyable";

interface HeaderProps {
  connected: ConnectedWallet | null;
  balance: bigint | null;
  onDisconnect: () => void;
  onRefreshBalance: () => void;
}

export function Header({ connected, balance, onDisconnect, onRefreshBalance }: HeaderProps) {
  let scriptHash: string | null = null;
  try {
    scriptHash = scriptIdentifiers().scriptHash;
  } catch {
    scriptHash = null;
  }

  return (
    <header className="header">
      <div className="header-top">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            V
          </div>
          <div>
            <h1>VestPay</h1>
            <p className="tagline">Agent payroll on Cardano — vesting schedules anyone can verify.</p>
          </div>
        </div>
        <span className="badge badge-network">{config.networkLabel}</span>
      </div>

      <div className="header-meta">
        <div className="meta-item">
          <span className="meta-label">Vesting script</span>
          <Copyable
            value={config.scriptAddress}
            href={addressExplorerUrl(config.scriptAddress)}
          />
        </div>
        {scriptHash ? (
          <div className="meta-item">
            <span className="meta-label">Script hash</span>
            <Copyable value={scriptHash} head={10} tail={6} />
          </div>
        ) : null}
        <div className="meta-item meta-wallet">
          {connected ? (
            <>
              <span className="meta-label">
                {connected.mode === "demo" ? "Demo wallet" : `Wallet · ${connected.name}`}
              </span>
              <span className="wallet-line">
                <Copyable value={connected.changeAddress} head={12} tail={6} />
                <span className="wallet-balance">
                  {balance === null ? "…" : `${formatAda(balance)} tADA`}
                </span>
                <button type="button" className="btn btn-ghost btn-small" onClick={onRefreshBalance}>
                  Refresh
                </button>
                <button type="button" className="btn btn-ghost btn-small" onClick={onDisconnect}>
                  Disconnect
                </button>
              </span>
            </>
          ) : (
            <>
              <span className="meta-label">Wallet</span>
              <span className="muted">Not connected — connect below to create or claim schedules.</span>
            </>
          )}
        </div>
      </div>
    </header>
  );
}
