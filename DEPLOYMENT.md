# VestPay — Cardano preprod deployment

Live deployment and demo evidence for VestPay on the Cardano **preprod**
testnet. All amounts are test ADA (tADA) from the public preprod faucet;
no real funds are involved. Every transaction below was confirmed on
preprod and read back programmatically through Koios
(`tx_info` / `tx_utxos` / `address_utxos`); explorer links are provided
for manual inspection.

## Contracts

| Item | Value |
|---|---|
| Network | Cardano preprod (network id 0) |
| VestPay validator script hash | `708b240be7b8e1df94b5f3b010395a3397924cc0d1e908d521b49fd0` |
| VestPay script address | `addr_test1wpcgkfqtu7uwrhu5khemqypetgee0yjvcrg7jzx4yx6fl5qdfsx2l` |
| Reference script UTxO (CIP-33) | `b12f44cb64639a7df31ed4fc003a6fa1242be8b017f5d3247e556cdf57cd3c71#0` (20 tADA, parked at the ops wallet address) |
| Treasury Settings policy id | `fff059a00d65b47ffc308752791447f4bec5852a8a66502161fbb12f` |
| Settings token name (hex) | `73657474696e6773` |
| Settings UTxO | `8587ca469595fc73489daf51be030a48ecbbf5e76649e4e35eae646f7a00359a#0` |
| Treasury Smart Wallet policy id (= wallet script hash) | `09b8521f6c5f6a5b28b30e06eb8691a3c211f30fc1593bf995873f13` |
| Wallet token name (hex) | `76657374706179` |
| Wallet address | `addr_test1wqyms5sld30k5kegkv8qd6uxjx3uyy0nplq4jwlejkrn7ycqad9fc` |
| Spender script hash (recipient_datum_check) | `2b77667a211654a4ea2626229bbaa0779985f2b44f158306242577d5` |

The VestPay validator has no minting policy of its own; the only minted
tokens above are the ContractsLibrary Settings and Smart Wallet NFTs.
The wallet's spender script pins any payout to the VestPay script
credential to a datum with the VestPayDatum shape, so the treasury can
only fund well-formed schedules.

## Demo wallets (testnet only)

| Role | Address |
|---|---|
| Ops wallet (employer / locker / guardian / treasury admin+member) | `addr_test1qpkf6g388nre32fz6j25s04rkkeknn4wl6m2mvl9x986lff75wtmv3tsenzaz4lquecs45uz0dycypag29kdxw59x63qvuy7gu` |
| Beneficiary wallet (worker) | `addr_test1qp6s6a4asdhn27kletqwn0g24a72s54r0x3ec3jx80na4nt9mpu4dlr9ufk58lczltfeg68jqdpzcfdeq37kchphv7ps0553h2` |

## Demo transactions

