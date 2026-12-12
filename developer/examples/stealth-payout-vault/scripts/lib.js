// Shared helpers for scripts and tests. No network writes here.
const FORBIDDEN_CHAIN_IDS = new Set([56, 4663]);
const ALLOWED_CHAIN_IDS = new Set([97, 31337]);
const BSC_MAINNET_ANNOUNCER = "0x55649E01B5Df198D18D95b5cc5051630cfD45564";

function assertSafeChain(chainId) {
  const id = Number(chainId);
  if (FORBIDDEN_CHAIN_IDS.has(id)) {
    throw new Error("chainId " + id + " is a mainnet. This example only deploys to BSC testnet (97) or local Hardhat (31337).");
  }
  if (!ALLOWED_CHAIN_IDS.has(id)) {
    throw new Error("chainId " + id + " is not allowed. Use BSC testnet (97) or local Hardhat (31337).");
  }
}

const PAYOUT_TYPES = {
  Payout: [
    { name: "asset", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "stealthAddress", type: "address" },
    { name: "schemeId", type: "uint256" },
    { name: "ephemeralPubKey", type: "bytes" },
    { name: "metadata", type: "bytes" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" },
    { name: "maxRelayerTip", type: "uint256" },
  ],
};

function payoutDomain(chainId, vault) {
  return { name: "StealthPayoutVault", version: "1", chainId, verifyingContract: vault };
}

module.exports = { FORBIDDEN_CHAIN_IDS, ALLOWED_CHAIN_IDS, BSC_MAINNET_ANNOUNCER, assertSafeChain, PAYOUT_TYPES, payoutDomain };
