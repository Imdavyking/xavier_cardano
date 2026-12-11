use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use aiken/interval
use cardano/address
use cardano/assets
use cardano/transaction.{Input, Output, OutputReference, Transaction, placeholder}
use helpers.{mock_input, mock_output_reference}

// ------------------------- SETTLEMENT VAULT ------------------------------------
// ------------------------------------------------------------------------------
//
// Merchant settlement vault.
//
// A buyer's off-chain (fiat) payment is verified by a trusted settlement
// operator, mirroring the role Xavier's treasury/backend plays off-chain
// today: it watches a Paystack/Stripe webhook, then moves on-chain funds.
// Here, the buyer locks funds at this validator for a specific merchant; the
// operator later authorises either:
//
//   - `Settle`, before the deadline: pay the locked funds to the merchant,
//     once the operator has confirmed the fiat payment cleared, or
//   - `Refund`, at or after the deadline: the buyer reclaims their funds if
//     settlement never happened (operator unreachable, payment disputed,
//     merchant abandoned the order, etc).
//
// Scope note: this vault is denominated in lovelace (ADA) for the hackathon
// devnet/preprod build. Swapping the settlement currency for a native
// stablecoin (e.g. iUSD, DJED) only changes `locked_quantity` below to read
// `assets.quantity_of(value, policy_id, asset_name)` instead of
// `assets.lovelace_of(value)` — the signer/deadline/payout checks are
// unchanged.

/// Who can release funds to the merchant: the settlement operator's key.
/// Parameterising the validator by this key is what lets a single deployed
/// script serve every buyer/merchant pair without re-deploying per order.
pub type SettlementDatum {
  buyer: VerificationKeyHash,
  merchant: VerificationKeyHash,
  /// POSIX time in milliseconds. Before this, only the operator can settle.
  /// At or after this, only the buyer can refund.
  deadline: Int,
}

pub type SettlementAction {
  Settle
  Refund
}

validator settlement_vault(operator: VerificationKeyHash) {
  spend(
    datum: Option<SettlementDatum>,
    redeemer: SettlementAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(SettlementDatum { buyer, merchant, deadline }) = datum

    let Transaction { inputs, outputs, extra_signatories, validity_range, .. } =
      tx

    let locked_lovelace = locked_lovelace_at(inputs, own_ref)

    when redeemer is {
      Settle -> {
        let signed_by_operator = list.has(extra_signatories, operator)
        let before_deadline = interval.is_entirely_before(validity_range, deadline)
        let merchant_paid = pays_at_least(outputs, merchant, locked_lovelace)
        signed_by_operator && before_deadline && merchant_paid
      }
      Refund -> {
        let signed_by_buyer = list.has(extra_signatories, buyer)
        let at_or_after_deadline =
          !interval.is_entirely_before(validity_range, deadline)
        let buyer_refunded = pays_at_least(outputs, buyer, locked_lovelace)
        signed_by_buyer && at_or_after_deadline && buyer_refunded
      }
    }
  }

  else(_) {
    fail
  }
}

// ------------------------------- HELPERS ---------------------------------------
// ------------------------------------------------------------------------------

/// The lovelace quantity held by the vault's own input (the UTxO this
/// validator is guarding), identified by its `OutputReference`.
fn locked_lovelace_at(inputs: List<Input>, own_ref: OutputReference) -> Int {
  expect Some(own_input) =
    list.find(inputs, fn(input) { input.output_reference == own_ref })
  assets.lovelace_of(own_input.output.value)
}

/// Whether at least one output pays `min_lovelace` or more to the plain
/// verification-key address of `vkh` (no stake part — matches how the vault
/// is funded off-chain; see off-chain/src/contract.ts).
fn pays_at_least(
  outputs: List<Output>,
  vkh: VerificationKeyHash,
  min_lovelace: Int,
) -> Bool {
  let target = address.from_verification_key(vkh)
  list.any(
    outputs,
    fn(output) {
      output.address == target && assets.lovelace_of(output.value) >= min_lovelace
    },
  )
}

