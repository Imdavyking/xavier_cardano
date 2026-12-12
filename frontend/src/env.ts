// Frontend configuration, read from Vite env vars (import.meta.env.VITE_*).
// Copy .env.example to .env.local and fill these in before `just -f
// frontend/Justfile dev`. All VITE_-prefixed vars are inlined into the
// client bundle at build time, so only ever put a TESTNET key here — never
// a mainnet one, and never a wallet mnemonic (buyers sign with their own
// CIP-30 wallet extension; this app never holds a private key).

export type Network = "preview" | "preprod" | "mainnet";

function required(name: string, value: string | undefined): string {
  if (!value) {
    throw new Error(
      `Missing ${name}. Copy frontend/.env.example to frontend/.env.local and fill it in.`,
    );
  }
  return value;
}

export const env = {
  network: (import.meta.env.VITE_CARDANO_NETWORK ?? "preprod") as Network,
  networkId: (import.meta.env.VITE_CARDANO_NETWORK ?? "preprod") === "mainnet" ? 1 : (0 as 0 | 1),
  // A local Yaci devnet, if set — takes priority over Blockfrost, for testing
  // the storefront against `just -f devnet/Justfile dev` without spending a
  // real testnet balance.
  indexerUrl: import.meta.env.VITE_INDEXER_URL ?? "",
  blockfrostProjectId: import.meta.env.VITE_BLOCKFROST_PROJECT_ID ?? "",
  // The settlement operator this storefront sells for. Must match the
  // OPERATOR_VKH used to deploy/lock on the off-chain side, since it's a
  // script parameter — a different value derives a different vault address.
  get operatorVkh(): string {
    return required("VITE_OPERATOR_VKH", import.meta.env.VITE_OPERATOR_VKH);
  },
  // The merchant every demo product pays out to.
  get merchantVkh(): string {
    return required("VITE_MERCHANT_VKH", import.meta.env.VITE_MERCHANT_VKH);
  },
};

export function hasChainAccess(): boolean {
  return Boolean(env.indexerUrl || env.blockfrostProjectId);
}
