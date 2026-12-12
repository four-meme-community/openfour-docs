# StealthPayoutVault (community example)

> **MIT licensed. Unaudited.** Reference code for the [Unverified Royalty](../../../docs/mechanisms/unverified-royalty.md) path. It is not reviewed, registered or endorsed by OpenFour. Do not use it in production without an independent review.

A receipt-based TaxVault template that pays the creator's tax share out to **fresh ERC-5564 stealth addresses** instead of one fixed public wallet. Refs [#2](https://github.com/four-meme-community/openfour-docs/issues/2).

## What it does

| | |
| --- | --- |
| Receives | Native (ForwardVault `call{value}` into `receive()`) or the quote ERC-20 (`onERC20TaxReceived`). |
| Pays out | `payout(req, relayerTip, signature)`: sends `req.amount` to `req.stealthAddress` and calls the ERC-5564 Announcer. |
| Authorizes | EIP-712 signature from the per-clone `authority` (EOA via ECDSA, or a Safe / any ERC-1271 wallet). Domain: name `StealthPayoutVault`, version `1`, chainId, verifyingContract = the clone. |
| Relaying | Anyone can submit a signed payout. Optional tip to `msg.sender`, same asset, capped by the signed `maxRelayerTip`. |
| Replay | Unordered single-use nonces, deadline, per-clone domain. `invalidateNonce` lets the authority cancel a signed request. |
| `authorWallet()` | Returns `address(0)`: the template author waives the royalty, so ForwardVault forwards **100%** of the tax to the clone. |

Template rules from Developer Guide §25 that it follows: inherits `BaseTaxVault`, `_disableInitializers()` in the constructor, per-clone state only in `_customInit`, no registry roles, no `updateShares`, `SafeERC20` for ERC-20 transfers, `moduleEncodeSchema()` with one field (`authority`, `address`) that matches the `_customInit` decode.

**What it hides:** where each payout lands. Every payout goes to a new one-time address that only the recipient can link to their stealth meta-address.

**What it does not hide:** who created the token, the vault address, the `authority` set at create time, payout amounts and timing, or the relayer. A stealth address that later sends funds straight back to a known wallet links itself again.

## Announcer

The ERC-5564 Announcer address is a constructor argument of the implementation (immutable, shared by all clones). The canonical singleton `0x55649E01B5Df198D18D95b5cc5051630cfD45564` has code on BSC mainnet but **not on BSC testnet**, so the testnet script deploys a test copy (`contracts/test/MockAnnouncer.sol`, same event and function). The constructor rejects an address without code.

## Layout

| Path | Use |
| --- | --- |
| `contracts/StealthPayoutVault.sol` | The template. |
| `contracts/upstream/` | Byte-identical copies of `BaseTaxVault`, `ITaxVault`, `OpenFourTypes`, `IOpenFourModuleSchema` from repo-root `contracts/` (a test fails if they drift). |
| `contracts/test/` | Mocks: Announcer, ERC-20, ERC-1271 wallet, a ForwardVault stand-in that clones + forwards, a rejecting receiver. |
| `test/` | Hardhat tests, plus an opt-in BSC testnet fork test. |
| `scripts/deploy-testnet.js` | Deploys the implementation to BSC testnet (97) or local Hardhat. Refuses chainId 56 and 4663. |

## Test

Compile env matches `developer/startup`: Hardhat, solc 0.8.24, optimizer 200 runs, `viaIR: true`.

```bash
cd developer/examples/stealth-payout-vault
npm install
npm test                          # 28 tests, local Hardhat
BSC_TESTNET_FORK=1 npm test       # + 1 test on an in-process BSC testnet fork (real testnet WBNB, nothing is broadcast)
```

Covered: initializer lock, one-shot init, zero authority, getters and waived `authorWallet`, schema vs decode, native and ERC-20 receipts, caller and asset checks on `onERC20TaxReceived`, EIP-712 digest parity with ethers, native and ERC-20 payouts with the Announcement event, relayer tip cap, nonce replay, expired deadline, wrong signer, tampered fields, cross-clone replay, unsupported asset / zero amount / zero address, balance overrun, rejecting receiver, ERC-1271 valid and invalid signatures, Safe nonce cancel, mainnet chainId guard.

## Walkthrough on a developer fork (BSC testnet)

All writes stay on BSC testnet (chainId 97). Never point this at chainId 56 or 4663.

1. Build your fork once: `cd developer && npm run setup && npm run fork`, then copy `fork-deploy/out/fork-deployment.json` to `workbench/data/fork.json` ([fork-deploy README](../../fork-deploy/README.md)).
2. Put a **testnet-only** key in `developer/examples/stealth-payout-vault/.env` as `DEPLOYER_PRIVATE_KEY=...` (never commit it).
3. Dry run locally: `npm run deploy:local`.
4. Deploy the implementation: `AUTHORITY=0xYourSafeOrEOA npm run deploy:testnet`. It prints `template` and the inner `initData` (`abi.encode((address authority))`) and writes `out/deployment.json`.
5. Create a Bonding Tax token that uses it through ForwardVault:
   ```bash
   cd developer/fork-deploy
   FORWARD_VAULT=1 TAX_VAULT_TEMPLATE=<template> TAX_VAULT_INIT_DATA=<initData> PRESET=bondingTaxV1 npm run create-test-preset
   ```
6. Buy so tax is paid. Check `ForwardVault.clonedVault()` and that `authorWallet()` is zero (100% to the clone).
7. Pay out: derive a stealth address from the recipient's meta-address (any ERC-5564 scheme 1 SDK), sign the `Payout` typed data with the authority (types in `scripts/lib.js`), and submit `payout(req, tip, sig)` from any account.

## License

MIT. Unaudited sample code, provided for demo and reference only.
