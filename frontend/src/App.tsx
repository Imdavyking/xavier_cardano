import { useEffect, useMemo, useRef, useState } from "react";
import type { Wallet } from "@meshsdk/core";
// Runtime values come from the pre-bundled facade, not @meshsdk/core or
// xavier_cardano-off-chain directly — see scripts/bundle-mesh.mjs for why.
import {
  BrowserWallet,
  resolvePaymentKeyHash,
  SettlementContract,
} from "./generated/mesh-bundle.js";

import {
  createProvider,
  explorerTxUrl,
  resolveNetwork,
  type ChainProvider,
} from "./chain.js";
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

// How long the operator has to settle before the buyer may refund.
const LOCK_MINUTES = 30;
// How often the page re-checks the chain for the vault's state.
const POLL_MS = 15_000;

// One order per product, persisted in localStorage so a reload keeps showing
// where each payment stands. Status is derived from the chain, not from
// anything this page does after submitting the lock:
//   pending  – lock tx submitted, not yet visible at the vault address
//   locked   – the lock UTxO sits at the vault (awaiting settle / refund)
//   settled  – the UTxO was spent by a tx that paid the merchant
//   refunded – the UTxO was spent by a tx that did not pay the merchant
//   spent    – spent, but the outcome couldn't be determined
type OrderStatus = "pending" | "locked" | "settled" | "refunded" | "spent";

type Order = {
  txHash: string;
  status: OrderStatus;
  /** True once the lock UTxO has been seen at the vault; a later absence means it was spent. */
  seen: boolean;
  submittedAt: number;
  deadline?: number;
  buyerVkh?: string;
  merchantVkh?: string;
  /** The settle/refund transaction that spent the vault UTxO. */
  spentBy?: string;
};

const storageKey = `xavier:orders:${env.network}:${import.meta.env.VITE_OPERATOR_VKH ?? ""}`;

function loadOrders(): Record<string, Order> {
  try {
    const raw = localStorage.getItem(storageKey);
    return raw ? (JSON.parse(raw) as Record<string, Order>) : {};
  } catch {
    return {};
  }
}

function saveOrders(orders: Record<string, Order>) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(orders));
  } catch {
    // Storage unavailable (private window etc.): the page still works, it just forgets on reload.
  }
}

function isTerminal(status: OrderStatus): boolean {
  return status === "settled" || status === "refunded" || status === "spent";
}

function vkhOf(address: string): string | null {
  try {
    return resolvePaymentKeyHash(address);
  } catch {
    return null;
  }
}

/**
 * Once the lock UTxO has been spent, find the spending transaction and tell
 * settle from refund: a settle pays the merchant, a refund does not. Uses the
 * Blockfrost-compatible REST paths both providers expose; any failure falls
 * back to a plain "spent".
 */
async function findOutcome(
  provider: ChainProvider,
  vaultAddress: string,
  order: Order,
): Promise<{ status: OrderStatus; spentBy?: string }> {
  try {
    const txs: { tx_hash: string }[] = await provider.get(
      `addresses/${vaultAddress}/transactions?order=desc&count=50`,
    );
    for (const t of txs) {
      if (t.tx_hash === order.txHash) continue;
      const detail = await provider.get(`txs/${t.tx_hash}/utxos`);
      const spendsLock = (detail.inputs as { tx_hash: string }[]).some(
        (i) => i.tx_hash === order.txHash,
      );
      if (!spendsLock) continue;
      const paidMerchant = (detail.outputs as { address: string }[]).some(
        (o) => vkhOf(o.address) === order.merchantVkh,
      );
      return {
        status: paidMerchant ? "settled" : "refunded",
        spentBy: t.tx_hash,
      };
    }
  } catch {
    // fall through
  }
  return { status: "spent" };
}

