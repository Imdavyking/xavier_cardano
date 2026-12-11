import {
  applyParamsToScript,
  builtinByteString,
  BuiltinByteString,
  BuiltTx,
  deserializeDatum,
  guard,
  Integer,
  IFetcher,
  ISubmitter,
  mConStr0,
  mConStr1,
  output,
  pubKeyAddress,
  resolvePaymentKeyHash,
  resolveScriptHash,
  serializeAddressObj,
  spend,
  NetworkInput,
  TxBuilder,
  TxWallet,
  UTxO,
  validity,
} from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";

// Core, framework-agnostic bindings for the Settlement Vault contract. This
// module has no Node-only dependencies (no `fs`), so it is safe to import in
// a browser frontend as well as a backend. The on-chain blueprint is bundled
// in at build time from ../blueprint/plutus.json (see
// scripts/bundle-blueprint.mjs), so the contract always knows its validator —
// consumers never supply it.
//
// Concept: a buyer locks ADA at this vault for a specific merchant, with a
// deadline. The settlement operator (the trusted off-chain party watching the
// fiat payment clear — Xavier's treasury/backend role) can `settle` the
// locked funds to the merchant any time before the deadline. If settlement
// never happens, the buyer can `refund` their own funds back at or after the
// deadline. See on-chain/validators/settlement_vault.ak for the enforced
// rules and spec/settlement-vault.md for the written spec.

/** Plutus language version the on-chain validator is compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. Only
 * the fields this library reads are named; the index signatures tolerate the
 * many other fields a real plutus.json carries (preamble, redeemer, datum, …).
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

// Aiken prefixes validator titles with their module name, e.g.
// "settlement_vault.settlement_vault.spend". We match on the
// "<validator>.<purpose>" suffix so the lookup is independent of the module
// (file) name.
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

/** Pull the settlement_vault spend validator out of a blueprint. */
export function getSettlementVaultValidator(blueprint: Blueprint): string {
  return findValidator(blueprint, "settlement_vault.spend");
}

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/**
 * The settlement_vault validator bundled at build time. Throws if none was
 * bundled — build the on-chain component and run the off-chain `just build`,
 * or pass `validator` to SettlementContract explicitly.
 */
