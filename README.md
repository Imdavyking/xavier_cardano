# Xavier Settlement Vault (Cardano)

A Cardano port of [Xavier](https://github.com/Imdavyking/xavier)'s merchant
settlement concept — buyer pays, a trusted operator confirms off-chain and
releases on-chain funds to the merchant — for **alwaystrue.io's Cardano
hackathon**. Built fresh for the hackathon with
[cardano-init](https://github.com/input-output-hk/cardano-init); see
[`spec/settlement-vault.md`](spec/settlement-vault.md) for the full protocol
spec and [`AGENTS.md`](AGENTS.md) for the generated project's architecture.

## Team

- Dave ([Imdavyking](https://github.com/Imdavyking))

## Overview

A buyer locks ADA at a script address for a specific merchant and deadline. A
single trusted **settlement operator** — standing in for the off-chain
fiat-payment confirmation Xavier's own backend performs today (watching a
Paystack/Stripe webhook) — can release those funds to the merchant any time
before the deadline. If settlement never happens, the buyer reclaims their
own funds at or after the deadline. See
[`spec/settlement-vault.md`](spec/settlement-vault.md) for the full
actors/datum/redeemer/invariants write-up.

```
buyer ──lock──> [vault UTxO: buyer, merchant, deadline] ──settle (operator, before deadline)──> merchant
                                                        └──refund (buyer, at/after deadline)──> buyer
```

- **On-chain** (`on-chain/`, Aiken): `validators/settlement_vault.ak` — one
  spending validator, parameterised by the operator's verification-key hash.
  7 unit tests.
- **Off-chain** (`off-chain/`, MeshJS/TypeScript): `src/contract.ts` is the
  framework-agnostic library (`SettlementContract`: `lock`, `settle`,
  `refund`); `src/node.ts` + `src/cli.ts` are a runnable backend/CLI on top of
  it. 3 unit tests (offline script/address derivation) + 2 devnet integration
  tests (full lock→settle and lock→refund round-trips).
- **Devnet** (`devnet/`, Yaci DevKit): local throwaway chain for development
  and the integration tests above.

## Script address & policy ID

No minting policy — this protocol is a single spending validator, no tokens
are minted.

| Network | Operator vkh | Script address | Tx proof |
|---|---|---|---|
| preprod | `<OPERATOR_VKH>` | `<vault address — printed by \`npx tsx src/cli.ts status\` once .env.local is set>` | lock: `<txHash>` · settle: `<txHash>` |

_(Filled in after the preprod deployment below — see `PREPROD.md` for the
exact run used for this submission.)_

## Quick start

```bash
just build    # on-chain (writes blueprint/plutus.json) → off-chain (bundles it)
just test     # unit tests for both, + devnet integration tests end-to-end
just clean
```

`just test` runs the on-chain and off-chain unit tests standalone, then
`just test-integration` spins up a throwaway Yaci devnet, runs the two
off-chain integration tests (a full lock→settle and a full lock→refund
against it), and tears it down — no manual setup needed.

## Running it yourself (devnet)

```bash
just -f devnet/Justfile dev          # starts a persistent local devnet, writes INDEXER_URL to .env
cd off-chain
npx tsx src/cli.ts vkh --new         # generate a buyer wallet + mnemonic + vkh
npx tsx src/cli.ts vkh --new         # generate an operator wallet + mnemonic + vkh
npx tsx src/cli.ts vkh --new         # generate a merchant wallet (just need its vkh)
# put the buyer mnemonic in off-chain/.env.local as MNEMONIC, the operator
# mnemonic as OPERATOR_MNEMONIC, and the operator vkh as OPERATOR_VKH
# (copy off-chain/.env.example to off-chain/.env.local first)

npx tsx src/cli.ts lock <merchantVkh> 5000000 3   # lock 5 ADA, 3-minute deadline
npx tsx src/cli.ts settle <lockTxHash>            # operator releases it to the merchant
# or, after the deadline passes:
npx tsx src/cli.ts refund <lockTxHash>            # buyer reclaims it
```

On a local devnet, `lock` auto-funds the buyer wallet from the devnet's
faucet — no manual top-up needed.

## Frontend

A demo storefront (`frontend/`, Vite + React + Tailwind + MeshJS), styled
after Xavier's original demo store but built fresh for this contract: a buyer
connects a CIP-30 wallet (Eternl, Lace, Nami, ...) and locks ADA at the vault
by clicking "Pay" on a product; the badge changes to "Locked" with a link to
the lock transaction. The operator then runs `settle` (or `refund`) from the
off-chain CLI as shown above — the frontend only covers the buyer's side of
the flow, matching the contract's own actors.

```bash
cp frontend/.env.example frontend/.env.local   # fill in VITE_BLOCKFROST_PROJECT_ID, VITE_OPERATOR_VKH, VITE_MERCHANT_VKH
just -f frontend/Justfile dev                  # http://localhost:5173
```

`VITE_OPERATOR_VKH` must match the `OPERATOR_VKH` used on the off-chain side
(same script parameter, so the same vault address), and `VITE_MERCHANT_VKH`
is whichever merchant wallet's `vkh` you generated for the demo. `just build`
/ `just test` build and typecheck the frontend too (`build-frontend`/
`test-frontend`, after `build-off-chain` since it's imported as a `file:`
dependency).

## Preprod

See [`PREPROD.md`](PREPROD.md) for exact deployment steps and the
`.env.example` → `.env.local` configuration used, including which provider
key is required (a [Blockfrost](https://blockfrost.io) preprod project id, or
a [Demeter](https://demeter.run) key) and how to fund wallets from the
[preprod faucet](https://docs.cardano.org/cardano-testnets/tools/faucet/).

## Architecture (generated by cardano-init)

```
xavier_cardano/
├── Justfile                    # Task orchestration
├── AGENTS.md                   # Guidance for AI coding agents (CLAUDE.md imports it)
├── on-chain/                   # Aiken — validators/settlement_vault.ak
├── off-chain/                  # MeshJS (TypeScript) — src/contract.ts, node.ts, cli.ts
├── devnet/                     # Yaci DevKit (TypeScript)
├── blueprint/                  # CIP-57 Plutus blueprint (plutus.json, built by on-chain)
├── spec/                       # Protocol specification — spec/settlement-vault.md
├── PREPROD.md                  # Preprod deployment steps + results
└── README.md
```

`build`, `test`, and `clean` run from the top level; see `AGENTS.md` for the
full interface contract (the `blueprint/` + `.env` seam) between components.
