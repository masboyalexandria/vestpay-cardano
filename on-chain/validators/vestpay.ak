//// VestPay — agent payroll on Cardano.
////
//// A thin spend validator composing the ContractsLibrary linear-vesting
//// predicates with a guardian pause. The library decides claim/cancel
//// validity (schedule math, authorization, anti-double-withdraw
//// continuations); VestPay adds only the `paused` gate on claims and the
//// guardian-only `SetPaused` toggle, which can never move funds.
////
//// See `spec/vestpay.md` for the protocol specification.

use aiken/collection/list
use aiken/interval
use cardano/address.{Credential, VerificationKey, from_script}
use cardano/assets.{Assets}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, placeholder,
}
use contracts_library/authorization
use contracts_library/vesting/linear
use contracts_library/vesting/types.{VestedAsset, VestingDatum}

/// On-chain state of one VestPay schedule. Written once at lock time as an
/// inline datum; every continuation reproduces `vesting` and `guardian`
/// verbatim, and only `SetPaused` may change `paused`.
pub type VestPayDatum {
  /// ContractsLibrary linear-vesting datum: beneficiary, locker, bundle,
  /// start/end/recovery times (POSIX ms, `start < end < recovery`).
  vesting: VestingDatum,
  /// Who may pause/resume the schedule. The guardian cannot move funds.
  guardian: Credential,
  /// While `True`, `Claim` is rejected. `Cancel` is unaffected.
  paused: Bool,
}

/// Actions on a VestPay schedule UTxO.
pub type VestPayRedeemer {
  /// Beneficiary withdraws up to the currently-vested amount (Constr 0).
  Claim
  /// Locker recovers the remainder after `recovery_time` (Constr 1).
  Cancel
  /// Guardian toggles the pause flag (Constr 2).
  SetPaused { paused: Bool }
}

validator vestpay {
  spend(
    datum: Option<VestPayDatum>,
    redeemer: VestPayRedeemer,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(d) = datum
    expect Some(own_input) = list.find(
      tx.inputs,
      fn(input) { input.output_reference == own_ref },
    )
    when redeemer is {
      Claim -> {
        // A paused schedule rejects claims; the library predicate then
        // decides beneficiary authorization, schedule/bundle well-formedness,
        // the finite validity lower bound as `now`, and the continuation
        // remainder rule (anti-double-withdraw, anti-merge). The library
        // compares continuations against `own_input.datum` bytes, so the
        // wrapper datum (including `paused == False`) is preserved verbatim
        // by claim continuations.
        expect d.paused == False
        linear.validate_claim(d.vesting, own_input.output, tx)
      }
      Cancel ->
        // Locker recovery after `recovery_time`, decided entirely by the
        // library. Pause does not block cancel: the guardian has no custody.
        linear.validate_cancel(d.vesting, tx)
      SetPaused { paused: new_paused } ->
        validate_set_paused(d, new_paused, own_input.output, tx)
    }
  }

  else(_) {
    fail
  }
}

/// Full validation of `SetPaused`: the guardian authorizes, and the schedule
/// continues count-preserving — at least `k` outputs at the spent input's
/// full address carrying the datum with only `paused` changed (vesting and
/// guardian unchanged), no reference script, each holding at least the spent
/// input's full value for every asset. A pause transaction can therefore
/// never move, reduce, or merge funds.
fn validate_set_paused(
  datum: VestPayDatum,
  new_paused: Bool,
  own_input: Output,
  tx: Transaction,
) -> Bool {
  expect
    authorization.is_authorized(
      datum.guardian,
      tx.extra_signatories,
      tx.withdrawals,
    )

  // Only inline datums are accepted on the contract input, mirroring the
  // library claim rule: a UTxO locked with a datum hash cannot be paused.
  expect InlineDatum(_) = own_input.datum

  // k = number of inputs sharing this address+datum (anti-merge, mirroring
  // the library's instance-count preservation rule).
  let k = list.count(
    tx.inputs,
    fn(input) {
      input.output.address == own_input.address && input.output.datum == own_input.datum
    },
  )

  let expected_datum = InlineDatum(
    VestPayDatum {
      vesting: datum.vesting,
      guardian: datum.guardian,
      paused: new_paused,
    },
  )

  let continuations = list.filter(
    tx.outputs,
    fn(output) {
      output.address == own_input.address && output.datum == expected_datum && output.reference_script == None
    },
  )

  list.length(continuations) >= k && list.all(
    continuations,
    fn(output) { value_preserved(own_input.value, output.value) },
  )
}

/// Does `continuation` hold at least `spent`'s full quantity of every asset
/// present in `spent`?
fn value_preserved(spent: Assets, continuation: Assets) -> Bool {
  list.all(
    assets.flatten(spent),
    fn(entry) {
      let (policy, name, quantity) = entry
      assets.quantity_of(continuation, policy, name) >= quantity
    },
  )
}

// ------------------------------------------------------------------ fixtures

const own_script = #"99999999999999999999999999999999999999999999999999999999"

const beneficiary_key =
  #"11111111111111111111111111111111111111111111111111111111"

