import { useEffect, useMemo, useState } from "react";
import type { Wallet } from "@meshsdk/core";
// Runtime values come from the pre-bundled facade, not @meshsdk/core or
// xavier_cardano-off-chain directly — see scripts/bundle-mesh.mjs for why.
import { BrowserWallet, resolvePaymentKeyHash, SettlementContract } from "./generated/mesh-bundle.js";

import { createProvider, explorerTxUrl, resolveNetwork, type ChainProvider } from "./chain.js";
import { env, hasChainAccess } from "./env.js";

// Demo storefront for the Settlement Vault, styled after Xavier's original
// demo store (apps/store in github.com/Imdavyking/xavier) but built fresh
// against the Cardano contract: a buyer connects a CIP-30 wallet and locks
// ADA at the vault instead of paying over Xavier's fiat/ERC-4337 rail. The
// settlement operator (Xavier's off-chain role) later `settle`s it to the
// merchant off the CLI; see ../PREPROD.md.

type Product = {
  id: string;
  name: string;
  description: string;
  ada: number;
  tag: string;
  emoji: string;
};

const PRODUCTS: Product[] = [
  {
    id: "espresso",
    name: "Espresso Blend, 250g",
    description: "Single-origin Ethiopian beans, medium roast.",
    ada: 8,
    tag: "Coffee",
    emoji: "☕",
  },
  {
    id: "tote",
    name: "Canvas Tote Bag",
    description: "Heavyweight cotton canvas, screen-printed logo.",
    ada: 15,
    tag: "Merch",
    emoji: "👜",
  },
  {
    id: "notebook",
    name: "Dot-Grid Notebook",
    description: "192 pages, lay-flat binding, elastic closure.",
    ada: 5,
    tag: "Stationery",
    emoji: "📓",
  },
  {
    id: "mug",
    name: "Ceramic Mug",
    description: "12oz matte-black glaze, dishwasher safe.",
    ada: 6,
    tag: "Merch",
    emoji: "🍵",
  },
];

type PayState =
  | { status: "idle" }
  | { status: "building" }
  | { status: "locked"; txHash: string }
  | { status: "error"; message: string };

function Header({
  walletName,
  address,
  onConnect,
  onDisconnect,
  connecting,
}: {
  walletName: string | null;
  address: string | null;
  onConnect: () => void;
  onDisconnect: () => void;
  connecting: boolean;
}) {
  return (
    <header className="border-b border-gray-200 bg-white">
      <div className="mx-auto flex max-w-5xl items-center justify-between px-6 py-4">
        <div className="flex items-center gap-3">
          <span className="text-xl font-bold text-gray-900">Xavier</span>
          <span className="rounded-full bg-indigo-100 px-2.5 py-0.5 text-xs font-medium text-indigo-700">
            Demo Store
          </span>
          <span className="rounded-full bg-gray-100 px-2.5 py-0.5 text-xs font-medium text-gray-600">
            Cardano {env.network}
          </span>
        </div>
        {address ? (
          <div className="flex items-center gap-3">
            <span className="hidden text-sm text-gray-500 sm:inline">{walletName}</span>
            <span className="rounded-lg bg-gray-100 px-3 py-1.5 font-mono text-xs text-gray-700">
              {address.slice(0, 10)}…{address.slice(-6)}
            </span>
            <button
              onClick={onDisconnect}
              className="text-sm font-medium text-gray-500 hover:text-gray-900"
            >
              Disconnect
            </button>
          </div>
        ) : (
          <button
            onClick={onConnect}
            disabled={connecting}
            className="rounded-lg bg-indigo-600 px-4 py-2 text-sm font-medium text-white shadow-sm hover:bg-indigo-500 disabled:opacity-50"
          >
            {connecting ? "Connecting…" : "Connect wallet"}
          </button>
        )}
      </div>
    </header>
  );
}

