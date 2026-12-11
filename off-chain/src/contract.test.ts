import { describe, expect, it } from "vitest";

import {
  getBundledValidator,
  hasBundledBlueprint,
  SettlementContract,
  vaultScriptHash,
} from "./contract.js";

// The blueprint is bundled before tests run (the npm "pretest" hook calls
// scripts/bundle-blueprint.mjs), so these run only once the on-chain component
// has been built. They need no wallet or network — script parameterisation and
// address derivation are pure.
const bundled = hasBundledBlueprint();

// A throwaway operator key hash — script derivation is pure, so any
// well-formed 28-byte hash works for an offline test.
const OPERATOR_VKH = "00".repeat(28);

describe("Settlement vault off-chain", () => {
  it.runIf(bundled)("bundles the spend validator from the blueprint", () => {
    const vault = getBundledValidator();
    expect(vault.length).toBeGreaterThan(0);
  });

  it.runIf(bundled)(
    "derives a script hash and vault address from the bundled blueprint",
    () => {
      // No validators passed — the contract uses the bundled blueprint.
      const contract = new SettlementContract({
        // Pure derivation does not touch these; cast for the offline test.
        provider: undefined as never,
        wallet: undefined as never,
        network: "preview",
        operatorVkh: OPERATOR_VKH,
        networkId: 0,
      });

      // Script hash is a 28-byte blake2b-224 hash → 56 hex chars.
      const hash = vaultScriptHash(getBundledValidator(), OPERATOR_VKH);
      expect(hash).toMatch(/^[0-9a-f]{56}$/);
      // Preview/preprod script addresses are bech32 with the `addr_test` HRP.
      expect(contract.vaultAddress.startsWith("addr_test")).toBe(true);
    },
  );

  it.runIf(bundled)(
    "different operators produce different vault addresses",
    () => {
      const a = new SettlementContract({
        provider: undefined as never,
        wallet: undefined as never,
        network: "preview",
        operatorVkh: "00".repeat(28),
        networkId: 0,
      });
      const b = new SettlementContract({
        provider: undefined as never,
        wallet: undefined as never,
        network: "preview",
        operatorVkh: "11".repeat(28),
        networkId: 0,
      });
      expect(a.vaultAddress).not.toBe(b.vaultAddress);
    },
  );
});
