import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  MeshWallet,
  pubKeyAddress,
  resolvePaymentKeyHash,
  serializeAddressObj,
  YaciProvider,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { hasBundledBlueprint, SettlementContract } from "./contract.js";
import { resolveNetwork } from "./node.js";

// End-to-end integration test: lock→settle and lock→refund round-trips
// against a real local devnet (Yaci DevKit). It is gated so it runs ONLY when
// a devnet is available and the on-chain blueprint has been built:
//
//   • INDEXER_URL — written to ../.env by `just -f test/Justfile dev`, or
//     exported by the testing component's ephemeral `just test`.
//   • a bundled blueprint — produced by the on-chain `just build`.
//
// Otherwise it skips, so `just test` stays green with no devnet. This file ends
// in `.test.ts`, so it is excluded from the library build (tsconfig) and never
// reaches the importable package — only the unit-tested `contract.ts` does.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// When set (by the end-to-end CI smoke test), a skip is a failure — but only
// once a devnet is actually live (INDEXER_URL set). The top-level `just test`
// also runs this suite standalone with no devnet (blank INDEXER_URL) before the
// devnet phase; that skip is expected and must stay green. So strict mode fails
// only when the devnet is up yet the round-trip still can't run (e.g. the
// on-chain blueprint wasn't bundled) — a real, actionable breakage.
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Settlement vault round-trip on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error(
        "Devnet is live but no bundled blueprint — build the on-chain component first.",
      );
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Poll `fn` until `ok(result)` or we run out of tries. */
async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

/**
 * Wait until a submitted tx is on-chain (its outputs are queryable). The
 * indexer returns 404 for a not-yet-included tx, so tolerate errors and retry.
 */
async function confirmed(
  provider: YaciProvider,
  txHash: string,
  tries = 60,
  ms = 1000,
): Promise<void> {
  for (let i = 0; i < tries; i++) {
    try {
      const utxos = await provider.fetchUTxOs(txHash);
      if (utxos.length > 0) return;
    } catch {
      // not indexed yet — keep waiting
    }
    await wait(ms);
  }
  throw new Error(`tx ${txHash} was not confirmed on the devnet in time`);
}

/** A fresh, faucet-funded wallet on the given provider. */
async function freshFundedWallet(provider: YaciProvider): Promise<MeshWallet> {
  // brew() returns the mnemonic words; tolerate string or string[].
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  const address = await wallet.getChangeAddress();

  // Fund from the faucet: a small UTxO usable as collateral + a large one to
  // spend. NOTE: Yaci's topup amount is in ADA, not lovelace. Wait until both
  // UTxOs are indexed before building a transaction.
  await provider.addressTopup(address, "10"); // 10 ADA (collateral)
  await provider.addressTopup(address, "10000"); // 10,000 ADA (funds)
  await poll(
    () => provider.fetchAddressUTxOs(address),
    (utxos) => utxos.length >= 2,
  );
  return wallet;
}