function PayButton({
  product,
  contract,
  connected,
  onConnectNeeded,
}: {
  product: Product;
  contract: SettlementContract | null;
  connected: boolean;
  onConnectNeeded: () => void;
}) {
  const [state, setState] = useState<PayState>({ status: "idle" });

  const pay = async () => {
    if (!connected) {
      onConnectNeeded();
      return;
    }
    if (!contract) {
      setState({ status: "error", message: "Chain provider isn't configured yet." });
      return;
    }
    setState({ status: "building" });
    try {
      const deadline = new Date(Date.now() + 30 * 60_000); // 30 minutes to settle
      const lovelace = BigInt(product.ada) * 1_000_000n;
      const built = await contract.lock(env.merchantVkh, deadline, lovelace);
      await built.sign();
      await built.submit();
      setState({ status: "locked", txHash: built.txHash });
    } catch (err) {
      setState({
        status: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  };

  if (state.status === "locked") {
    const url = explorerTxUrl(state.txHash);
    return (
      <div className="space-y-2">
        <div className="flex items-center gap-2 rounded-lg bg-green-50 px-3 py-2 text-sm font-medium text-green-700">
          <span>✓</span>
          <span>Locked</span>
        </div>
        {url ? (
          <a
            href={url}
            target="_blank"
            rel="noreferrer"
            className="block truncate text-xs text-indigo-600 hover:underline"
          >
            {state.txHash}
          </a>
        ) : (
          <p className="truncate font-mono text-xs text-gray-500">{state.txHash}</p>
        )}
        <button
          onClick={() => setState({ status: "idle" })}
          className="text-xs font-medium text-gray-400 hover:text-gray-700"
        >
          Reset
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <button
        onClick={pay}
        disabled={state.status === "building"}
        className="w-full rounded-lg bg-gray-900 px-4 py-2 text-sm font-medium text-white hover:bg-gray-800 disabled:opacity-50"
      >
        {state.status === "building" ? "Locking…" : `Pay ${product.ada}₳`}
      </button>
      {state.status === "error" && (
        <p className="text-xs text-red-600">{state.message}</p>
      )}
    </div>
  );
}

function ProductCard({
  product,
  contract,
  connected,
  onConnectNeeded,
}: {
  product: Product;
  contract: SettlementContract | null;
  connected: boolean;
  onConnectNeeded: () => void;
}) {
  return (
    <div className="flex flex-col rounded-xl border border-gray-200 bg-white p-5 shadow-sm">
      <div className="mb-3 flex h-28 items-center justify-center rounded-lg bg-gray-50 text-4xl">
        {product.emoji}
      </div>
      <span className="mb-1 text-xs font-medium uppercase tracking-wide text-indigo-600">
        {product.tag}
      </span>
      <h3 className="font-semibold text-gray-900">{product.name}</h3>
      <p className="mb-4 flex-1 text-sm text-gray-500">{product.description}</p>
      <PayButton
        product={product}
        contract={contract}
        connected={connected}
        onConnectNeeded={onConnectNeeded}
      />
    </div>
  );
}

export default function App() {
  const [wallets, setWallets] = useState<Wallet[]>([]);
  const [walletApi, setWalletApi] = useState<BrowserWallet | null>(null);
  const [walletName, setWalletName] = useState<string | null>(null);
  const [address, setAddress] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [showPicker, setShowPicker] = useState(false);
  const [contract, setContract] = useState<SettlementContract | null>(null);
  const [contractError, setContractError] = useState<string | null>(null);

  useEffect(() => {
    setWallets(BrowserWallet.getInstalledWallets());
  }, []);

  const connect = async (name: string) => {
    setConnecting(true);
    setShowPicker(false);
    try {
      const api = await BrowserWallet.enable(name);
      const changeAddress = await api.getChangeAddress();
      setWalletApi(api);
      setWalletName(name);
      setAddress(changeAddress);
    } catch (err) {
      console.error("Failed to connect wallet:", err);
    } finally {
      setConnecting(false);
    }
  };

  const disconnect = () => {
    setWalletApi(null);
    setWalletName(null);
    setAddress(null);
    setContract(null);
  };

  // Build the SettlementContract once a wallet is connected and the chain
  // provider is configured — it needs the buyer's own vkh (via the wallet's
  // change address) only indirectly, through `contract.lock`.
  useEffect(() => {
    let cancelled = false;
    if (!walletApi || !hasChainAccess()) {
      setContract(null);
      return;
    }
    setContractError(null);
    (async () => {
      try {
        const provider: ChainProvider = createProvider();
        const network = await resolveNetwork(provider);
        const built = new SettlementContract({
          provider,
          network,
          wallet: walletApi,
          operatorVkh: env.operatorVkh,
          networkId: env.networkId,
        });
        if (!cancelled) setContract(built);
      } catch (err) {
        if (!cancelled) {
          setContract(null);
          setContractError(err instanceof Error ? err.message : String(err));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [walletApi]);

  const buyerVkh = useMemo(
    () => (address ? safeResolveVkh(address) : null),
    [address],
  );

  return (
    <div className="min-h-screen bg-gray-50">
      <Header
        walletName={walletName}
        address={address}
        onConnect={() => (wallets.length === 1 ? connect(wallets[0]!.name) : setShowPicker(true))}
        onDisconnect={disconnect}
        connecting={connecting}
      />

      {showPicker && (
        <div className="mx-auto mt-4 max-w-5xl px-6">
          <div className="rounded-lg border border-gray-200 bg-white p-4 shadow-sm">
            {wallets.length === 0 ? (
              <p className="text-sm text-gray-500">
                No CIP-30 wallet extension found. Install one (e.g. Eternl, Lace, Nami) and reload.
              </p>
            ) : (
              <div className="flex flex-wrap gap-2">
                {wallets.map((w) => (
                  <button
                    key={w.name}
                    onClick={() => connect(w.name)}
                    className="rounded-lg border border-gray-200 px-3 py-1.5 text-sm font-medium text-gray-700 hover:bg-gray-50"
                  >
                    {w.name}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      <div className="bg-indigo-600">
        <div className="mx-auto max-w-5xl px-6 py-10 text-white">
          <h1 className="text-2xl font-bold">Settlement Vault Store</h1>
          <p className="mt-1 max-w-xl text-indigo-100">
            Pay in ADA. Funds lock at the vault and settle to the merchant once
            the operator confirms — just like Xavier settles fiat payments
            on-chain, ported to Cardano's eUTxO model.
          </p>
        </div>
      </div>

      <main className="mx-auto max-w-5xl px-6 py-10">
        {!hasChainAccess() && (
          <p className="mb-6 rounded-lg bg-amber-50 px-4 py-3 text-sm text-amber-800">
            No chain provider configured. Copy frontend/.env.example to
            frontend/.env.local and set VITE_BLOCKFROST_PROJECT_ID (or
            VITE_INDEXER_URL for a local devnet).
          </p>
        )}
        {contractError && (
          <p className="mb-6 rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700">
            Couldn't set up the vault contract: {contractError}
          </p>
        )}
        {address && buyerVkh && (
          <p className="mb-6 font-mono text-xs text-gray-400">buyer vkh: {buyerVkh}</p>
        )}

        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-4">
          {PRODUCTS.map((product) => (
            <ProductCard
              key={product.id}
              product={product}
              contract={contract}
              connected={Boolean(walletApi)}
              onConnectNeeded={() => (wallets.length === 1 ? connect(wallets[0]!.name) : setShowPicker(true))}
            />
          ))}
        </div>
      </main>

      <footer className="border-t border-gray-200 py-6 text-center text-xs text-gray-400">
        Testnet demo — ADA spent here has no real value. Not affiliated with any wallet provider.
      </footer>
    </div>
  );
}

function safeResolveVkh(address: string): string | null {
  try {
    return resolvePaymentKeyHash(address);
  } catch {
    return null;
  }
}
