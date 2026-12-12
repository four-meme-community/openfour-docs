// Deploys the StealthPayoutVault implementation to BSC testnet (97) or local Hardhat (31337).
// Refuses chainId 56 and 4663. Never registers anything; template creation goes through developer/fork-deploy.
//
//   npm run deploy:local                                    # in-process Hardhat dry run
//   AUTHORITY=0xYourSafeOrEOA npm run deploy:testnet        # BSC testnet, needs DEPLOYER_PRIVATE_KEY in .env
//
// Optional: ANNOUNCER=0x... to reuse an ERC-5564 Announcer already deployed on testnet.
const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { assertSafeChain, BSC_MAINNET_ANNOUNCER } = require("./lib");

async function main() {
  const { ethers } = hre;
  const chainId = Number((await ethers.provider.getNetwork()).chainId);
  assertSafeChain(chainId);
  const [deployer] = await ethers.getSigners();
  if (!deployer) throw new Error("No deployer. Set DEPLOYER_PRIVATE_KEY in .env (testnet key only).");
  const overrides = chainId === 97 ? { gasPrice: 1_000_000_000n } : {};

  // The canonical Announcer is live on BSC mainnet but has no code on BSC testnet, so testnet gets a test copy.
  let announcer = process.env.ANNOUNCER || BSC_MAINNET_ANNOUNCER;
  if ((await ethers.provider.getCode(announcer)) === "0x") {
    const a = await (await ethers.getContractFactory("MockAnnouncer")).deploy(overrides);
    await a.waitForDeployment();
    announcer = await a.getAddress();
    console.log("Deployed test ERC-5564 Announcer:", announcer);
  }

  const impl = await (await ethers.getContractFactory("StealthPayoutVault")).deploy(announcer, overrides);
  await impl.waitForDeployment();
  const template = await impl.getAddress();
  const schema = await impl.moduleEncodeSchema();
  if (schema.params.length !== 1 || schema.params[0].name !== "authority") throw new Error("schema mismatch");
  if ((await impl.authorWallet()) !== ethers.ZeroAddress) throw new Error("authorWallet should be waived");

  const authority = process.env.AUTHORITY || deployer.address;
  const initData = ethers.AbiCoder.defaultAbiCoder().encode(["tuple(address)"], [[authority]]);
  const out = { chainId, template, announcer, authority, initData, deployedAt: new Date().toISOString() };
  console.log(JSON.stringify(out, null, 2));
  console.log("\nNext (developer fork, see README):");
  console.log("  cd ../../fork-deploy && FORWARD_VAULT=1 TAX_VAULT_TEMPLATE=" + template + " TAX_VAULT_INIT_DATA=" + initData + " PRESET=bondingTaxV1 npm run create-test-preset");
  if (chainId === 97) {
    fs.mkdirSync(path.join(__dirname, "../out"), { recursive: true });
    fs.writeFileSync(path.join(__dirname, "../out/deployment.json"), JSON.stringify(out, null, 2));
  }
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