(canRun ? describe : describe.skip)("Settlement vault round-trip on a Yaci devnet", () => {
  it("locks funds, then the operator settles them to the merchant", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    const buyer = await freshFundedWallet(provider);
    // The operator pays the settle tx's own fee — mirroring Xavier's backend
    // sponsoring settlement gas — so it needs its own funded wallet too.
    const operator = await freshFundedWallet(provider);
    const merchant = await freshFundedWallet(provider);

    const operatorVkh = resolvePaymentKeyHash(await operator.getChangeAddress());
    const merchantVkh = resolvePaymentKeyHash(await merchant.getChangeAddress());

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: [],
        operatorVkh,
      },
      provider,
    );

    const buyerContract = new SettlementContract({
      provider,
      network,
      wallet: buyer,
      operatorVkh,
      networkId: 0,
    });
    const operatorContract = new SettlementContract({
      provider,
      network,
      wallet: operator,
      operatorVkh,
      networkId: 0,
    });

    // Lock 5 ADA for the merchant. Kept inside ~5 minutes: this devnet's tiny
    // epochs (10 minutes, 300-slot safe zone) make the ledger reject a
    // validity upper bound further out as "PastHorizon" — a devnet-config
    // artifact, not a validator issue (preprod/mainnet's safe zone is hours).
    const deadline = new Date(Date.now() + 3 * 60_000); // +3 minutes
    const lock = await buyerContract.lock(merchantVkh, deadline, 5_000_000n);
    await lock.sign();
    await lock.submit();
    await confirmed(provider, lock.txHash);

    const vaultUtxo = await buyerContract.getVaultUtxo(lock.txHash);
    expect(vaultUtxo, "the lock tx should produce a vault UTxO").toBeDefined();

    // Settle: the operator releases the locked funds to the merchant.
    const settle = await operatorContract.settle(vaultUtxo!);
    await settle.sign();
    await settle.submit();
    await confirmed(provider, settle.txHash);
    expect(settle.txHash).toMatch(/^[0-9a-f]{64}$/);

    // The validator pays a plain verification-key address (no stake part —
    // see address.from_verification_key in settlement_vault.ak), which
    // differs from the merchant wallet's own base address. Check the actual
    // payout destination directly, on the settle tx's own outputs.
    const merchantPlainAddress = serializeAddressObj(pubKeyAddress(merchantVkh), 0);
    const settleOutputs = await provider.fetchUTxOs(settle.txHash);
    const merchantPayout = settleOutputs.find(
      (u) => u.output.address === merchantPlainAddress,
    );
    expect(merchantPayout, "the settle tx should pay the merchant's plain address").toBeDefined();
    expect(
      merchantPayout!.output.amount.find((a) => a.unit === "lovelace")?.quantity,
    ).toBe("5000000");
  }, 180_000);

  it("locks funds with a past deadline, then the buyer refunds them", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    const buyer = await freshFundedWallet(provider);
    const operator = await freshFundedWallet(provider);

    const operatorVkh = resolvePaymentKeyHash(await operator.getChangeAddress());
    const merchantVkh = operatorVkh; // irrelevant to this path; any valid hash works

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: [],
        operatorVkh,
      },
      provider,
    );

    const buyerContract = new SettlementContract({
      provider,
      network,
      wallet: buyer,
      operatorVkh,
      networkId: 0,
    });

    const buyerVkh = resolvePaymentKeyHash(await buyer.getChangeAddress());

    // Lock with a deadline already in the past, so refund is immediately valid.
    const pastDeadline = new Date(Date.now() - 60_000);
    const lock = await buyerContract.lock(merchantVkh, pastDeadline, 5_000_000n);
    await lock.sign();
    await lock.submit();
    await confirmed(provider, lock.txHash);

    const vaultUtxo = await buyerContract.getVaultUtxo(lock.txHash);
    expect(vaultUtxo, "the lock tx should produce a vault UTxO").toBeDefined();

    const refund = await buyerContract.refund(vaultUtxo!);
    await refund.sign();
    await refund.submit();
    await confirmed(provider, refund.txHash);
    expect(refund.txHash).toMatch(/^[0-9a-f]{64}$/);

    // As in the settle test: the validator pays the buyer's plain
    // verification-key address, not their wallet's own base address.
    const buyerPlainAddress = serializeAddressObj(pubKeyAddress(buyerVkh), 0);
    const refundOutputs = await provider.fetchUTxOs(refund.txHash);
    const buyerPayout = refundOutputs.find(
      (u) => u.output.address === buyerPlainAddress,
    );
    expect(buyerPayout, "the refund tx should pay the buyer's plain address").toBeDefined();
    expect(
      buyerPayout!.output.amount.find((a) => a.unit === "lovelace")?.quantity,
    ).toBe("5000000");
  }, 180_000);
});
