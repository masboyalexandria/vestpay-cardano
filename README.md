# VestPay — vesting payroll for agent & freelance work, on Cardano

VestPay pays workers (AI agents, freelancers, contractors) through
**linear vesting schedules** locked in a Cardano smart contract: the
employer locks the full amount once, the worker withdraws the vested
share at any time, and a **guardian** can pause payouts instantly if
something goes wrong — without ever being able to touch the money.

**▶ Live demo (Cardano preprod): https://vestpay-olive.vercel.app**

**Proof it works on-chain:** [DEPLOYMENT.md](DEPLOYMENT.md) — 13
confirmed preprod transactions (treasury-funded schedule, partial
withdrawals, guardian pause with the paused claim rejected by the
script, resume, second withdrawal), each read back through Koios and
linked to public explorers. Key transaction — schedule funded from
the Smart Wallet treasury in one transaction:
[`433a7656…cb50`](https://preprod.cexplorer.io/tx/433a7656f3f288e298e4af0ffb93599070dd6178714eed819d6166b94a80cb50)

## Team

| Member | Role |
|---|---|
| Mas Boy (Reisya Nur Huda) — solo | Protocol design, Aiken validator, MeshJS off-chain, frontend, preprod deployment |

Team name: **Mas Boy**

## How it works

1. **Create a schedule.** The employer (locker) locks ADA at the
   VestPay script address with a datum naming the beneficiary, the
   guardian, the vesting window (start → end, linear), and a recovery
   time. Schedules can be funded directly, or paid out of a
   **Smart Wallet treasury** (ContractsLibrary) whose spender script
   only allows payouts to the VestPay credential with a well-formed
   VestPay datum.
2. **Withdraw as it vests.** The beneficiary claims the vested share
   at any moment; the validator forces the continuation to keep at
   least `total − vested(now)`, so nobody can withdraw twice or take
   more than has vested (anti-double-withdraw by construction).
3. **Guardian pause.** The guardian flips a `paused` flag; claims
   then fail script evaluation, while the funds stay locked and
   untouched. The guardian can only pause/resume — never move funds.
4. **Recovery.** After the recovery time, the locker can cancel and
   reclaim whatever remains (e.g. a worker who never shows up).

## Built with

- [`cardano-init`](https://github.com/input-output-hk/cardano-init)
  scaffold (Aiken + MeshJS + Yaci devnet) — first commit of this repo.
- **ContractsLibrary** (AlwaysTrue / Cardano Foundation):
  `contracts-library-aiken` v0.2.0 linear-vesting predicates composed
  inside the VestPay validator; `@contracts-library/meshjs`
  Smart Wallet + Settings for the treasury, with a
  `recipient_datum_check` spender pinning payouts to VestPay.
- Aiken v1.1.24 (Plutus V3), MeshJS 2.x, Koios (keyless preprod
  default; Demeter/Blockfrost keys supported via `.env`).

## Deployed contracts (Cardano preprod)

| Item | Value |
|---|---|
| VestPay validator script hash | `708b240be7b8e1df94b5f3b010395a3397924cc0d1e908d521b49fd0` |
| VestPay script address | `addr_test1wpcgkfqtu7uwrhu5khemqypetgee0yjvcrg7jzx4yx6fl5qdfsx2l` |
| Reference script UTxO (CIP-33) | `b12f44cb64639a7df31ed4fc003a6fa1242be8b017f5d3247e556cdf57cd3c71#0` |
| Treasury Settings policy id | `fff059a00d65b47ffc308752791447f4bec5852a8a66502161fbb12f` |
| Treasury Smart Wallet policy id | `09b8521f6c5f6a5b28b30e06eb8691a3c211f30fc1593bf995873f13` |
| Treasury wallet address | `addr_test1wqyms5sld30k5kegkv8qd6uxjx3uyy0nplq4jwlejkrn7ycqad9fc` |
| Spender script hash (recipient_datum_check) | `2b77667a211654a4ea2626229bbaa0779985f2b44f158306242577d5` |

Full deployment evidence, demo transaction table, and reproduction
steps: [DEPLOYMENT.md](DEPLOYMENT.md). Protocol specification:
[spec/vestpay.md](spec/vestpay.md).

## Run it

Prerequisites: [just](https://just.systems), Aiken v1.1.24, Node.js 22+.

```bash
just build     # Aiken validator -> blueprint/plutus.json, MeshJS off-chain, frontend
just test      # 20 Aiken validator checks + off-chain unit tests + frontend tests
just frontend  # run the dApp locally against Cardano preprod
```

The frontend runs against preprod out of the box (keyless Koios,
proxied same-origin at `/api/koios` because Koios sends no CORS
headers — see `frontend/vercel.json` / `frontend/vite.config.ts`).
Copy `frontend/.env.example` to `frontend/.env` to use your own
provider key instead (Demeter or Blockfrost) or to point at a
different script address. In the app you can connect a CIP-30
preprod wallet (Eternl/Lace/Nami) or use the built-in demo wallet
(fund it from the [preprod faucet](https://docs.cardano.org/cardano-testnets/tools/faucet)).

Devnet end-to-end (Yaci): `just test-integration` runs the full
schedule lifecycle (create → partial withdraw → double-withdraw
rejection → pause → claim fails → resume → final claim) against a
local devnet. Redeploy the preprod demo:
`cd off-chain && npm run build && npx tsx scripts/preprod/deploy.ts`
(then `npx tsx scripts/preprod/verify.ts` re-checks every step
against the chain).

## Security design

- **Anti-double-withdraw:** every Claim continuation must hold at
  least `total − vested(validFrom)` (ContractsLibrary
  `validate_claim`), and the validator requires a one-to-one
  input→continuation mapping, so schedules cannot be merged or
  drained early. Covered by validator tests (`rejects_overclaim`,
  `rejects_instance_merge`) and by the devnet e2e.
- **Guardian pause is fund-safe:** `SetPaused` requires the
  guardian's signature, preserves the full input value in the
  continuation, and may only flip the `paused` flag — the datum
  comparison is byte-exact apart from that flag. Pause does not
  block locker cancel after recovery time.
- **Datum integrity:** continuations are compared against the actual
  input datum bytes; claim/cancel paths reject datum tampering,
  reference-script smuggling, and non-beneficiary / non-locker
  callers (all covered by tests).
- **Treasury guardrails:** the Smart Wallet spender
  (`recipient_datum_check`) rejects any treasury payout to the
  VestPay credential whose datum is not a well-formed VestPayDatum,
  and the wallet admin can freeze spending entirely with a
  `lovelace_spending_limit` bound.
- **Small trusted surface:** one spend validator composing audited-
  style library predicates; no minting policy of our own; no admin
  keys that can move user funds.

## Testing

- `just test-on-chain` — 20 Aiken checks: partial/full claims,
  overclaim rejection, instance-merge rejection, paused-claim
  rejection, guardian-only pause/resume, value-preserving pause,
  cancel before/after recovery, non-beneficiary/non-locker
  rejection, datum-tampering and reference-script rejection.
- `just test-off-chain` — MeshJS datum/builders/treasury/provider
  unit tests, plus the devnet e2e lifecycle test.
- `just -f frontend/Justfile test` — vesting math, schedule
  parsing, and UI logic tests.
- CI (`.github/workflows/ci.yml`) runs `just build` + `just test`
  with a real devnet on every push.

## Business model (summary)

VestPay charges a **1% fee per schedule** (taken at creation),
targeting recurring payroll for AI-agent marketplaces, freelance
platforms, and DAOs that already pay in ADA/stablecoins. Revenue
scales with schedule volume; the guardian pause is the trust feature
that makes employers willing to pre-fund work. Full pitch:
[PITCH.pdf](PITCH.pdf).

## Repository layout

```
vestpay/
├── on-chain/     # Aiken validator (validators/vestpay.ak) + tests
├── off-chain/    # MeshJS builders, treasury composition, preprod scripts
├── frontend/     # Vite + React dApp (preprod)
├── devnet/       # Yaci devnet integration tests
├── blueprint/    # CIP-57 blueprint (built by on-chain build)
├── spec/         # Protocol specification
├── DEPLOYMENT.md # Preprod deployment evidence
└── PITCH.pdf     # Business pitch
```

Built for the Cardano DevX Hackathon (AlwaysTrue × IOG), Dec 2026.
Preprod testnet only — no real funds.
