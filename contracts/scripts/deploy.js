/**
 * Deploy CypherCoin to a real EVM chain.
 *
 *   DEPLOYER_PRIVATE_KEY=0x... RPC_URL=https://sepolia.base.org \
 *   node scripts/deploy.js
 *
 * Optional:
 *   SUPPLY_WHOLE    whole tokens (default 1000000000 = 1e9)
 *   HOLDER          address to receive supply (default: deployer)
 *   DRY_RUN=1       simulate only, print gas, deploy nothing
 *
 * Safety: refuses to run against a chain whose id is not in ALLOWED_CHAIN_IDS
 * unless ALLOW_MAINNET=1 is explicitly set. Mainnet deployment is a deliberate,
 * separate decision — see contracts/README.md.
 */
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const ART = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "build", "CypherCoin.json"), "utf8"));

const TESTNETS = {
  11155111: "ethereum-sepolia",
  84532: "base-sepolia",
  97: "bsc-testnet",
  421614: "arbitrum-sepolia",
  11155420: "optimism-sepolia",
  80002: "polygon-amoy",
  // Ephemery: a public Ethereum testnet that resets weekly. Its genesis dev
  // accounts are publicly documented, which makes unattended deployment
  // possible. Everything on it is wiped on reset — it is a test target, not
  // a home for anything of value.
  39438166: "ephemery",
};

async function main() {
  const RPC = process.env.RPC_URL;
  const PK = process.env.DEPLOYER_PRIVATE_KEY;
  const SUPPLY = BigInt(process.env.SUPPLY_WHOLE ?? "1000000000");
  const DRY = process.env.DRY_RUN === "1";

  if (!RPC) throw new Error("RPC_URL is required");
  if (!PK && !DRY) throw new Error("DEPLOYER_PRIVATE_KEY is required (or set DRY_RUN=1)");

  const provider = new ethers.JsonRpcProvider(RPC);
  const net = await provider.getNetwork();
  const chainId = Number(net.chainId);
  const isTestnet = chainId in TESTNETS;

  console.log("── target ──");
  console.log("  rpc      :", RPC);
  console.log("  chainId  :", chainId, isTestnet ? `(${TESTNETS[chainId]})` : "(UNRECOGNISED)");

  if (!isTestnet && process.env.ALLOW_MAINNET !== "1") {
    throw new Error(
      `chain ${chainId} is not a known testnet. Deploying to mainnet requires ` +
        `ALLOW_MAINNET=1 and a completed audit. Refusing.`
    );
  }

  const wallet = PK ? new ethers.Wallet(PK, provider) : null;
  if (wallet) {
    const bal = await provider.getBalance(wallet.address);
    console.log("  deployer :", wallet.address);
    console.log("  balance  :", ethers.formatEther(bal), "native");
    if (bal === 0n && !DRY) throw new Error("deployer has zero balance — fund it from a faucet first");
  }

  const holder = process.env.HOLDER ?? wallet?.address;
  const supplyWei = SUPPLY * 10n ** 18n;

  console.log("  supply   :", SUPPLY.toLocaleString(), "CYPR");
  console.log("  holder   :", holder);

  const factory = new ethers.ContractFactory(ART.abi, ART.bytecode, wallet ?? provider);
  const deployTx = await factory.getDeployTransaction(holder, SUPPLY);

  const gasEst = await provider.estimateGas({ ...deployTx, from: holder });
  const fee = await provider.getFeeData();
  const cost = gasEst * (fee.maxFeePerGas ?? fee.gasPrice ?? 0n);
  console.log("  gas est  :", gasEst.toString());
  console.log("  max cost :", ethers.formatEther(cost), "native");

  if (DRY) {
    console.log("\nDRY_RUN=1 — nothing deployed.");
    return;
  }

  console.log("\nDeploying...");
  const token = await factory.deploy(holder, SUPPLY);
  const rcpt = await token.deploymentTransaction().wait();
  const addr = await token.getAddress();

  // Verify the deployment on-chain, not just from our own transaction.
  const [onchainSupply, onchainSymbol, onchainName, holderBal] = await Promise.all([
    token.totalSupply(),
    token.symbol(),
    token.name(),
    token.balanceOf(holder),
  ]);

  const ok =
    onchainSupply === supplyWei &&
    onchainSymbol === "CYPR" &&
    onchainName === "CypherCoin" &&
    holderBal === supplyWei;

  const result = {
    ok,
    chainId,
    network: isTestnet ? TESTNETS[chainId] : `chain-${chainId}`,
    contract: addr,
    deployer: wallet.address,
    holder,
    supply: SUPPLY.toString(),
    supplyWei: supplyWei.toString(),
    txHash: rcpt.hash,
    block: rcpt.blockNumber,
    gasUsed: rcpt.gasUsed.toString(),
    verified: {
      totalSupply: onchainSupply.toString(),
      symbol: onchainSymbol,
      name: onchainName,
      holderBalance: holderBal.toString(),
    },
    explorer: explorerFor(chainId, addr),
  };

  fs.mkdirSync(path.join(__dirname, "..", "deployments"), { recursive: true });
  const out = path.join(__dirname, "..", "deployments", `${result.network}.json`);
  fs.writeFileSync(out, JSON.stringify(result, null, 2));

  console.log("\n── deployed ──");
  console.log(JSON.stringify(result, null, 2));
  console.log("\nOn-chain verification:", ok ? "PASSED" : "FAILED");
  if (!ok) process.exit(1);
}

function explorerFor(chainId, addr) {
  const base = {
    11155111: "https://sepolia.etherscan.io",
    84532: "https://sepolia.basescan.org",
    97: "https://testnet.bscscan.com",
    421614: "https://sepolia.arbiscan.io",
    11155420: "https://sepolia-optimism.etherscan.io",
    80002: "https://amoy.polygonscan.com",
    39438166: "https://explorer.ephemery.dev",
  }[chainId];
  return base ? `${base}/address/${addr}` : null;
}

main().catch((e) => {
  console.error("DEPLOY FAILED:", e.message);
  process.exit(1);
});