const locker_key = #"44444444444444444444444444444444444444444444444444444444"

const guardian_key = #"55555555555555555555555555555555555555555555555555555555"

const token_policy = #"33333333333333333333333333333333333333333333333333333333"

const tx_id =
  #"0000000000000000000000000000000000000000000000000000000000000000"

// Single-asset (ada) schedule: 100 lovelace over [1000, 2000], recovery 3000.
fn vesting_datum() -> VestingDatum {
  VestingDatum {
    beneficiary: VerificationKey(beneficiary_key),
    locker: VerificationKey(locker_key),
    vesting: [VestedAsset { policy: "", name: "", total: 100 }],
    start_time: 1000,
    end_time: 2000,
    recovery_time: 3000,
  }
}

fn datum() -> VestPayDatum {
  VestPayDatum {
    vesting: vesting_datum(),
    guardian: VerificationKey(guardian_key),
    paused: False,
  }
}

fn datum_paused(paused: Bool) -> VestPayDatum {
  VestPayDatum { ..datum(), paused }
}

fn input_with(d: VestPayDatum, value: Assets, index: Int) -> Input {
  Input {
    output_reference: OutputReference {
      transaction_id: tx_id,
      output_index: index,
    },
    output: Output {
      address: from_script(own_script),
      value,
      datum: InlineDatum(d),
      reference_script: None,
    },
  }
}

fn output_with(d: VestPayDatum, value: Assets) -> Output {
  Output {
    address: from_script(own_script),
    value,
    datum: InlineDatum(d),
    reference_script: None,
  }
}

fn tx_with(
  now: Int,
  inputs: List<Input>,
  outputs: List<Output>,
  signatories: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs,
    outputs,
    validity_range: interval.after(now),
    extra_signatories: signatories,
  }
}

fn spend(
  input: Input,
  d: VestPayDatum,
  redeemer: VestPayRedeemer,
  tx: Transaction,
) -> Bool {
  vestpay.spend(Some(d), redeemer, input.output_reference, tx)
}

// ------------------------------------------------------------- claim: passes

// 1. Partial claim before end with the correct remainder continuation.
test partial_claim_ok() {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = tx_with(
    1500,
    [input],
    [output_with(datum(), assets.from_lovelace(50))],
    [beneficiary_key],
  )
  spend(input, datum(), Claim, tx)
}

// 8. Full claim at/after end_time without a continuation.
test full_claim_at_end_ok() {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = tx_with(2000, [input], [], [beneficiary_key])
  spend(input, datum(), Claim, tx)
}

test full_claim_after_end_ok() {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = tx_with(2500, [input], [], [beneficiary_key])
  spend(input, datum(), Claim, tx)
}

// ------------------------------------------------------------ claim: rejects

// 2. Anti-double-withdraw: keeping less than the required remainder
// (taking more than vested) is rejected.
test rejects_overclaim() fail {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = tx_with(
    1500,
    [input],
    [output_with(datum(), assets.from_lovelace(40))],
    [beneficiary_key],
  )
  spend(input, datum(), Claim, tx)
}

// 3. Merge attack: two inputs sharing address+datum collapsed into a single
// continuation is rejected (k = 2 requires >= 2 continuations).
test rejects_instance_merge() fail {
  let input0 = input_with(datum(), assets.from_lovelace(100), 0)
  let input1 = input_with(datum(), assets.from_lovelace(100), 1)
  let tx = tx_with(
    1500,
    [input0, input1],
    [output_with(datum(), assets.from_lovelace(100))],
    [beneficiary_key],
  )
  spend(input0, datum(), Claim, tx)
}

// 4. Claim while paused is rejected, even with a correct remainder.
test rejects_claim_while_paused() fail {
  let d = datum_paused(True)
  let input = input_with(d, assets.from_lovelace(100), 0)
  let tx = tx_with(
    1500,
    [input],
    [output_with(d, assets.from_lovelace(50))],
    [beneficiary_key],
  )
  spend(input, d, Claim, tx)
}

// 7. Claim by a non-beneficiary is rejected.
test rejects_claim_by_non_beneficiary() fail {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = tx_with(
    1500,
    [input],
    [output_with(datum(), assets.from_lovelace(50))],
    [locker_key],
  )
  spend(input, datum(), Claim, tx)
}

// --------------------------------------------------------- SetPaused: passes

// 5a. SetPaused by the guardian with a value-preserving continuation.
test set_paused_by_guardian_ok() {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = tx_with(
    1500,
    [input],
    [output_with(datum_paused(True), assets.from_lovelace(100))],
    [guardian_key],
  )
  spend(input, datum(), SetPaused { paused: True }, tx)
}

// Resume: paused -> unpaused by the guardian, value preserved.
test resume_by_guardian_ok() {
  let d = datum_paused(True)
  let input = input_with(d, assets.from_lovelace(100), 0)
  let tx = tx_with(
    1500,
    [input],
    [output_with(datum_paused(False), assets.from_lovelace(100))],
    [guardian_key],
  )
  spend(input, d, SetPaused { paused: False }, tx)
}

