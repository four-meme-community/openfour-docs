// Opt-in: BSC_TESTNET_FORK=1 npx hardhat test
// Runs on an in-process fork of BSC testnet (local only, nothing is broadcast) with the real testnet WBNB as quote.
const { expect } = require("chai");
const { ethers, network } = require("hardhat");
const { PAYOUT_TYPES, payoutDomain, BSC_MAINNET_ANNOUNCER } = require("../scripts/lib");

const RPC = process.env.BSC_TESTNET_RPC_URL || "https://bsc-testnet.publicnode.com";
const WBNB_TESTNET = "0xae13d989daC2f0dEbFf460aC112a837C89BAa7cd";
const ONE = 10n ** 18n;

(process.env.BSC_TESTNET_FORK === "1" ? describe : describe.skip)("StealthPayoutVault on a BSC testnet fork", function () {
  this.timeout(180000);

  before(async function () {
    await network.provider.request({ method: "hardhat_reset", params: [{ forking: { jsonRpcUrl: RPC } }] });
  });

  after(async function () {
    await network.provider.request({ method: "hardhat_reset", params: [] });
  });

  it("WBNB tax receipt, signed payout to a stealth address, Announcement", async function () {
    const [owner, authority, relayer, token, stealth] = await ethers.getSigners();
    expect(await ethers.provider.getCode(WBNB_TESTNET)).to.not.equal("0x");
    expect(await ethers.provider.getCode(BSC_MAINNET_ANNOUNCER)).to.equal("0x"); // canonical Announcer is not on testnet

    const announcer = await (await ethers.getContractFactory("MockAnnouncer")).deploy();
    const impl = await (await ethers.getContractFactory("StealthPayoutVault")).deploy(await announcer.getAddress());
    const fwd = await (await ethers.getContractFactory("MockForwarder")).deploy();
    const initData = ethers.AbiCoder.defaultAbiCoder().encode(["tuple(address)"], [[authority.address]]);
    const addr = await fwd.cloneAndInit.staticCall(await impl.getAddress(), token.address, WBNB_TESTNET, owner.address, initData);
    await fwd.cloneAndInit(await impl.getAddress(), token.address, WBNB_TESTNET, owner.address, initData);
    const vault = await ethers.getContractAt("StealthPayoutVault", addr);

    const wbnb = await ethers.getContractAt(
      ["function deposit() payable", "function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"],
      WBNB_TESTNET,
    );
    await wbnb.deposit({ value: 2n * ONE });
    await wbnb.approve(await fwd.getAddress(), ethers.MaxUint256);
    await fwd.forwardERC20(WBNB_TESTNET, 2n * ONE);

    const block = await ethers.provider.getBlock("latest");
    const r = {
      asset: WBNB_TESTNET, amount: ONE, stealthAddress: stealth.address, schemeId: 1n,
      ephemeralPubKey: "0x02" + "22".repeat(32), metadata: "0x7f", nonce: 1n,
      deadline: BigInt(block.timestamp) + 600n, maxRelayerTip: ONE / 100n,
    };
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const sig = await authority.signTypedData(payoutDomain(chainId, addr), PAYOUT_TYPES, r);
    const s0 = await wbnb.balanceOf(stealth.address);
    const t0 = await wbnb.balanceOf(relayer.address); // public test keys may already hold testnet WBNB
    await expect(vault.connect(relayer).payout(r, ONE / 100n, sig))
      .to.emit(announcer, "Announcement")
      .withArgs(1n, stealth.address, addr, r.ephemeralPubKey, r.metadata);
    expect((await wbnb.balanceOf(stealth.address)) - s0).to.equal(ONE);
    expect((await wbnb.balanceOf(relayer.address)) - t0).to.equal(ONE / 100n);
    expect(await wbnb.balanceOf(addr)).to.equal(ONE - ONE / 100n);
  });
});
