export function HowItWorks() {
  return (
    <section className="card how">
      <h2>How VestPay works</h2>
      <div className="how-grid">
        <div>
          <h3>1. Lock a schedule</h3>
          <p>
            An employer locks pay into a vesting schedule on-chain. The schedule states who gets
            paid (the beneficiary), how much, and over what period. No one — not even the
            employer — can take the money back early.
          </p>
        </div>
        <div>
          <h3>2. Vesting runs itself</h3>
          <p>
            The amount vests linearly with time. The beneficiary (a person or a software agent)
            can withdraw the vested portion at any moment, in as many instalments as they like,
            without the employer being online.
          </p>
        </div>
        <div>
          <h3>3. No double-withdrawals</h3>
          <p>
            Every withdrawal must leave behind at least <em>total − vested(now)</em> in a
            continuation output with the identical schedule. Cumulative withdrawals can therefore
            never exceed what has vested — the validator enforces it, not the frontend.
          </p>
        </div>
        <div>
          <h3>4. Guardian pause</h3>
          <p>
            A guardian can pause claims in an emergency (for example a compromised beneficiary
            key). Pausing can never move or merge funds — the continuation must hold the full
            input value with only the pause flag changed. Recovery after the recovery time is
            never blocked by a pause.
          </p>
        </div>
        <div>
          <h3>5. Recovery</h3>
          <p>
            After the recovery time, the locker may reclaim whatever the beneficiary has not
            withdrawn. Before that moment, the funds are untouchable.
          </p>
        </div>
        <div>
          <h3>Built on ContractsLibrary</h3>
          <p>
            VestPay composes two ContractsLibrary contracts: <strong>Linear Vesting</strong> (the
            schedule math and claim/cancel predicates) and a <strong>Smart Wallet</strong>{" "}
            treasury (an M-of-N multisig that may only fund well-formed VestPay schedules). A
            thin VestPay validator adds the guardian pause on top.
          </p>
        </div>
      </div>
      <p className="how-links">
        <a href="https://github.com/masboyalexandria/vestpay-cardano" target="_blank" rel="noreferrer">
          Source code on GitHub
        </a>
        <span aria-hidden="true"> · </span>
        <a
          href="https://github.com/masboyalexandria/vestpay-cardano/blob/main/spec/vestpay.md"
          target="_blank"
          rel="noreferrer"
        >
          Protocol specification
        </a>
        <span aria-hidden="true"> · </span>
        <a href="https://preprod.cardanoscan.io" target="_blank" rel="noreferrer">
          Preprod explorer
        </a>
      </p>
    </section>
  );
}