// SetPaused preserves every asset, not just ada: a multi-asset schedule
// continued with its full bundle passes.
test set_paused_multi_asset_ok() {
  let vesting = VestingDatum {
    ..vesting_datum(),
    vesting: [
      VestedAsset { policy: "", name: "", total: 100 },
      VestedAsset { policy: token_policy, name: "TOKEN", total: 10 },
    ],
  }
  let d = VestPayDatum { ..datum(), vesting }
  let paused_d = VestPayDatum { ..d, paused: True }
  let locked = assets.from_lovelace(100)
    |> assets.merge(assets.from_asset(token_policy, "TOKEN", 10))
  let input = input_with(d, locked, 0)
  let tx = tx_with(
    1500,
    [input],
    [output_with(paused_d, locked)],
    [guardian_key],
  )
  spend(input, d, SetPaused { paused: True }, tx)
}

// -------------------------------------------------------- SetPaused: rejects

// 5b. SetPaused by a non-guardian is rejected.
test rejects_set_paused_by_non_guardian() fail {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = tx_with(
    1500,
    [input],
    [output_with(datum_paused(True), assets.from_lovelace(100))],
    [beneficiary_key],
  )
  spend(input, datum(), SetPaused { paused: True }, tx)
}

// 5c. SetPaused whose continuation reduces the value is rejected: the
// guardian can pause but never move funds.
test rejects_set_paused_reducing_value() fail {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = tx_with(
    1500,
    [input],
    [output_with(datum_paused(True), assets.from_lovelace(90))],
    [guardian_key],
  )
  spend(input, datum(), SetPaused { paused: True }, tx)
}

// SetPaused that drops a non-ada asset from the continuation is rejected:
// the value check covers every asset in the spent input.
test rejects_set_paused_dropping_token() fail {
  let vesting = VestingDatum {
    ..vesting_datum(),
    vesting: [
      VestedAsset { policy: "", name: "", total: 100 },
      VestedAsset { policy: token_policy, name: "TOKEN", total: 10 },
    ],
  }
  let d = VestPayDatum { ..datum(), vesting }
  let paused_d = VestPayDatum { ..d, paused: True }
  let locked = assets.from_lovelace(100)
    |> assets.merge(assets.from_asset(token_policy, "TOKEN", 10))
  let input = input_with(d, locked, 0)
  let tx = tx_with(
    1500,
    [input],
    [output_with(paused_d, assets.from_lovelace(100))],
    [guardian_key],
  )
  spend(input, d, SetPaused { paused: True }, tx)
}

// SetPaused cannot merge instances: two inputs sharing address+datum with a
// single full-value continuation is rejected (k = 2).
test rejects_set_paused_merge() fail {
  let input0 = input_with(datum(), assets.from_lovelace(100), 0)
  let input1 = input_with(datum(), assets.from_lovelace(100), 1)
  let tx = tx_with(
    1500,
    [input0, input1],
    [output_with(datum_paused(True), assets.from_lovelace(100))],
    [guardian_key],
  )
  spend(input0, datum(), SetPaused { paused: True }, tx)
}

// SetPaused cannot tamper with the vesting schedule inside the datum: a
// continuation whose vesting differs is not a valid continuation.
test rejects_set_paused_tampering_vesting() fail {
  let tampered = VestPayDatum {
    ..datum_paused(True),
    vesting: VestingDatum { ..vesting_datum(), end_time: 1100 },
  }
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = tx_with(
    1500,
    [input],
    [output_with(tampered, assets.from_lovelace(100))],
    [guardian_key],
  )
  spend(input, datum(), SetPaused { paused: True }, tx)
}

// SetPaused continuation carrying a reference script is rejected.
test rejects_set_paused_reference_script() fail {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let continuation = Output {
    ..output_with(datum_paused(True), assets.from_lovelace(100)),
    reference_script: Some(own_script),
  }
  let tx = tx_with(1500, [input], [continuation], [guardian_key])
  spend(input, datum(), SetPaused { paused: True }, tx)
}

// -------------------------------------------------------------------- cancel

// 6b. Cancel after recovery_time by the locker passes.
test cancel_after_recovery_ok() {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = tx_with(3001, [input], [], [locker_key])
  spend(input, datum(), Cancel, tx)
}

// 6a. Cancel before recovery_time is rejected: no early clawback.
test rejects_cancel_before_recovery() fail {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = tx_with(2999, [input], [], [locker_key])
  spend(input, datum(), Cancel, tx)
}

// Cancel by a non-locker is rejected.
test rejects_cancel_by_non_locker() fail {
  let input = input_with(datum(), assets.from_lovelace(100), 0)
  let tx = tx_with(3001, [input], [], [beneficiary_key])
  spend(input, datum(), Cancel, tx)
}

// Pause does not block cancel: a paused schedule can still be recovered by
// the locker after recovery_time (the guardian has no custody).
test cancel_while_paused_ok() {
  let d = datum_paused(True)
  let input = input_with(d, assets.from_lovelace(100), 0)
  let tx = tx_with(3001, [input], [], [locker_key])
  spend(input, d, Cancel, tx)
}
