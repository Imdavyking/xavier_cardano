# Settlement Vault

a buyer pays fiat, Xavier's backend confirms the payment off-chain and sponsors a
gas-free settlement transaction that pays the merchant in a stablecoin) to
Cardano's eUTxO model.

## Actors

- **Buyer** — locks funds for a specific merchant and order.
- **Merchant** — the intended recipient of a settled order.
- **Settlement operator** — a single, trusted off-chain party (mirroring
  Xavier's backend/treasury role: it watches a fiat payment provider's
  webhook, e.g. Paystack/Stripe, and signals on-chain once a payment clears).
  The vault validator is **parameterised** by the operator's verification-key
  hash, so one deployed script serves every buyer/merchant pair.

## Assets

Lovelace (ADA), for this hackathon build. The same mechanism settles a native
stablecoin (e.g. iUSD, DJED): swap the `assets.lovelace_of` calls in the
validator for `assets.quantity_of(value, policy_id, asset_name)` — the
signer/deadline/payout checks are unchanged.

## Validator: `settlement_vault` (`on-chain/validators/settlement_vault.ak`)

**Parameter:** `operator: VerificationKeyHash`

**Datum** (`SettlementDatum`, set once when the buyer locks funds):

| field      | type                 | meaning                                            |
|------------|----------------------|-----------------------------------------------------|
| `buyer`    | `VerificationKeyHash`| who gets refunded if settlement never happens       |
| `merchant` | `VerificationKeyHash`| who gets paid on settlement                         |
| `deadline` | `Int` (POSIX ms)     | the cutoff between "operator may settle" and "buyer may refund" |

**Redeemer** (`SettlementAction`): `Settle | Refund`

### `Settle`

Enforced:

1. The transaction is signed by `operator`.
2. The transaction's validity range is **entirely before** `deadline`.
3. Some output pays **at least** the vault's own locked lovelace to
   `merchant`'s plain verification-key address.

### `Refund`

Enforced:

1. The transaction is signed by `buyer`.
2. The transaction's validity range is **not entirely before** `deadline`
   (i.e. at or after it).
3. Some output pays **at least** the vault's own locked lovelace to
   `buyer`'s plain verification-key address.

## Transactions

### Lock

- **Input:** buyer's funds (ordinary UTxOs).
- **Output:** a new UTxO at the vault's script address, carrying
  `SettlementDatum` as an **inline datum**, holding the agreed lovelace.
- No script execution — this is an ordinary payment to the script address.

### Settle

- **Input:** the vault UTxO (spent with redeemer `Settle`).
- **Signer:** operator.
- **Validity range:** upper-bounded, strictly before `deadline`.
- **Output:** the locked lovelace to merchant's plain address (change, if
  any, back to whoever pays the settle transaction's fee — the operator).

### Refund

- **Input:** the vault UTxO (spent with redeemer `Refund`).
- **Signer:** buyer.
- **Validity range:** lower-bounded, at or after `deadline`.
- **Output:** the locked lovelace to buyer's plain address.

## Invariants

- **Funds are never stuck.** Every vault UTxO is spendable by exactly one of
  two paths (`Settle` before the deadline, `Refund` at/after it), and those
  two windows are complements of each other on the time axis — there is no
  gap where neither applies, and no overlap where both could apply to the
  same transaction's validity range.
- **Only the two named parties can move funds**, and only to themselves: the
  operator can only move funds to the merchant named in the datum (never to
  itself or anyone else); the buyer can only move funds back to itself.
- **The operator cannot front-run the deadline** to redirect funds after it
  passes — `Settle`'s own validity-range check (strictly before `deadline`)
  fails from that point on, and only `Refund` (buyer-only) succeeds.
- **The locked amount cannot be skimmed.** The payout check requires the
  destination output to carry at least the vault input's own lovelace; the
  transaction balance rule (enforced by the ledger, not the validator) then
  prevents the difference from being siphoned elsewhere, since any lovelace
  not accounted for in outputs would make the transaction unbalanced.

## Deliberate simplifications (hackathon scope)

- **One global operator**, not a per-order allowlist or multisig. A
  production version would likely replace the single `operator` parameter
  with a quorum (e.g. a multi-sig settlement committee) or a staking-style
  registration flow.
- **No partial settlement.** Xavier's real flow can release funds across
  several tranches; this vault settles the full locked amount in one
  transaction. Milestone-based release is a natural extension (see
  `AGENTS.md`'s "Escrow with milestone release" alternative scope).
- **No on-chain fiat-payment proof.** The operator's signature stands in for
  the off-chain fiat-payment confirmation (the webhook check Xavier's backend
  performs) — exactly as Xavier's own backend-signed settlement already does
  off-chain, just moved on-chain for the authorization step itself.


<!-- https://youtube.com/shorts/yrYFpkapl3c -->
<!-- https://xavier-cardano-two.vercel.app/ -->