/**
 * Independently re-verify a deployment record against the live chain.
 *
 *   node scripts/verify-live.js                      # verify all records
 *   node scripts/verify-live.js deployments/ephemery.json
 *
 * Why this exists: a deployment JSON file is a *claim*. It is written by our
 * own deploy script, so reading it back proves nothing. This script ignores
 * every field except network/contract/txHash, re-fetches them from the chain
 * over RPC, and reports what is actually there. A record whose tx does not
 * exist, whose address has no code, or whose supply does not match is
 * reported as FAILED — never assumed true.
 *
 * Exit code is non-zero if any record fails, so it can gate CI.
 */
const fs = require("fs");
const path = require("path");
const { ethers } = require("ethers");

const ART = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "build", "CypherCoin.json"), "utf8")
);

const RPC = {
  11155111: "https://sepolia.drpc.org",
  84532: "https://sepolia.base.org",
  97: "https://data-seed-prebsc-1-s1.bnbchain.org:8545",
  421614: "https://sepolia-rollup.arbitrum.io/rpc",
  11155420: "https://sepolia.optimism.io",
  80002: "https://rpc-amoy.polygon.technology",
  39438166: "https://rpc.ephemery.dev",
};

// Ephemery wipes itself weekly, so a record can legitimately disappear.
// That is a KNOWN-EPHEMERAL outcome, not a lie — reported differently.
const VOLATILE_CHAINS = new Set([39438166]);

function timeout(ms) {
  return new Promise((_, rej) => setTimeout(() => rej(new Error(`rpc timeout ${ms}ms`)), ms));
}

async function verifyRecord(file) {
  const rec = JSON.parse(fs.readFileSync(file, "utf8"));
  const name = path.basename(file);
  const chainId = Number(rec.chainId);
  const out = { file: name, network: rec.network, chainId, contract: rec.contract };

  // Not every file in deployments/ is a deployment record — funding.json and
  // similar sidecar notes have no contract or txHash. Skip them explicitly
  // instead of crashing on undefined fields.
  if (!rec.contract || !rec.txHash || !rec.chainId) {
    return { ...out, status: "SKIPPED", detail: "not a deployment record (no contract/txHash/chainId)" };
  }

  const url = RPC[chainId];
  if (!url) return { ...out, status: "UNVERIFIABLE", detail: `no RPC mapped for chain ${chainId}` };

  try {
    const provider = new ethers.JsonRpcProvider(url, chainId, { staticNetwork: true });

    const [net, latest] = await Promise.race([
      Promise.all([provider.getNetwork(), provider.getBlockNumber()]),
      timeout(20000),
    ]);
    out.rpcChainId = Number(net.chainId);
    out.chainHead = latest;

    if (out.rpcChainId !== chainId) {
      return { ...out, status: "FAILED", detail: `RPC is chain ${out.rpcChainId}, record says ${chainId}` };
    }

    // 1. Does the claimed deploy transaction exist at all?
    const tx = await provider.getTransaction(rec.txHash);
    if (!tx) {
      return {
        ...out,
        status: VOLATILE_CHAINS.has(chainId) ? "RESET" : "FAILED",
        detail: "claimed deploy tx does not exist on this chain",
      };
    }
    out.txTo = tx.to;
    out.txFrom = tx.from;

    // 2. Is there actually contract code at the claimed address?
    const code = await provider.getCode(rec.contract);
    if (code === "0x") {
      return {
        ...out,
        status: VOLATILE_CHAINS.has(chainId) ? "RESET" : "FAILED",
        detail: "no contract code at claimed address",
      };
    }
    out.codeBytes = (code.length - 2) / 2;

    // 3. Does the deployed state match the claim?
    const token = new ethers.Contract(rec.contract, ART.abi, provider);
    const [supply, symbol, tokenName, holderBal] = await Promise.all([
      token.totalSupply(),
      token.symbol(),
      token.name(),
      token.balanceOf(rec.holder),
    ]);

    out.totalSupply = ethers.formatUnits(supply, 18);
    out.symbol = symbol;
    out.name = tokenName;
    out.holderBalance = ethers.formatUnits(holderBal, 18);

    // Compare against the record's declared supply. Records written by
    // scripts/deploy.js carry a `verified` block; records written by other
    // tooling may only have supply/supplyWei. Never throw on a missing field —
    // fall back to the declared supply and report which source was used.
    const declaredSupply = rec.verified?.totalSupply ?? rec.supplyWei ?? null;
    const declaredSymbol = rec.verified?.symbol ?? "CYPR";
    const declaredName = rec.verified?.name ?? "CypherCoin";

    if (declaredSupply === null) {
      return {
        ...out,
        status: "UNVERIFIABLE",
        detail: "record declares no expected supply — nothing to compare against",
      };
    }

    const checks = {
      supplyMatches: supply.toString() === String(declaredSupply),
      symbolMatches: symbol === declaredSymbol,
      nameMatches: tokenName === declaredName,
      deployerMatched: tx.from.toLowerCase() === String(rec.deployer).toLowerCase(),
    };
    out.checks = checks;

    const allOk = Object.values(checks).every(Boolean);
    return {
      ...out,
      status: allOk ? "VERIFIED" : "FAILED",
      detail: allOk ? "chain state matches record" : "chain state disagrees with record",
    };
  } catch (e) {
    return { ...out, status: "ERROR", detail: e.shortMessage || e.message };
  }
}

async function main() {
  const args = process.argv.slice(2);
  const files = args.length
    ? args
    : fs
        .readdirSync(path.join(__dirname, "..", "deployments"))
        .filter((f) => f.endsWith(".json"))
        .map((f) => path.join(__dirname, "..", "deployments", f));

  if (!files.length) {
    console.log("No deployment records found.");
    return;
  }

  let failed = 0;
  let skipped = 0;
  for (const f of files) {
    const r = await verifyRecord(f);
    if (r.status === "SKIPPED") {
      skipped++;
      continue;
    }
    const bad = r.status === "FAILED" || r.status === "ERROR" || r.status === "UNVERIFIABLE";
    if (bad) failed++;
    console.log(`\n── ${r.file} ──`);
    console.log("  status   :", r.status);
    console.log("  network  :", r.network, `(chainId ${r.chainId})`);
    console.log("  contract :", r.contract);
    if (r.chainHead !== undefined) console.log("  chainHead:", r.chainHead);
    if (r.codeBytes !== undefined) console.log("  codeBytes:", r.codeBytes);
    if (r.totalSupply !== undefined) {
      console.log("  name/sym :", r.name, r.symbol);
      console.log("  supply   :", r.totalSupply);
      console.log("  holderBal:", r.holderBalance);
      console.log("  checks   :", JSON.stringify(r.checks));
    }
    console.log("  detail   :", r.detail);
  }

  console.log(
    failed === 0
      ? "\nAll records verified against live chain state."
      : `\n${failed} record(s) could not be verified. Do not trust them.`
  );
  if (failed) process.exit(1);
}

main().catch((e) => {
  console.error("VERIFY FAILED:", e.message);
  process.exit(1);
});
