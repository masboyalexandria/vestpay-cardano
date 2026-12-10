# VestPay — protocol specification

VestPay is agent payroll on Cardano: an employer locks pay into a linear vesting
schedule that a worker (human or software agent) can draw from at any time,
without the employer being online. A guardian can pause a schedule in an
emergency, and the employer's treasury is a multisig smart wallet that may
only fund well-formed schedules. VestPay composes two ContractsLibrary
contracts: **Linear Vesting** (the schedule math and claim/cancel predicates)
and **Smart Wallet** (the treasury), with a thin VestPay validator that adds
the guardian pause on top of the library's vesting predicates.

## Actors

- **Employer (locker)** — funds schedules; may recover the unclaimed remainder
  only after `recovery_time`.
- **Worker / agent (beneficiary)** — claims vested amounts at any time.
- **Guardian** — may pause/resume a schedule. The guardian cannot move funds.
- **Treasury** — a ContractsLibrary Smart Wallet (M-of-N members, admin =
  guardian) holding employer funds before they are scheduled.

## On-chain: `vestpay` validator (spend)

Datum (inline, CIP-32):

```aiken
pub type VestPayDatum {
  vesting: VestingDatum,   // ContractsLibrary linear-vesting datum
  guardian: Credential,
  paused: Bool,
}
```

`VestingDatum` is the library type: `beneficiary`, `locker`,
`vesting: List<VestedAsset{policy, name, total}>` (strictly ascending,
non-negative totals), `start_time`, `end_time`, `recovery_time` (POSIX ms,
`start < end < recovery`).

Redeemers:

- `Claim` (Constr 0) — beneficiary withdraws up to the vested amount.
  Requires `paused == False`, then the library predicate
  `contracts_library/vesting/linear.validate_claim` decides: beneficiary
  authorization, well-formed schedule/bundle, finite validity lower bound as
  `now`, and the continuation rule — before `end_time`, at least `k`
  continuing outputs (k = inputs sharing this address+datum) at the same full
  address with the byte-identical datum, each holding at least
  `total - vested(now)` of every listed asset, clean (ada + listed assets
  only, no reference script). This is the anti-double-withdraw rule: cumulative
  withdrawals can never exceed `vested(now)`, and instances cannot be merged.
- `Cancel` (Constr 1) — locker recovers the remainder. Decided by the library
  predicate `validate_cancel`: locker authorization and validity range
  entirely after `recovery_time`. Pause does not block cancel; the guardian
  has no custody.
- `SetPaused { paused }` (Constr 2) — guardian toggles the pause flag.
  Requires guardian authorization and count-preserving continuations: at
  least `k` outputs at the same full address carrying the datum with only
  `paused` changed, each holding at least the spent input's full value
  (every asset), no reference script. A pause transaction can therefore
  never move or merge funds.

Locking is off-chain (the validator does not run): send the bundle plus the
inline `VestPayDatum` to the script address. Builders must enforce
`start < end < recovery`, a well-formed bundle, and full coverage of totals;
a malformed lock can strand funds (same caveat as the library contract).

## Treasury composition (Smart Wallet)

- Settings instance launched with `WalletConfig { members, threshold }`
  (employer signers, M-of-N).
- Smart wallet minted with `admin` = guardian credential. A spender script
  `recipient_datum_check` pins payouts to the VestPay script credential to
  carry a Constr-0 datum with 3 fields (the `VestPayDatum` shape), so the
  treasury can only fund schedules, not arbitrary payments to the script.
- Creating a schedule is one transaction: wallet `Spend` (M-of-N signatures,
  spender scripts approve) whose payout output is the VestPay lock output
  with the inline datum, plus the wallet NFT continuation.
- Treasury freeze: the admin adds a `lovelace_spending_limit` spender with
  `bound = 1` via `UpdatePermissions` (net outflow < 1 lovelace), halting new
  schedule funding until removed. Existing schedules keep vesting; pausing a
  schedule's claims is the guardian's `SetPaused` above.

## Off-chain builders

- `createSchedule` — lock a bundle into a new `VestPayDatum` (directly from a
  payer wallet, or funded from the treasury via `fundScheduleFromWallet`).
- `withdraw` — claim the currently vested amount for a schedule UTxO.
- `pauseSchedule` / `resumeSchedule` — guardian `SetPaused`.
- `cancelSchedule` — locker recovery after `recovery_time`.
- Treasury: `launchSettings`, `mintWallet`, `depositToWallet`,
  `freezeTreasury`, `unfreezeTreasury`.

## Invariants

1. Cumulative claimed per asset ≤ `vested(now)` (continuation remainder rule).
2. A paused schedule rejects `Claim`; pause never moves funds.
3. Only the beneficiary claims; only the locker cancels (after recovery);
   only the guardian pauses.
4. The treasury can only pay the VestPay script with a well-shaped datum.
5. No early clawback: before `recovery_time` the locker cannot touch funds.