export function getBundledValidator(): string {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`; or pass `validator` to SettlementContract.",
    );
  }
  return getSettlementVaultValidator(bundledBlueprint);
}

/**
 * Where the contract reads the chain and sends transactions. Every Mesh
 * provider (BlockfrostProvider, YaciProvider, ...) is both.
 */
export type SettlementProvider = IFetcher & ISubmitter;

export type SettlementContractInput = {
  /**
   * Reads chain state (UTxOs, protocol parameters, cost models) and submits.
   */
  provider: SettlementProvider;
  /**
   * The network transactions are built for: "preview", "preprod", "mainnet",
   * or a devnet's `customNetwork(...)`. Every address is checked against it.
   */
  network: NetworkInput;
  /**
   * The wallet that pays, gets the change, and signs: a MeshWallet (backend)
   * or a CIP-30 wallet API (frontend). For `settle`, this must be the
   * operator's wallet; for `lock`/`refund`, the buyer's.
   */
  wallet: TxWallet;
  /**
   * Hex-encoded verification-key hash of the settlement operator. The vault
   * script is parameterised by this, so every buyer/merchant pair shares the
   * same deployed validator and script address.
   */
  operatorVkh: string;
  /**
   * 0 for preview/preprod (testnet), 1 for mainnet. Used to turn a buyer's or
   * merchant's verification-key hash (stored in the vault's datum) back into
   * a payable bech32 address for `settle`/`refund` payouts.
   */
  networkId: 0 | 1;
};

/** A locked vault's terms, decoded from its inline datum. */
export type SettlementTerms = {
  buyer: string;
  merchant: string;
  /** POSIX time in milliseconds. */
  deadline: number;
};

export class SettlementContract {
  private readonly provider: SettlementProvider;
  private readonly wallet: TxWallet;
  private readonly builder: TxBuilder;
  private readonly vaultCompiledCode: string;
  readonly operatorVkh: string;
  readonly networkId: 0 | 1;
  readonly vaultScript: string;
  readonly vaultAddress: string;

  constructor(input: SettlementContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.operatorVkh = input.operatorVkh;
    this.networkId = input.networkId;
    // One builder builds every transaction. It reads protocol parameters and
    // cost models from the provider, and works out the scripts' execution
    // units with Mesh's local evaluator: no provider evaluation endpoint needed.
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
    this.vaultCompiledCode = getBundledValidator();
    this.vaultScript = applyParamsToScript(
      this.vaultCompiledCode,
      [builtinByteString(this.operatorVkh)],
      "JSON",
    );
    this.vaultAddress = this.builder.scriptAddress({
      code: this.vaultScript,
      version: LANGUAGE_VERSION,
    });
  }

  /**
   * Build a transaction that locks `lovelace` at the vault for `merchantVkh`,
   * refundable to the caller's own wallet after `deadline`. Returns the
   * built, UNSIGNED transaction: `await built.sign()` then
   * `await built.submit()` (the wallet signs), or hand `built.tx` to your own
   * signer.
   */
  lock = async (
    merchantVkh: string,
    deadline: Date,
    lovelace: bigint,
  ): Promise<BuiltTx> => {
    const buyerVkh = resolvePaymentKeyHash(await this.wallet.getChangeAddress());

    return this.builder.build(
      [
        output({
          address: this.vaultAddress,
          value: { lovelace },
          datum: {
            type: "inline",
            data: mConStr0([buyerVkh, merchantVkh, deadline.getTime()]),
          },
          label: "vault",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Build a transaction that releases a locked vault's funds to its merchant.
   * Must be signed by the operator's wallet, and built before the vault's
   * deadline. Returns the built, UNSIGNED transaction, as `lock` does.
   */
  settle = async (vaultUtxo: UTxO): Promise<BuiltTx> => {
    const terms = this.readTerms(vaultUtxo);

    return this.builder.build(
      [
        spend.plutus({
          utxo: vaultUtxo,
          script: { code: this.vaultScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr0([]) },
          label: "vault",
        }),
        guard.pubKey({ keyHash: this.operatorVkh }),
        validity({ until: terms.deadline - 1 }),
        output({
          address: this.addressOf(terms.merchant),
          value: vaultUtxo.output.amount,
          label: "merchant",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /**
   * Build a transaction that reclaims a locked vault's funds back to its
   * buyer. Must be signed by the buyer's wallet, and built at or after the
   * vault's deadline. Returns the built, UNSIGNED transaction, as `lock` does.
   */
  refund = async (vaultUtxo: UTxO): Promise<BuiltTx> => {
    const terms = this.readTerms(vaultUtxo);

    return this.builder.build(
      [
        spend.plutus({
          utxo: vaultUtxo,
          script: { code: this.vaultScript, version: LANGUAGE_VERSION },
          redeemer: { data: mConStr1([]) },
          label: "vault",
        }),
        guard.pubKey({ keyHash: terms.buyer }),
        validity({ from: terms.deadline }),
        output({
          address: this.addressOf(terms.buyer),
          value: vaultUtxo.output.amount,
          label: "buyer",
        }),
      ],
      { payer: this.wallet },
    );
  };

  /** A plain verification-key-hash → payable bech32 address, on this contract's network. */
  private addressOf(vkh: string): string {
    return serializeAddressObj(pubKeyAddress(vkh), this.networkId);
  }

  /** Decode a vault UTxO's inline datum into its buyer, merchant and deadline. */
  readTerms = (vaultUtxo: UTxO): SettlementTerms => {
    const data = deserializeDatum<{
      fields: [BuiltinByteString, BuiltinByteString, Integer];
    }>(vaultUtxo.output.plutusData!);
    const [buyer, merchant, deadline] = data.fields;
    return {
      buyer: buyer.bytes,
      merchant: merchant.bytes,
      deadline: Number(deadline.int),
    };
  };

  /**
   * Find vault UTxOs at the script address from a transaction's outputs (the
   * one carrying an inline datum).
   */
  getVaultUtxo = async (txHash: string): Promise<UTxO | undefined> => {
    const utxos = await this.provider.fetchUTxOs(txHash);
    return utxos.find(
      (u) => u.output.address === this.vaultAddress && u.output.plutusData !== undefined,
    );
  };
}

/**
 * The script hash of the fully-parameterised vault for a given operator — no
 * provider or wallet needed. Useful to display the vault address on a
 * frontend before constructing a full SettlementContract.
 */
export function vaultScriptHash(vaultCompiledCode: string, operatorVkh: string): string {
  const script = applyParamsToScript(
    vaultCompiledCode,
    [builtinByteString(operatorVkh)],
    "JSON",
  );
  return resolveScriptHash(script, LANGUAGE_VERSION);
}
