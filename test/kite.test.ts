import { expect, test } from "vitest";
import { domainSeparator, verifyTypedData } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { NETWORKS, signAuthorization, typedData, type KiteNetwork } from "../src/kite.js";

test.each<[KiteNetwork, string]>([
  // Read from each token's DOMAIN_SEPARATOR() on 2026-12-15.
  ["kite-testnet", "0x05232467797ecde6282391272b5d100ae7d753bdd45f3ff4f895b5c32e76b182"],
  ["kite-mainnet", "0x5d955afb663de40bd0780e115f3d5fa9ad612419f55c0c4a177f40b4f0f69a6d"],
])("the signing domain of %s matches the chain", (network, expected) => {
  const { chainId, asset, domain } = NETWORKS[network];
  expect(domainSeparator({ domain: { ...domain, chainId, verifyingContract: asset } })).toBe(expected);
});

test("the signature recovers to the payer, and to nobody else", async () => {
  const payer = privateKeyToAccount(generatePrivateKey());
  const stranger = privateKeyToAccount(generatePrivateKey());
  const auth = {
    from: payer.address,
    to: stranger.address,
    value: "20000000000000000",
    validAfter: "0",
    validBefore: "1800000000",
    nonce: `0x${"ab".repeat(32)}`,
  } as const;
  const signature = await signAuthorization("kite-testnet", payer, auth);
  const data = typedData("kite-testnet", auth);
  expect(await verifyTypedData({ ...data, address: payer.address, signature })).toBe(true);
  expect(await verifyTypedData({ ...data, address: stranger.address, signature })).toBe(false);
});
