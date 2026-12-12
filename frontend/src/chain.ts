import type { BlockfrostProvider, NetworkInput, YaciProvider } from "@meshsdk/core";
// Runtime values come from the pre-bundled facade, not @meshsdk/core
// directly — see scripts/bundle-mesh.mjs for why.
import { BlockfrostProvider as BlockfrostProviderImpl, customNetwork, YaciProvider as YaciProviderImpl } from "./generated/mesh-bundle.js";

import { env } from "./env.js";

// Browser-side mirror of off-chain/src/node.ts's provider/network resolution
// (that module can't be imported here — it pulls in `node:fs` via dotenv).
// Same connection-seam idea, read from VITE_-prefixed env vars instead of
// process.env: a local devnet (VITE_INDEXER_URL) wins over a hosted
// Blockfrost project id, so this storefront can be pointed at
// `just -f devnet/Justfile dev` for a free, instant-finality demo, or at
// preprod for the real thing.

export type ChainProvider = BlockfrostProvider | YaciProvider;

/** Construct whichever provider the configured environment points at. */
export function createProvider(): ChainProvider {
  if (env.indexerUrl) return new YaciProviderImpl(env.indexerUrl);
  if (!env.blockfrostProjectId) {
    throw new Error(
      "No chain provider configured. Set VITE_BLOCKFROST_PROJECT_ID (or VITE_INDEXER_URL for a local devnet) in frontend/.env.local.",
    );
  }
  // A native Blockfrost project id: Mesh resolves the base URL and network
  // from the id's own prefix (e.g. "preprod...").
  return new BlockfrostProviderImpl(env.blockfrostProjectId);
}

/**
 * The network to build transactions for. A public network is known by name.
 * A local devnet is described as a `customNetwork` with its own slot clock,
 * read from the devnet's own `/genesis` and latest block (see
 * off-chain/src/node.ts's `resolveNetwork` for the identical logic).
 */
export async function resolveNetwork(provider: ChainProvider): Promise<NetworkInput> {
  if (!(provider instanceof YaciProviderImpl)) return env.network;

  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0) slotLengthMs = Number(genesis.slot_length) * 1000;
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // No genesis endpoint (Yaci Store): keep the devnet default of 1 s slots.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block to derive its slot timing");
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}

/** A preprod/preview/mainnet explorer link for a transaction hash. */
export function explorerTxUrl(txHash: string): string | undefined {
  if (env.indexerUrl) return undefined; // no public explorer for a local devnet
  const subdomain = env.network === "mainnet" ? "" : `${env.network}.`;
  return `https://${subdomain}cardanoscan.io/transaction/${txHash}`;
}