// --------------------------------- TESTS --------------------------------------
// ------------------------------------------------------------------------------

const test_operator: VerificationKeyHash =
  #"00000000000000000000000000000000000000000000000000000001"

const test_buyer: VerificationKeyHash =
  #"00000000000000000000000000000000000000000000000000000002"

const test_merchant: VerificationKeyHash =
  #"00000000000000000000000000000000000000000000000000000003"

const test_deadline = 1_000_000

fn test_datum() -> SettlementDatum {
  SettlementDatum { buyer: test_buyer, merchant: test_merchant, deadline: test_deadline }
}

fn vault_input(lovelace: Int) -> Input {
  let base = mock_input(mock_output_reference(0))
  Input {
    ..base,
    output: Output { ..base.output, value: assets.from_lovelace(lovelace) },
  }
}

fn paying_output(vkh: VerificationKeyHash, lovelace: Int) -> Output {
  Output {
    address: address.from_verification_key(vkh),
    value: assets.from_lovelace(lovelace),
    datum: transaction.NoDatum,
    reference_script: None,
  }
}

test success_settle_before_deadline() {
  let own_ref = mock_output_reference(0)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [vault_input(5_000_000)],
      outputs: [paying_output(test_merchant, 5_000_000)],
      extra_signatories: [test_operator],
      validity_range: interval.before(test_deadline - 1),
    }
  settlement_vault.spend(test_operator, Some(test_datum()), Settle, own_ref, tx)
}

test fail_settle_without_operator_signature() fail {
  let own_ref = mock_output_reference(0)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [vault_input(5_000_000)],
      outputs: [paying_output(test_merchant, 5_000_000)],
      extra_signatories: [],
      validity_range: interval.before(test_deadline - 1),
    }
  settlement_vault.spend(test_operator, Some(test_datum()), Settle, own_ref, tx)
}

test fail_settle_after_deadline() fail {
  let own_ref = mock_output_reference(0)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [vault_input(5_000_000)],
      outputs: [paying_output(test_merchant, 5_000_000)],
      extra_signatories: [test_operator],
      validity_range: interval.after(test_deadline),
    }
  settlement_vault.spend(test_operator, Some(test_datum()), Settle, own_ref, tx)
}

test fail_settle_underpays_merchant() fail {
  let own_ref = mock_output_reference(0)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [vault_input(5_000_000)],
      outputs: [paying_output(test_merchant, 1_000_000)],
      extra_signatories: [test_operator],
      validity_range: interval.before(test_deadline - 1),
    }
  settlement_vault.spend(test_operator, Some(test_datum()), Settle, own_ref, tx)
}

test success_refund_after_deadline() {
  let own_ref = mock_output_reference(0)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [vault_input(5_000_000)],
      outputs: [paying_output(test_buyer, 5_000_000)],
      extra_signatories: [test_buyer],
      validity_range: interval.after(test_deadline),
    }
  settlement_vault.spend(test_operator, Some(test_datum()), Refund, own_ref, tx)
}

test fail_refund_before_deadline() fail {
  let own_ref = mock_output_reference(0)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [vault_input(5_000_000)],
      outputs: [paying_output(test_buyer, 5_000_000)],
      extra_signatories: [test_buyer],
      validity_range: interval.before(test_deadline - 1),
    }
  settlement_vault.spend(test_operator, Some(test_datum()), Refund, own_ref, tx)
}

test fail_refund_without_buyer_signature() fail {
  let own_ref = mock_output_reference(0)
  let tx =
    Transaction {
      ..placeholder,
      inputs: [vault_input(5_000_000)],
      outputs: [paying_output(test_buyer, 5_000_000)],
      extra_signatories: [],
      validity_range: interval.after(test_deadline),
    }
  settlement_vault.spend(test_operator, Some(test_datum()), Refund, own_ref, tx)
}
