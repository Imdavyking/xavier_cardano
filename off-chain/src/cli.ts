import { MeshWallet } from "@meshsdk/core";

import { getBundledValidator, hasBundledBlueprint } from "./contract.js";
import { createSettlementContractFromEnv, loadEnv, topupOnDevnet } from "./node.js";

// Runnable entry point for `just dev` / `npm start` and the `lock` / `settle` /
// `refund` commands. It submits real transactions when the blueprint is
// bundled and the required environment variables are present, and degrades to
// guidance otherwise. The blueprint is bundled from ../blueprint/plutus.json
// before this runs (the npm "pre" hooks call scripts/bundle-blueprint.mjs).
//
//   npm start                                     # status: blueprint + env readiness
//   npx tsx src/cli.ts vkh --new                  # generate a wallet + vkh (no network needed)
//   npx tsx src/cli.ts vkh "<24-word mnemonic>"    # vkh for an existing wallet
//   npx tsx src/cli.ts lock <merchantVkh> <lovelace> <minutesUntilDeadline>
//   npx tsx src/cli.ts settle <lockTxHash>         # signs as OPERATOR_MNEMONIC
//   npx tsx src/cli.ts refund <lockTxHash>         # signs as MNEMONIC (buyer)

function printStatus(): void {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log(
      "Build the on-chain component first:  just -f ../on-chain/Justfile build",
    );
    return;
  }

  const vault = getBundledValidator();
  console.log("Bundled on-chain blueprint:");
  console.log(`  settlement_vault (spend): ${vault.length} hex chars`);
  console.log("");

  const env = loadEnv();
  if (env.ok) {
    console.log("Environment ready.");
    console.log("Run a transaction:");
    console.log("  npx tsx src/cli.ts lock <merchantVkh> <lovelace> <minutesUntilDeadline>");
    console.log("  npx tsx src/cli.ts settle <lockTxHash>   (needs OPERATOR_MNEMONIC)");
    console.log("  npx tsx src/cli.ts refund <lockTxHash>   (needs MNEMONIC, after deadline)");
  } else {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
  }
}

function requireEnv(mnemonicEnvVar: "MNEMONIC" | "OPERATOR_MNEMONIC" = "MNEMONIC") {
  if (!hasBundledBlueprint()) {
    throw new Error(
      "No blueprint bundled. Build on-chain first: " +
        "just -f ../on-chain/Justfile build",
    );
  }
  const env = loadEnv(mnemonicEnvVar);
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. ` +
        "See .env.example.",
    );
  }
  return env.env;
}

async function lock(merchantVkh: string, lovelace: string, minutesUntilDeadline: string): Promise<void> {
  const env = requireEnv("MNEMONIC");
  const { contract, wallet, provider } = await createSettlementContractFromEnv({ env });

  // On a local devnet, top the wallet up from the faucet so a fresh wallet has
  // funds + collateral. Amount is in ADA. No-op (and not needed) on Blockfrost.
  const address = await wallet.getChangeAddress();
  const topped = await topupOnDevnet(provider, address, "10000"); // 10,000 ADA
  if (topped) console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);

  const deadline = new Date(Date.now() + Number(minutesUntilDeadline) * 60_000);
  const built = await contract.lock(merchantVkh, deadline, BigInt(lovelace));
  await built.sign(); // the wallet signs
  await built.submit();
  const { txHash } = built;

  console.log(`Locked ${lovelace} lovelace for merchant ${merchantVkh}.`);
  console.log(`  tx: ${txHash}`);
  console.log(`  deadline: ${deadline.toISOString()}`);
  console.log("Once confirmed, the operator settles it with:");
  console.log(`  npx tsx src/cli.ts settle ${txHash}`);
  console.log("Or, after the deadline, the buyer reclaims it with:");
  console.log(`  npx tsx src/cli.ts refund ${txHash}`);
}

async function settle(lockTxHash: string): Promise<void> {
  const env = requireEnv("OPERATOR_MNEMONIC");
  const { contract } = await createSettlementContractFromEnv({ env });

  const vaultUtxo = await contract.getVaultUtxo(lockTxHash);
  if (vaultUtxo === undefined) {
    throw new Error(
      `No vault UTxO (output with an inline datum) found in tx ${lockTxHash}.`,
    );
  }

  const built = await contract.settle(vaultUtxo);
  await built.sign();
  await built.submit();
  const { txHash } = built;

  console.log("Settled: funds released to the merchant.");
  console.log(`  tx: ${txHash}`);
}

async function refund(lockTxHash: string): Promise<void> {
  const env = requireEnv("MNEMONIC");
  const { contract } = await createSettlementContractFromEnv({ env });

  const vaultUtxo = await contract.getVaultUtxo(lockTxHash);
  if (vaultUtxo === undefined) {
    throw new Error(
      `No vault UTxO (output with an inline datum) found in tx ${lockTxHash}.`,
    );
  }

  const built = await contract.refund(vaultUtxo);
  await built.sign();
  await built.submit();
  const { txHash } = built;

  console.log("Refunded: funds released back to the buyer.");
  console.log(`  tx: ${txHash}`);
}

/**
 * Print the verification-key hash for a mnemonic, without needing a provider
 * or network connection. Used to fill in OPERATOR_VKH, or to find a
 * buyer's/merchant's vkh for `lock`.
 *
 *   npx tsx src/cli.ts vkh "word1 word2 ... word24"
 *   npx tsx src/cli.ts vkh --new     # also generate a fresh mnemonic
 */
async function vkh(words: string, generateNew: boolean): Promise<void> {
  const brewed = generateNew ? MeshWallet.brew() : words.trim().split(/\s+/);
  const mnemonic = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: undefined as never,
    submitter: undefined as never,
    key: { type: "mnemonic", words: mnemonic },
  });
  await wallet.init();
  const { resolvePaymentKeyHash } = await import("@meshsdk/core");
  const address = await wallet.getChangeAddress();
  const hash = resolvePaymentKeyHash(address);

  if (generateNew) {
    console.log(`mnemonic: ${mnemonic.join(" ")}`);
  }
  console.log(`address:  ${address}`);
  console.log(`vkh:      ${hash}`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      printStatus();
      break;
    case "lock":
      if (args.length < 3) {
        throw new Error("usage: lock <merchantVkh> <lovelace> <minutesUntilDeadline>");
      }
      await lock(args[0]!, args[1]!, args[2]!);
      break;
    case "settle":
      if (args.length < 1) {
        throw new Error("usage: settle <lockTxHash>");
      }
      await settle(args[0]!);
      break;
    case "refund":
      if (args.length < 1) {
        throw new Error("usage: refund <lockTxHash>");
      }
      await refund(args[0]!);
      break;
    case "vkh":
      if (args[0] === "--new") {
        await vkh("", true);
      } else if (args.length >= 1) {
        await vkh(args.join(" "), false);
      } else {
        throw new Error('usage: vkh "<24-word mnemonic>"   or   vkh --new');
      }
      break;
    default:
      throw new Error(`Unknown command "${command}". Use: status | lock | settle | refund`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
