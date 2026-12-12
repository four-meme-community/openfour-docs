const { expect } = require("chai");
const fs = require("fs");
const path = require("path");
const { ethers } = require("hardhat");
const { time } = require("@nomicfoundation/hardhat-network-helpers");
const { PAYOUT_TYPES, payoutDomain, assertSafeChain } = require("../scripts/lib");

const coder = ethers.AbiCoder.defaultAbiCoder();
const EPH_PUB = "0x02" + "11".repeat(32); // 33-byte compressed ephemeral pubkey
const META = "0xab"; // view tag
const ONE = 10n ** 18n;

describe("StealthPayoutVault", function () {
  let owner, authority, relayer, stranger, token, stealth;
  let announcer, impl, forwarder, quote, vault, chainId;

  async function newClone(auth, quoteAddr) {
    const f = await (await ethers.getContractFactory("MockForwarder")).deploy();
    const initData = coder.encode(["tuple(address)"], [[auth]]);
    const addr = await f.cloneAndInit.staticCall(await impl.getAddress(), token.address, quoteAddr, owner.address, initData);
    await f.cloneAndInit(await impl.getAddress(), token.address, quoteAddr, owner.address, initData);
    return { f, v: await ethers.getContractAt("StealthPayoutVault", addr) };
  }

  async function req(over = {}) {
    return {
      asset: ethers.ZeroAddress,
      amount: ONE,
      stealthAddress: stealth.address,
      schemeId: 1n,
      ephemeralPubKey: EPH_PUB,
      metadata: META,
      nonce: 1n,
      deadline: BigInt(await time.latest()) + 3600n,
      maxRelayerTip: 0n,
      ...over,
    };
  }

  async function sign(signer, v, r) {
    return signer.signTypedData(payoutDomain(chainId, await v.getAddress()), PAYOUT_TYPES, r);
  }

  beforeEach(async function () {
    [owner, authority, relayer, stranger, token, stealth] = await ethers.getSigners();
    chainId = (await ethers.provider.getNetwork()).chainId;
    announcer = await (await ethers.getContractFactory("MockAnnouncer")).deploy();
    impl = await (await ethers.getContractFactory("StealthPayoutVault")).deploy(await announcer.getAddress());
    quote = await (await ethers.getContractFactory("MockERC20")).deploy();
    ({ f: forwarder, v: vault } = await newClone(authority.address, await quote.getAddress()));
    await forwarder.forwardNative({ value: 5n * ONE });
    await quote.mint(owner.address, 100n * ONE);
    await quote.approve(await forwarder.getAddress(), ethers.MaxUint256);
    await forwarder.forwardERC20(await quote.getAddress(), 10n * ONE);
  });

  describe("template rules (Developer Guide section 25)", function () {
    it("implementation has initializers disabled", async function () {
      const initData = coder.encode(["tuple(address)"], [[authority.address]]);
      await expect(impl.initialize(token.address, await quote.getAddress(), owner.address, [], initData)).to.be.revertedWith(
        "Initializable: contract is already initialized",
      );
    });

    it("clone initialize is one-shot", async function () {
      const initData = coder.encode(["tuple(address)"], [[stranger.address]]);
      await expect(vault.initialize(token.address, await quote.getAddress(), owner.address, [], initData)).to.be.revertedWith(
        "Initializable: contract is already initialized",
      );
    });

    it("constructor rejects an announcer without code", async function () {
      const F = await ethers.getContractFactory("StealthPayoutVault");
      await expect(F.deploy(stranger.address)).to.be.revertedWithCustomError(F, "NoAnnouncerCode");
    });

    it("rejects a zero authority at init", async function () {
      const f = await (await ethers.getContractFactory("MockForwarder")).deploy();
      const initData = coder.encode(["tuple(address)"], [[ethers.ZeroAddress]]);
      await expect(
        f.cloneAndInit(await impl.getAddress(), token.address, await quote.getAddress(), owner.address, initData),
      ).to.be.revertedWithCustomError(impl, "ZeroAddress");
    });

    it("getters match the ForwardVault inputs and authorWallet is waived", async function () {
      expect(await vault.taxVaultToken()).to.equal(token.address);
      expect(await vault.taxVaultQuote()).to.equal(await quote.getAddress());
      expect(await vault.taxVaultTypeId()).to.equal(ethers.keccak256(ethers.toUtf8Bytes("Ephemeral.StealthPayoutVault.v1")));
      expect(await vault.authority()).to.equal(authority.address);
      expect(await vault.owner()).to.equal(owner.address);
      expect(await vault.authorWallet()).to.equal(ethers.ZeroAddress);
      expect(await vault.announcer()).to.equal(await announcer.getAddress());
    });

    it("moduleEncodeSchema matches the _customInit decode", async function () {
      const s = await vault.moduleEncodeSchema();
      expect(s.kind).to.equal("taxvault");
      expect(s.version).to.equal(1n);
      expect(s.params.length).to.equal(1);
      expect(s.params[0].name).to.equal("authority");
      expect(s.params[0].abiType).to.equal("address");
      expect(s.params[0].optional).to.equal(false);
      // UI flat encode must equal the struct encode used in tests
      expect(coder.encode(["address"], [authority.address])).to.equal(coder.encode(["tuple(address)"], [[authority.address]]));
    });

    it("accepts native and ERC-20 tax receipts from the forwarder", async function () {
      expect(await ethers.provider.getBalance(await vault.getAddress())).to.equal(5n * ONE);
      expect(await quote.balanceOf(await vault.getAddress())).to.equal(10n * ONE);
      await expect(forwarder.forwardNative({ value: 1n }))
        .to.emit(vault, "TaxReceived")
        .withArgs(ethers.ZeroAddress, 1n);
      await expect(forwarder.forwardERC20(await quote.getAddress(), 2n))
        .to.emit(vault, "TaxReceived")
        .withArgs(await quote.getAddress(), 2n);
    });

    it("onERC20TaxReceived rejects unknown callers and wrong assets", async function () {
      await expect(vault.connect(stranger).onERC20TaxReceived(await quote.getAddress(), 1n)).to.be.revertedWith(
        "BaseTaxVault: unauthorized caller",
      );
      const other = await (await ethers.getContractFactory("MockERC20")).deploy();
      await expect(vault.connect(token).onERC20TaxReceived(await other.getAddress(), 1n)).to.be.revertedWith(
        "BaseTaxVault: wrong asset",
      );
    });

    it("updateShares stays a no-op (receipt-based template)", async function () {
      await vault.connect(stranger).updateShares(stranger.address, owner.address, 1n, 2n);
    });
  });

  describe("payout", function () {
    it("hashPayout matches the off-chain EIP-712 digest", async function () {
      const r = await req({ asset: await quote.getAddress(), maxRelayerTip: 5n });
      const domain = payoutDomain(chainId, await vault.getAddress());
      expect(await vault.hashPayout(r)).to.equal(ethers.TypedDataEncoder.hash(domain, PAYOUT_TYPES, r));
      expect(await vault.domainSeparator()).to.equal(ethers.TypedDataEncoder.hashDomain(domain));
    });

    it("native payout to a stealth address emits the ERC-5564 Announcement", async function () {
      const r = await req();
      const sig = await sign(authority, vault, r);
      const before = await ethers.provider.getBalance(stealth.address);
      await expect(vault.connect(relayer).payout(r, 0n, sig))
        .to.emit(announcer, "Announcement")
        .withArgs(1n, stealth.address, await vault.getAddress(), EPH_PUB, META)
        .and.to.emit(vault, "StealthPayout")
        .withArgs(ethers.ZeroAddress, stealth.address, ONE, 1n, relayer.address, 0n);
      expect((await ethers.provider.getBalance(stealth.address)) - before).to.equal(ONE);
      expect(await ethers.provider.getBalance(await vault.getAddress())).to.equal(4n * ONE);
      expect(await vault.nonceUsed(1n)).to.equal(true);
    });

    it("ERC-20 payout pays the quote token and announces", async function () {
      const r = await req({ asset: await quote.getAddress(), amount: 3n * ONE, nonce: 7n });
      const sig = await sign(authority, vault, r);
      await expect(vault.connect(relayer).payout(r, 0n, sig))
        .to.emit(announcer, "Announcement")
        .withArgs(1n, stealth.address, await vault.getAddress(), EPH_PUB, META);
      expect(await quote.balanceOf(stealth.address)).to.equal(3n * ONE);
      expect(await quote.balanceOf(await vault.getAddress())).to.equal(7n * ONE);
    });

    it("relayer tip is paid up to the signed cap, in the same asset", async function () {
      const r = await req({ asset: await quote.getAddress(), maxRelayerTip: ONE / 10n });
      const sig = await sign(authority, vault, r);
      await expect(vault.connect(relayer).payout(r, ONE / 10n + 1n, sig))
        .to.be.revertedWithCustomError(vault, "TipTooHigh")
        .withArgs(ONE / 10n + 1n, ONE / 10n);
      await vault.connect(relayer).payout(r, ONE / 10n, sig);
      expect(await quote.balanceOf(relayer.address)).to.equal(ONE / 10n);
      expect(await quote.balanceOf(stealth.address)).to.equal(ONE);
    });

    it("native relayer tip goes to msg.sender", async function () {
      const r = await req({ maxRelayerTip: 10n ** 15n });
      const sig = await sign(authority, vault, r);
      await expect(vault.connect(relayer).payout(r, 10n ** 15n, sig)).to.changeEtherBalances(
        [relayer, stealth],
        [10n ** 15n, ONE],
      );
    });

    it("reverts on nonce replay", async function () {
      const r = await req();
      const sig = await sign(authority, vault, r);
      await vault.connect(relayer).payout(r, 0n, sig);
      await expect(vault.connect(relayer).payout(r, 0n, sig))
        .to.be.revertedWithCustomError(vault, "NonceAlreadyUsed")
        .withArgs(1n);
    });

    it("reverts after the deadline", async function () {
      const r = await req({ deadline: BigInt(await time.latest()) + 10n });
      const sig = await sign(authority, vault, r);
      await time.increase(11);
      await expect(vault.payout(r, 0n, sig)).to.be.revertedWithCustomError(vault, "Expired");
    });

    it("reverts for a wrong signer", async function () {
      const r = await req();
      const sig = await sign(stranger, vault, r);
      await expect(vault.payout(r, 0n, sig)).to.be.revertedWithCustomError(vault, "InvalidSignature");
    });

    it("reverts when any signed field is changed", async function () {
      const r = await req();
      const sig = await sign(authority, vault, r);
      for (const over of [
        { amount: 2n * ONE },
        { stealthAddress: stranger.address },
        { metadata: "0xac" },
        { ephemeralPubKey: "0x03" + "11".repeat(32) },
        { schemeId: 2n },
        { maxRelayerTip: 1n },
      ]) {
        await expect(vault.payout({ ...r, ...over }, 0n, sig)).to.be.revertedWithCustomError(vault, "InvalidSignature");
      }
    });

    it("a signature for one clone cannot be replayed on another clone", async function () {
      const { f, v: vault2 } = await newClone(authority.address, await quote.getAddress());
      await f.forwardNative({ value: 2n * ONE });
      const r = await req();
      const sig = await sign(authority, vault, r);
      await expect(vault2.payout(r, 0n, sig)).to.be.revertedWithCustomError(vault2, "InvalidSignature");
    });

    it("reverts on unsupported asset, zero amount and zero stealth address", async function () {
      const other = await (await ethers.getContractFactory("MockERC20")).deploy();
      let r = await req({ asset: await other.getAddress() });
      await expect(vault.payout(r, 0n, await sign(authority, vault, r)))
        .to.be.revertedWithCustomError(vault, "UnsupportedAsset")
        .withArgs(await other.getAddress());
      r = await req({ amount: 0n });
      await expect(vault.payout(r, 0n, await sign(authority, vault, r))).to.be.revertedWithCustomError(vault, "ZeroAmount");
      r = await req({ stealthAddress: ethers.ZeroAddress });
      await expect(vault.payout(r, 0n, await sign(authority, vault, r))).to.be.revertedWithCustomError(vault, "ZeroAddress");
    });

    it("reverts when the amount exceeds the vault balance", async function () {
      let r = await req({ amount: 6n * ONE });
      await expect(vault.payout(r, 0n, await sign(authority, vault, r))).to.be.revertedWithCustomError(
        vault,
        "NativeTransferFailed",
      );
      r = await req({ asset: await quote.getAddress(), amount: 11n * ONE });
      await expect(vault.payout(r, 0n, await sign(authority, vault, r))).to.be.revertedWith(
        "ERC20: transfer amount exceeds balance",
      );
    });

    it("reverts when the stealth address rejects native funds (nonce not burned)", async function () {
      const rej = await (await ethers.getContractFactory("RejectingReceiver")).deploy();
      const r = await req({ stealthAddress: await rej.getAddress() });
      await expect(vault.payout(r, 0n, await sign(authority, vault, r))).to.be.revertedWithCustomError(
        vault,
        "NativeTransferFailed",
      );
      expect(await vault.nonceUsed(1n)).to.equal(false);
    });
  });

  describe("ERC-1271 (Safe) authority", function () {
    let safe, safeVault;
    beforeEach(async function () {
      safe = await (await ethers.getContractFactory("MockERC1271Wallet")).deploy(authority.address);
      const { f, v } = await newClone(await safe.getAddress(), await quote.getAddress());
      safeVault = v;
      await f.forwardNative({ value: 2n * ONE });
    });

    it("accepts a valid ERC-1271 signature", async function () {
      const r = await req();
      const sig = await sign(authority, safeVault, r);
      await expect(safeVault.connect(relayer).payout(r, 0n, sig)).to.changeEtherBalance(stealth, ONE);
    });

    it("rejects an ERC-1271 signature the wallet does not vouch for", async function () {
      const r = await req();
      const sig = await sign(stranger, safeVault, r);
      await expect(safeVault.payout(r, 0n, sig)).to.be.revertedWithCustomError(safeVault, "InvalidSignature");
    });

    it("Safe can cancel a signed payout by burning its nonce", async function () {
      const r = await req({ nonce: 42n });
      const sig = await sign(authority, safeVault, r);
      const data = safeVault.interface.encodeFunctionData("invalidateNonce", [42n]);
      await safe.connect(authority).call(await safeVault.getAddress(), data);
      await expect(safeVault.payout(r, 0n, sig)).to.be.revertedWithCustomError(safeVault, "NonceAlreadyUsed");
    });
  });

  describe("invalidateNonce", function () {
    it("only the authority can burn a nonce", async function () {
      await expect(vault.connect(stranger).invalidateNonce(5n)).to.be.revertedWithCustomError(vault, "NotAuthority");
      await expect(vault.connect(owner).invalidateNonce(5n)).to.be.revertedWithCustomError(vault, "NotAuthority");
      await expect(vault.connect(authority).invalidateNonce(5n)).to.emit(vault, "NonceInvalidated").withArgs(5n);
      await expect(vault.connect(authority).invalidateNonce(5n)).to.be.revertedWithCustomError(vault, "NonceAlreadyUsed");
    });
  });

  describe("repo hygiene", function () {
    it("vendored upstream files are byte-identical to repo-root contracts/", function () {
      const root = path.resolve(__dirname, "../../../../contracts");
      const local = path.resolve(__dirname, "../contracts/upstream");
      for (const rel of [
        "taxvault/BaseTaxVault.sol",
        "taxvault/ITaxVault.sol",
        "libraries/OpenFourTypes.sol",
        "interfaces/IOpenFourModuleSchema.sol",
      ]) {
        expect(fs.readFileSync(path.join(local, rel), "utf8"), rel).to.equal(fs.readFileSync(path.join(root, rel), "utf8"));
      }
    });

    it("deploy guard refuses mainnet chainIds 56 and 4663", function () {
      expect(() => assertSafeChain(56)).to.throw(/mainnet/);
      expect(() => assertSafeChain(4663)).to.throw(/mainnet/);
      expect(() => assertSafeChain(1)).to.throw(/not allowed/);
      expect(() => assertSafeChain(97)).to.not.throw();
      expect(() => assertSafeChain(31337)).to.not.throw();
    });
  });
});
