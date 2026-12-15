import { createPublicClient, http, parseAbi, type Address, type Hex, type PrivateKeyAccount } from "viem";

export type KiteNetwork = "kite-testnet" | "kite-mainnet";

/**
 * Fixed on purpose: a seller never gets to choose the token, its decimals or the signing domain.
 * Read from the chains on 2026-12-15.
 */
export const NETWORKS = {
  "kite-testnet": {
    chainId: 2368,
    caip2: "eip155:2368",
    rpc: "https://rpc-testnet.gokite.ai",
    asset: "0x38129cf4CE5E183eFF248F42A7D345Bb1B47621A",
    symbol: "pieUSD",
    decimals: 18,
    domain: { name: "pieUSD", version: "1" },
    /** Whether the chain stops making blocks when nobody uses it. */
    idles: true,
  },
  "kite-mainnet": {
    chainId: 2366,
    caip2: "eip155:2366",
    rpc: "https://rpc.gokite.ai",
    asset: "0x7aB6f3ed87C42eF0aDb67Ed95090f8bF5240149e",
    symbol: "USDC.e",
    decimals: 6,
    domain: { name: "Bridged USDC (Kite AI)", version: "2" },
    idles: false,
  },
} as const satisfies Record<KiteNetwork, unknown>;

/** Permission to move one exact amount to one payee, once, before a deadline (EIP-3009). */
export interface Authorization {
  from: Address;
  to: Address;
  /** In the token's smallest unit. */
  value: string;
  validAfter: string;
  validBefore: string;
  nonce: Hex;
}

export function typedData(network: KiteNetwork, auth: Authorization) {
  const { chainId, asset, domain } = NETWORKS[network];
  return {
    domain: { ...domain, chainId, verifyingContract: asset },
    types: {
      TransferWithAuthorization: [
        { name: "from", type: "address" },
        { name: "to", type: "address" },
        { name: "value", type: "uint256" },
        { name: "validAfter", type: "uint256" },
        { name: "validBefore", type: "uint256" },
        { name: "nonce", type: "bytes32" },
      ],
    },
    primaryType: "TransferWithAuthorization",
    message: {
      from: auth.from,
      to: auth.to,
      value: BigInt(auth.value),
      validAfter: BigInt(auth.validAfter),
      validBefore: BigInt(auth.validBefore),
      nonce: auth.nonce,
    },
  } as const;
}

export function signAuthorization(
  network: KiteNetwork,
  account: PrivateKeyAccount,
  auth: Authorization,
): Promise<Hex> {
  return account.signTypedData(typedData(network, auth));
}

/** Asks the chain whether a signed payment was used, and what time the chain thinks it is. */
export async function authorizationStatus(
  network: KiteNetwork,
  from: Address,
  nonce: Hex,
): Promise<{ used: boolean; chainTime: number }> {
  const { rpc, asset } = NETWORKS[network];
  const client = createPublicClient({ transport: http(rpc) });
  // Both answers come from the same block: unused in a block past the deadline means it can never be used.
  const { timestamp, number } = await client.getBlock();
  const used = await client.readContract({
    address: asset,
    abi: parseAbi(["function authorizationState(address authorizer, bytes32 nonce) view returns (bool)"]),
    functionName: "authorizationState",
    args: [from, nonce],
    blockNumber: number,
  });
  return { used, chainTime: Number(timestamp) };
}