| Step | Transaction (Cardanoscan preprod) | Block height | Mirror |
|---|---|---|---|
| Ops fund split (collateral/seed UTxOs) | [`ff14beba991b9ee769dad40a29523ee7b01df0e57ef59057a454641bdd77b180`](https://preprod.cardanoscan.io/transaction/ff14beba991b9ee769dad40a29523ee7b01df0e57ef59057a454641bdd77b180) | 5512669 | [cexplorer](https://preprod.cexplorer.io/tx/ff14beba991b9ee769dad40a29523ee7b01df0e57ef59057a454641bdd77b180) |
| Beneficiary funding (50 tADA) | [`65d960f5f1c094add840ace928a0ffc4154be1ee8731e21a8f370b2381d07677`](https://preprod.cardanoscan.io/transaction/65d960f5f1c094add840ace928a0ffc4154be1ee8731e21a8f370b2381d07677) | 5512670 | [cexplorer](https://preprod.cexplorer.io/tx/65d960f5f1c094add840ace928a0ffc4154be1ee8731e21a8f370b2381d07677) |
| Reference script deployment (CIP-33) | [`b12f44cb64639a7df31ed4fc003a6fa1242be8b017f5d3247e556cdf57cd3c71`](https://preprod.cardanoscan.io/transaction/b12f44cb64639a7df31ed4fc003a6fa1242be8b017f5d3247e556cdf57cd3c71) | 5512671 | [cexplorer](https://preprod.cexplorer.io/tx/b12f44cb64639a7df31ed4fc003a6fa1242be8b017f5d3247e556cdf57cd3c71) |
| Treasury Settings launch | [`8587ca469595fc73489daf51be030a48ecbbf5e76649e4e35eae646f7a00359a`](https://preprod.cardanoscan.io/transaction/8587ca469595fc73489daf51be030a48ecbbf5e76649e4e35eae646f7a00359a) | 5512675 | [cexplorer](https://preprod.cexplorer.io/tx/8587ca469595fc73489daf51be030a48ecbbf5e76649e4e35eae646f7a00359a) |
| Treasury Smart Wallet mint | [`1568a3d051aac478f2e56451a4f3ddd1137d740206be0e005bed20af22cac884`](https://preprod.cardanoscan.io/transaction/1568a3d051aac478f2e56451a4f3ddd1137d740206be0e005bed20af22cac884) | 5512676 | [cexplorer](https://preprod.cexplorer.io/tx/1568a3d051aac478f2e56451a4f3ddd1137d740206be0e005bed20af22cac884) |
| Treasury deposit (500 tADA) | [`0bb34aaff858cd8b22844f8961aa147accadfde2074219850a616a79cea57abd`](https://preprod.cardanoscan.io/transaction/0bb34aaff858cd8b22844f8961aa147accadfde2074219850a616a79cea57abd) | 5512677 | [cexplorer](https://preprod.cexplorer.io/tx/0bb34aaff858cd8b22844f8961aa147accadfde2074219850a616a79cea57abd) |
| Fund schedule from treasury (one tx, 100 tADA) | [`433a7656f3f288e298e4af0ffb93599070dd6178714eed819d6166b94a80cb50`](https://preprod.cardanoscan.io/transaction/433a7656f3f288e298e4af0ffb93599070dd6178714eed819d6166b94a80cb50) | 5512679 | [cexplorer](https://preprod.cexplorer.io/tx/433a7656f3f288e298e4af0ffb93599070dd6178714eed819d6166b94a80cb50) |
| Beneficiary partial withdraw #1 | [`761ce3f0546835697ab064ad9fa3e5c2cd3ea561af8434e31de7e79f0df68b40`](https://preprod.cardanoscan.io/transaction/761ce3f0546835697ab064ad9fa3e5c2cd3ea561af8434e31de7e79f0df68b40) | 5512681 | [cexplorer](https://preprod.cexplorer.io/tx/761ce3f0546835697ab064ad9fa3e5c2cd3ea561af8434e31de7e79f0df68b40) |
| Guardian pause | [`decf1b3f2aa308c463a3c32332feae50aa14009c5a9390a477a7458ea1680dff`](https://preprod.cardanoscan.io/transaction/decf1b3f2aa308c463a3c32332feae50aa14009c5a9390a477a7458ea1680dff) | 5512682 | [cexplorer](https://preprod.cexplorer.io/tx/decf1b3f2aa308c463a3c32332feae50aa14009c5a9390a477a7458ea1680dff) |
| Guardian resume | [`0f32f60a51796eaa067f7b98115b90ccc0a0170f5c969b7684e9d28247d520cc`](https://preprod.cardanoscan.io/transaction/0f32f60a51796eaa067f7b98115b90ccc0a0170f5c969b7684e9d28247d520cc) | 5512684 | [cexplorer](https://preprod.cexplorer.io/tx/0f32f60a51796eaa067f7b98115b90ccc0a0170f5c969b7684e9d28247d520cc) |
| Beneficiary withdraw #2 (after resume) | [`269adf40543af47f2862932a193dc5c27f3aa60ec925bfc4caa14c4ed55e6d36`](https://preprod.cardanoscan.io/transaction/269adf40543af47f2862932a193dc5c27f3aa60ec925bfc4caa14c4ed55e6d36) | 5512693 | [cexplorer](https://preprod.cexplorer.io/tx/269adf40543af47f2862932a193dc5c27f3aa60ec925bfc4caa14c4ed55e6d36) |
| Direct schedule lock (10 tADA, non-treasury) | [`cac742028143779d7b0304cf76769655e8547b335b3f118c916fff9d7bf3b3a1`](https://preprod.cardanoscan.io/transaction/cac742028143779d7b0304cf76769655e8547b335b3f118c916fff9d7bf3b3a1) | 5512695 | [cexplorer](https://preprod.cexplorer.io/tx/cac742028143779d7b0304cf76769655e8547b335b3f118c916fff9d7bf3b3a1) |
| Direct schedule withdraw | [`9b654ca8dd10c2f622d31e253964dc84b76c0b6fdeb8eccbbcd36b643cd7b509`](https://preprod.cardanoscan.io/transaction/9b654ca8dd10c2f622d31e253964dc84b76c0b6fdeb8eccbbcd36b643cd7b509) | 5512699 | [cexplorer](https://preprod.cexplorer.io/tx/9b654ca8dd10c2f622d31e253964dc84b76c0b6fdeb8eccbbcd36b643cd7b509) |

## Treasury-funded schedule

| Field | Value |
|---|---|
| Total | 100 tADA |
| Start (POSIX ms) | 1796906987105 |
| End (POSIX ms) | 1796908847105 |
| Recovery (POSIX ms) | 1796995247105 |
| Beneficiary key hash | `750d76bd836f357adfcac0e9bd0aaf7ca852a379a39c46463be7dacd` |
| Locker key hash | `6c9d22273cc798a922d495483ea3b5b369ceaefeb6adb3e5314fafa5` |
| Guardian key hash | `6c9d22273cc798a922d495483ea3b5b369ceaefeb6adb3e5314fafa5` |
| Lock UTxO | `433a7656f3f288e298e4af0ffb93599070dd6178714eed819d6166b94a80cb50#0` |
| Withdraw #1 | vested 5.370698 tADA; continuation `761ce3f0546835697ab064ad9fa3e5c2cd3ea561af8434e31de7e79f0df68b40#0` holding 94.629302 tADA; beneficiary received 5.133659 tADA (vested minus fee) |
| Pause | continuation `decf1b3f2aa308c463a3c32332feae50aa14009c5a9390a477a7458ea1680dff#0` with datum `paused=true`, value unchanged (94.629302 tADA) |
| Withdraw #2 | vested 10.585752 tADA cumulative; continuation `269adf40543af47f2862932a193dc5c27f3aa60ec925bfc4caa14c4ed55e6d36#0` holding 89.414248 tADA; beneficiary received 4.90942 tADA |

### Claim attempts while paused (rejected locally, nothing submitted)

Checked at 2026-12-10T12:52:27.100Z. The off-chain builder refuses
to build a Claim for a paused schedule:

```
Cannot withdraw: schedule is paused (guardian must resume first)
```

A hand-built Claim transaction against the paused UTxO also fails
script evaluation during transaction building, so it cannot be
submitted:

```
spend: script evaluation failed: Spend[1] failed: Error evaluated
script: 708b240be7b8e1df94b5f3b010395a3397924cc0d1e908d521b49fd0
spent budget: { mem: 36777, steps: 13894795 }
```

## Direct schedule (non-treasury path)

| Field | Value |
|---|---|
| Total | 10 tADA |
| Start / end / recovery (POSIX ms) | 1796907269249 / 1796907899249 / 1796994299249 |
| Lock UTxO | `cac742028143779d7b0304cf76769655e8547b335b3f118c916fff9d7bf3b3a1#0` |
| Withdraw | continuation `9b654ca8dd10c2f622d31e253964dc84b76c0b6fdeb8eccbbcd36b643cd7b509#0` holding 9.257921 tADA; beneficiary received 0.433776 tADA |

## Final balances (at end of demo run)

| Wallet / UTxO | tADA |
|---|---|
| Ops wallet | 9431.713739 |
| Beneficiary wallet | 60.476855 |
| Treasury smart wallet | 401.5 |
| Treasury-funded schedule remainder (269adf40543af47f2862932a193dc5c27f3aa60ec925bfc4caa14c4ed55e6d36#0) | 89.414248 |
| Direct schedule remainder (9b654ca8dd10c2f622d31e253964dc84b76c0b6fdeb8eccbbcd36b643cd7b509#0) | 9.257921 |

## Reproduce

Prerequisites: Node.js 20+, an ops test wallet funded from the
[preprod faucet](https://docs.cardano.org/cardano-testnets/tools/faucet)
(10,000 tADA per request). The provider defaults to keyless Koios
preprod; `KOIOS_API_KEY` is optional.

```bash
cd off-chain
npm install
npm run build            # bundles blueprint/plutus.json and compiles
OPS_WALLET_FILE=~/workspace/cardano-devx/ops-wallet.txt \
  npx tsx scripts/preprod/deploy.ts
npx tsx scripts/preprod/verify.ts
```

The deploy script is resumable: confirmed steps are recorded in
`off-chain/scripts/preprod/state.json` (public chain data only) and
skipped on re-runs. It regenerates this file from that state.
The beneficiary test wallet mnemonic is generated on first run at
`BENEFICIARY_WALLET_FILE` (default
`~/workspace/cardano-devx/ops-wallet-beneficiary.txt`, mode 600) and
funded with 50 tADA from the ops wallet.

## Notes

- Withdraw/pause transactions use the deployed CIP-33 reference script
  where the build accepts it; the exact script input used per
  transaction is recorded in `state.json`.
- The anti-double-withdraw rule is enforced on-chain by the
  continuation-remainder predicate: each Claim continuation holds at
  least `total - vested(validFrom)`, which the demo verifies after
  every withdraw.
- Pause never moves funds: the pause continuation holds the full
  input value with only the `paused` flag changed.

## Post-demo completion (10 Dec 2026, later the same day)

The treasury-funded schedule reached full vesting and the beneficiary
claimed the entire remainder (89.414248 tADA) in tx
[`9769e2a742d0e27a7eecc0eaff98848bb1c796546a16614d62b7fe676632093a`](https://preprod.cexplorer.io/tx/9769e2a742d0e27a7eecc0eaff98848bb1c796546a16614d62b7fe676632093a)
(block 5512847), completing the schedule lifecycle end-to-end. A
second schedule created from the live frontend (5 tADA, tx
`c0e8a24bb9ce7f71c97a05ce6fa2c46c90ed1deb058e02e629117740fdf5b63c`)
is also live on preprod.

## Frontend live demo (vestpay-olive.vercel.app)

The hosted dApp was exercised end-to-end on preprod with its demo
wallet: schedule created from the UI (5 tADA, 10-minute vesting,
tx [`c0e8a24bb9ce7f71c97a05ce6fa2c46c90ed1deb058e02e629117740fdf5b63c`](https://preprod.cexplorer.io/tx/c0e8a24bb9ce7f71c97a05ce6fa2c46c90ed1deb058e02e629117740fdf5b63c),
block 5512829), then fully withdrawn from the UI after vesting
(tx [`d2ff5663db1d3ae86b12223f70d6ca634c268bef8e1c25dc84c225fb3a1f7ce0`](https://preprod.cexplorer.io/tx/d2ff5663db1d3ae86b12223f70d6ca634c268bef8e1c25dc84c225fb3a1f7ce0),
block 5512872; wallet balance 104.825963 → 109.537683 tADA).

Judge-path check (fresh demo wallet with a single faucet-style UTxO):
schedule created (tx `069244ae7dd6406b33f088ac571b29cf2051f831f684a0bb6f6219001d2aeffd`,
block 5512881), then a partial withdrawal (tx
`d6fe149510b6679b8b59dac0ad8aee284931b2838a05f588b7f971a72dc8ea96`,
block 5512887) after the app automatically split off a collateral
UTxO — the full create → partial-withdraw path works from a
single-UTxO wallet.