function formatRemaining(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function TxLink({ txHash, label }: { txHash: string; label?: string }) {
  const url = explorerTxUrl(txHash);
  const text = label ? `${label}: ${txHash}` : txHash;
  return url ? (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      className="block truncate text-xs text-indigo-600 hover:underline"
    >
      {text}
    </a>
  ) : (
    <p className="truncate font-mono text-xs text-gray-500">{text}</p>
  );
}

function PayButton({
  product,
  order,
  contract,
  connected,
  buyerVkh,
  now,
  onConnectNeeded,
  onOrder,
  onClear,
}: {
  product: Product;
  order: Order | undefined;
  contract: SettlementContract | null;
  connected: boolean;
  buyerVkh: string | null;
  now: number;
  onConnectNeeded: () => void;
  onOrder: (order: Order) => void;
  onClear: () => void;
}) {
  const [busy, setBusy] = useState<"locking" | "refunding" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const pay = async () => {
    if (!connected) {
      onConnectNeeded();
      return;
    }
    if (!contract) {
      setError("Chain provider isn't configured yet.");
      return;
    }
    setBusy("locking");
    setError(null);
    try {
      const deadline = new Date(Date.now() + LOCK_MINUTES * 60_000);
      const lovelace = BigInt(product.ada) * 1_000_000n;
      const built = await contract.lock(env.merchantVkh, deadline, lovelace);
      await built.sign();
      await built.submit();
      onOrder({
        txHash: built.txHash,
        status: "pending",
        seen: false,
        submittedAt: Date.now(),
        deadline: deadline.getTime(),
        buyerVkh: buyerVkh ?? undefined,
        merchantVkh: env.merchantVkh,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const refund = async () => {
    if (!contract || !order) return;
    setBusy("refunding");
    setError(null);
    try {
      const vaultUtxo = await contract.getVaultUtxo(order.txHash);
      if (!vaultUtxo) throw new Error("Vault UTxO not found (already spent?).");
      const built = await contract.refund(vaultUtxo);
      await built.sign();
      await built.submit();
      // The poll sees the UTxO disappear and resolves this to "refunded".
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  const errorLine = error && <p className="text-xs text-red-600">{error}</p>;

  if (order?.status === "pending") {
    const stale = now - order.submittedAt > 5 * 60_000;
    return (
      <div className="space-y-2">
        <div className="flex items-center gap-2 rounded-lg bg-amber-50 px-3 py-2 text-sm font-medium text-amber-700">
          <span>⏳</span>
          <span>Waiting for confirmation…</span>
        </div>
        <TxLink txHash={order.txHash} />
        {stale && (
          <p className="text-xs text-gray-500">
            Taking a while. Check the link above, or reset if the tx never
            landed.
          </p>
        )}
        {!contract && (
          <p className="text-xs text-gray-500">
            Connect your wallet to refresh the status.
          </p>
        )}
        {stale && (
          <button
            onClick={onClear}
            className="text-xs font-medium text-gray-400 hover:text-gray-700"
          >
            Reset
          </button>
        )}
      </div>
    );
  }

  if (order?.status === "locked") {
    const remaining = (order.deadline ?? 0) - now;
    const expired = remaining <= 0;
    const isBuyer = Boolean(buyerVkh) && buyerVkh === order.buyerVkh;
    return (
      <div className="space-y-2">
        <div className="flex items-center gap-2 rounded-lg bg-indigo-50 px-3 py-2 text-sm font-medium text-indigo-700">
          <span>🔒</span>
          <span>Locked, awaiting settlement</span>
        </div>
        <p className="text-xs text-gray-500">
          {expired
            ? "Deadline passed: the operator can no longer settle."
            : `Operator can settle for ${formatRemaining(remaining)}`}
        </p>
        <TxLink txHash={order.txHash} />
        {expired && isBuyer && (
          <button
            onClick={refund}
            disabled={busy === "refunding"}
            className="w-full rounded-lg border border-gray-300 px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
          >
            {busy === "refunding" ? "Refunding…" : "Refund to my wallet"}
          </button>
        )}
        {expired && !isBuyer && (
          <p className="text-xs text-gray-500">
            Connect the buyer wallet to refund.
          </p>
        )}
        {errorLine}
      </div>
    );
  }

  if (order && isTerminal(order.status)) {
    const label =
      order.status === "settled"
        ? {
            icon: "✓",
            text: "Settled to merchant",
            cls: "bg-green-50 text-green-700",
          }
        : order.status === "refunded"
          ? {
              icon: "↩",
              text: "Refunded to buyer",
              cls: "bg-gray-100 text-gray-700",
            }
          : {
              icon: "✓",
              text: "Spent (settled or refunded)",
              cls: "bg-gray-100 text-gray-700",
            };
    return (
      <div className="space-y-2">
        <div
          className={`flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium ${label.cls}`}
        >
          <span>{label.icon}</span>
          <span>{label.text}</span>
        </div>
        <TxLink txHash={order.txHash} label="lock" />
        {order.spentBy && (
          <TxLink
            txHash={order.spentBy}
            label={order.status === "refunded" ? "refund" : "settle"}
          />
        )}
        <button
          onClick={onClear}
          className="text-xs font-medium text-gray-400 hover:text-gray-700"
        >
          Buy again
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      <button
        onClick={pay}
        disabled={busy === "locking"}
        className="w-full rounded-lg bg-gray-900 px-4 py-2 text-sm font-medium text-white hover:bg-gray-800 disabled:opacity-50"
      >
        {busy === "locking" ? "Locking…" : `Pay ${product.ada}₳`}
      </button>
      {errorLine}
    </div>
  );
}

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
            <span className="hidden text-sm text-gray-500 sm:inline">
              {walletName}
            </span>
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

function ProductCard({
  product,
  order,
  contract,
  connected,
  buyerVkh,
  now,
  onConnectNeeded,
  onOrder,
  onClear,
}: {
  product: Product;
  order: Order | undefined;
  contract: SettlementContract | null;
  connected: boolean;
  buyerVkh: string | null;
  now: number;
  onConnectNeeded: () => void;
  onOrder: (order: Order) => void;
  onClear: () => void;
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
        order={order}
        contract={contract}
        connected={connected}
        buyerVkh={buyerVkh}
        now={now}
        onConnectNeeded={onConnectNeeded}
        onOrder={onOrder}
        onClear={onClear}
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
  const [orders, setOrders] = useState<Record<string, Order>>(loadOrders);
  const [now, setNow] = useState(() => Date.now());
  const providerRef = useRef<ChainProvider | null>(null);
  const ordersRef = useRef(orders);
  ordersRef.current = orders;

  useEffect(() => saveOrders(orders), [orders]);

  // 1 s clock for the settle/refund countdowns.
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);

  const patchOrders = (patches: Record<string, Partial<Order>>) =>
    setOrders((prev) => {
      const next = { ...prev };
      for (const [id, patch] of Object.entries(patches)) {
        if (next[id]) next[id] = { ...next[id], ...patch };
      }
      return next;
    });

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
        providerRef.current = provider;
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

  // Watch the vault: every POLL_MS (and right away), compare each open order's
  // lock UTxO against what is currently at the vault address.
  useEffect(() => {
    if (!contract) return;
    let cancelled = false;

    const tick = async () => {
      const provider = providerRef.current;
      const open = Object.entries(ordersRef.current).filter(
        ([, o]) => !isTerminal(o.status),
      );
      if (!provider || open.length === 0) return;
      try {
        const utxos = await provider.fetchAddressUTxOs(contract.vaultAddress);
        const patches: Record<string, Partial<Order>> = {};
        for (const [id, order] of open) {
          const found = utxos.find((u) => u.input.txHash === order.txHash);
          if (found) {
            const terms = contract.readTerms(found);
            patches[id] = {
              status: "locked",
              seen: true,
              deadline: terms.deadline,
              buyerVkh: terms.buyer,
              merchantVkh: terms.merchant,
            };
          } else if (order.seen) {
            patches[id] = await findOutcome(
              provider,
              contract.vaultAddress,
              order,
            );
          }
        }
        if (!cancelled && Object.keys(patches).length > 0) patchOrders(patches);
      } catch (err) {
        console.warn("Vault status poll failed:", err);
      }
    };

    void tick();
    const id = setInterval(tick, POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [contract]);

  const buyerVkh = useMemo(
    () => (address ? safeResolveVkh(address) : null),
    [address],
  );

  return (
    <div className="min-h-screen bg-gray-50">
      <Header
        walletName={walletName}
        address={address}
        onConnect={() =>
          wallets.length === 1 ? connect(wallets[0]!.name) : setShowPicker(true)
        }
        onDisconnect={disconnect}
        connecting={connecting}
      />

      {showPicker && (
        <div className="mx-auto mt-4 max-w-5xl px-6">
          <div className="rounded-lg border border-gray-200 bg-white p-4 shadow-sm">
            {wallets.length === 0 ? (
              <p className="text-sm text-gray-500">
                No CIP-30 wallet extension found. Install one (e.g. Eternl,
                Lace, Nami) and reload.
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
          <p className="mb-6 font-mono text-xs text-gray-400">
            buyer vkh: {buyerVkh}
          </p>
        )}

        <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-4">
          {PRODUCTS.map((product) => (
            <ProductCard
              key={product.id}
              product={product}
              order={orders[product.id]}
              contract={contract}
              connected={Boolean(walletApi)}
              buyerVkh={buyerVkh}
              now={now}
              onOrder={(order) =>
                setOrders((prev) => ({ ...prev, [product.id]: order }))
              }
              onClear={() =>
                setOrders((prev) => {
                  const { [product.id]: _removed, ...rest } = prev;
                  return rest;
                })
              }
              onConnectNeeded={() =>
                wallets.length === 1
                  ? connect(wallets[0]!.name)
                  : setShowPicker(true)
              }
            />
          ))}
        </div>
      </main>

      <footer className="border-t border-gray-200 py-6 text-center text-xs text-gray-400">
        Testnet demo — ADA spent here has no real value. Not affiliated with any
        wallet provider.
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
