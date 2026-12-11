# Preprod deployment

This sandbox's network can't reach `blockfrost.io` (its outbound network is
locked to package registries only), so these steps are written to run on your
own machine, where that's not an issue. Everything below is exactly what
`README.md` references as "the exact run used for this submission" — fill in
the blanks as you go and copy the results back into `README.md`'s Script
address & policy ID table.

## 1. Build the blueprint

```bash
just build
```

Confirms `on-chain` compiles and writes `blueprint/plutus.json`, and that
`off-chain` bundles it (`off-chain/src/blueprint.generated.ts`).

## 2. Configure

```bash
cd off-chain
cp .env.example .env.local
```

Edit `.env.local`:

```bash
CARDANO_NETWORK=preprod
BLOCKFROST_PROJECT_ID=<your preprod Blockfrost project id>   # starts with "preprod"
# (or DEMETER_API_KEY=<your Demeter key>, if you're using Demeter instead)
```

Leave `MNEMONIC`, `OPERATOR_MNEMONIC`, `OPERATOR_VKH` blank for now — step 3
fills them in.

## 3. Generate wallets

```bash
npx tsx src/cli.ts vkh --new   # → buyer
npx tsx src/cli.ts vkh --new   # → operator
npx tsx src/cli.ts vkh --new   # → merchant
```

Each prints a mnemonic, address, and vkh. Save all three. In `.env.local`:

```bash
MNEMONIC="<buyer's 24 words>"
OPERATOR_MNEMONIC="<operator's 24 words>"
OPERATOR_VKH=<operator's vkh>
```

## 4. Fund the buyer and operator wallets

Both need test ADA on **preprod** (the merchant doesn't — it only ever
receives). Use the
[Cardano preprod faucet](https://docs.cardano.org/cardano-testnets/tools/faucet/)
with the buyer's and operator's addresses (printed in step 3). The operator
needs funds too — it pays its own settle transaction's fee. A few hundred
test ADA each is plenty.

Wait ~1–2 minutes after each faucet request, then confirm:

```bash
npx tsx src/cli.ts status
```

("Environment ready" means `.env.local` is complete; it doesn't check
balances — if `lock` fails with "UTxO Balance Insufficient", the faucet
request hasn't landed yet.)

## 5. Lock, settle, refund

```bash
npx tsx src/cli.ts lock <merchantVkh> 5000000 10   # lock 5 ADA, 10-minute deadline
# → prints the lock tx hash and the vault's script address
```

Wait for it to confirm (check on
[Cardanoscan preprod](https://preprod.cardanoscan.io/) or
[CExplorer preprod](https://preprod.cexplorer.io/)), then:

```bash
npx tsx src/cli.ts settle <lockTxHash>
# → prints the settle tx hash; confirm the merchant's address received 5 ADA
```

To also demonstrate the refund path, repeat `lock` with a 1-minute deadline,
wait for it to pass, then:

```bash
npx tsx src/cli.ts refund <lockTxHash>
```

## 6. Record the results

Fill in `README.md`'s table with:

- **Operator vkh** (from step 3)
- **Script address** — printed by `npx tsx src/cli.ts status`, or at the top
  of any `lock`/`settle`/`refund` output
- **Lock tx hash** and **settle tx hash** (step 5) — link them on
  [preprod.cardanoscan.io](https://preprod.cardanoscan.io/) in the README
  so reviewers can verify on-chain directly

## 7. Push

```bash
git add -A
git commit -m "feat: preprod deployment — <operator vkh short>"
git push
```

Double-check the repo is public and its first commit is still the
`cardano-init` scaffold (`git log --oneline | tail -1`) before the 13 Dec
18:00 UTC deadline.
