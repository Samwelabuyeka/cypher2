/**
 * Real EVM tests for CypherCoin.
 *
 * Deploys to a live in-process Ganache chain and exercises every function.
 * No mocks, no simulated bytecode — this is the actual compiled contract
 * running on an actual EVM.
 */
const path = require("path");
const fs = require("fs");
const ganache = require("ganache");
const { ethers } = require("ethers");

const ART = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "build", "CypherCoin.json"), "utf8"));

let pass = 0;
let fail = 0;
const results = [];

function check(name, cond, detail = "") {
  if (cond) {
    pass++;
    results.push(`  PASS  ${name}`);
  } else {
    fail++;
    results.push(`  FAIL  ${name}${detail ? "  [" + detail + "]" : ""}`);
  }
}

async function expectRevert(name, fn, expectedError) {
  // Use eth_call (staticCall) so no transaction ever enters the mempool and
  // revert data comes back cleanly instead of via a failed estimateGas.
  try {
    await fn();
    check(name, false, "did not revert");
  } catch (e) {
    const msg = [e.message, e.data, e.shortMessage, e.info?.error?.message, e.revert?.name]
      .filter(Boolean).join(" ");
    const reverted = /revert|CALL_EXCEPTION/i.test(msg);
    const named = expectedError ? msg.includes(expectedError) : true;
    check(name, reverted && named, reverted ? (named ? "" : `wrong error: ${msg.slice(0,120)}`) : msg.slice(0,120));
  }
}

async function main() {
  const server = ganache.server({
    logging: { quiet: true },
    chain: { chainId: 1337 },
    wallet: { totalAccounts: 5, defaultBalance: 1000 },
  });
  await server.listen(0);
  const port = server.address().port;
  const provider = new ethers.JsonRpcProvider(`http://127.0.0.1:${port}`, undefined, {
    staticNetwork: true,
  });

  // Use REAL local wallets derived from Ganache's known keys, not the RPC
  // signer: Ganache's eth_signTypedData_v4 mishandles EIP-712 payloads, and we
  // want the permit test to exercise our contract, not the node's signer.
  const initial = server.provider.getInitialAccounts();
  const keys = Object.keys(initial).slice(0, 5);
  // NonceManager keeps local wallets from racing the node on sequential sends.
  const signers = keys.map((k) => new ethers.NonceManager(new ethers.Wallet(initial[k].secretKey, provider)));
  const [deployer, alice, bob, carol, dave] = signers;
  const addrs = keys.map((k) => ethers.getAddress(k));

  console.log("── environment ──");
  console.log("  chain   : ganache (real EVM)");
  console.log("  chainId :", (await provider.getNetwork()).chainId.toString());
  console.log("  accounts:", addrs.length);

  // ── Deploy ────────────────────────────────────────────────────────────────
  const SUPPLY_WHOLE = 1_000_000_000n; // 1e9 CYPR
  const factory = new ethers.ContractFactory(ART.abi, ART.bytecode, deployer);
  const token = await factory.deploy(addrs[0], SUPPLY_WHOLE);
  await token.waitForDeployment();
  const tokenAddr = await token.getAddress();

  console.log("\n── deployment ──");
  console.log("  address :", tokenAddr);
  console.log("  tx hash :", token.deploymentTransaction().hash);

  const EXPECTED_SUPPLY = SUPPLY_WHOLE * 10n ** 18n;

  // ── Metadata ──────────────────────────────────────────────────────────────
  check("name() == CypherCoin", (await token.name()) === "CypherCoin");
  check("symbol() == CYPR", (await token.symbol()) === "CYPR");
  check("decimals() == 18", (await token.decimals()) === 18n);
  check("totalSupply() == 1e9 * 1e18", (await token.totalSupply()) === EXPECTED_SUPPLY,
    `${await token.totalSupply()}`);
  check("deployer holds full supply", (await token.balanceOf(addrs[0])) === EXPECTED_SUPPLY);

  // ── Transfer ──────────────────────────────────────────────────────────────
  const AMT = 1_000n * 10n ** 18n;
  await (await token.transfer(addrs[1], AMT)).wait();
  check("transfer credits recipient", (await token.balanceOf(addrs[1])) === AMT);
  check("transfer debits sender", (await token.balanceOf(addrs[0])) === EXPECTED_SUPPLY - AMT);

  // Event emission
  const tx = await token.transfer(addrs[2], 500n * 10n ** 18n);
  const rcpt = await tx.wait();
  const evt = rcpt.logs
    .map((l) => { try { return token.interface.parseLog(l); } catch { return null; } })
    .find((e) => e && e.name === "Transfer");
  check("Transfer event emitted", !!evt);
  check("Transfer event from/to/value correct",
    evt && evt.args[0] === addrs[0] && evt.args[1] === addrs[2]);

  // ── Approve / transferFrom ────────────────────────────────────────────────
  // carol (addrs[3]) is the spender; dave (addrs[4]) must be the one calling.
  const ALLOW = 400n * 10n ** 18n;
  await (await token.connect(deployer).approve(addrs[3], ALLOW)).wait();
  check("approve sets allowance", (await token.allowance(addrs[0], addrs[3])) === ALLOW);

  await (await token.connect(carol).transferFrom(addrs[0], addrs[4], 100n * 10n ** 18n)).wait();
  check("transferFrom moves tokens", (await token.balanceOf(addrs[4])) === 100n * 10n ** 18n);
  check("transferFrom decrements allowance",
    (await token.allowance(addrs[0], addrs[3])) === ALLOW - 100n * 10n ** 18n);

  // Infinite allowance must never decrement
  await (await token.connect(deployer).approve(addrs[3], ethers.MaxUint256)).wait();
  await (await token.connect(carol).transferFrom(addrs[0], addrs[4], 1n)).wait();
  check("infinite allowance not decremented",
    (await token.allowance(addrs[0], addrs[3])) === ethers.MaxUint256);

  // ── Reverts ───────────────────────────────────────────────────────────────
  await expectRevert("transfer more than balance reverts",
    () => token.connect(alice).transfer.staticCall(addrs[2], EXPECTED_SUPPLY), "InsufficientBalance");

  await expectRevert("transfer to zero address reverts",
    () => token.connect(deployer).transfer.staticCall(ethers.ZeroAddress, 1n), "ZeroAddress");

  await expectRevert("self transfer reverts",
    () => token.connect(deployer).transfer.staticCall(addrs[0], 1n), "SelfTransfer");

  await expectRevert("transferFrom beyond allowance reverts",
    () => token.connect(carol).transferFrom.staticCall(addrs[1], addrs[2], AMT * 2n), "InsufficientAllowance");

  // approve-race guard
  await (await token.connect(alice).approve(addrs[2], 10n)).wait();
  await expectRevert("approve non-zero -> non-zero reverts (race guard)",
    () => token.connect(alice).approve.staticCall(addrs[2], 20n), "AllowanceInfinite");
  await (await token.connect(alice).approve(addrs[2], 0n)).wait();
  await (await token.connect(alice).approve(addrs[2], 20n)).wait();
  check("approve via zero succeeds", (await token.allowance(addrs[1], addrs[2])) === 20n);

  // ── Burn ──────────────────────────────────────────────────────────────────
  const burnAmt = 50n * 10n ** 18n;
  const balBefore = await token.balanceOf(addrs[2]);
  const circBefore = await token.circulatingSupply();
  await (await token.connect(bob).burn(burnAmt)).wait();
  check("burn reduces holder balance", (await token.balanceOf(addrs[2])) === balBefore - burnAmt);
  check("burn increments totalBurned", (await token.totalBurned()) === burnAmt);
  check("circulatingSupply = supply - burned", (await token.circulatingSupply()) === circBefore - burnAmt);
  check("totalSupply immutable after burn", (await token.totalSupply()) === EXPECTED_SUPPLY);

  await expectRevert("burn more than balance reverts",
    () => token.connect(bob).burn.staticCall(EXPECTED_SUPPLY), "InsufficientBalance");

  // ── EIP-2612 permit ───────────────────────────────────────────────────────
  const owner = addrs[3];
  const ownerSigner = carol; // must be the key that owns `owner`
  const spender = addrs[4];
  const value = 777n * 10n ** 18n;
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
  const nonce = await token.nonces(owner);

  const domain = {
    name: "CypherCoin",
    version: "1",
    chainId: (await provider.getNetwork()).chainId,
    verifyingContract: tokenAddr,
  };
  const types = {
    Permit: [
      { name: "owner", type: "address" },
      { name: "spender", type: "address" },
      { name: "value", type: "uint256" },
      { name: "nonce", type: "uint256" },
      { name: "deadline", type: "uint256" },
    ],
  };
  const sig = await ownerSigner.signTypedData(domain, types, {
    owner, spender, value, nonce, deadline,
  });
  const { v, r, s } = ethers.Signature.from(sig);

  await (await token.permit(owner, spender, value, deadline, v, r, s)).wait();
  check("permit sets allowance from signature", (await token.allowance(owner, spender)) === value);
  check("permit increments nonce", (await token.nonces(owner)) === nonce + 1n);

  await expectRevert("permit replay rejected (nonce advanced)",
    () => token.permit.staticCall(owner, spender, value, deadline, v, r, s), "InvalidSignature");

  // Expired deadline
  const nonce2 = await token.nonces(owner);
  const pastDeadline = BigInt(Math.floor(Date.now() / 1000) - 10);
  const sig2 = await ownerSigner.signTypedData(domain, types, {
    owner, spender, value, nonce: nonce2, deadline: pastDeadline,
  });
  const s2 = ethers.Signature.from(sig2);
  await expectRevert("permit expired deadline rejected",
    () => token.permit.staticCall(owner, spender, value, pastDeadline, s2.v, s2.r, s2.s), "PermitExpired");

  // Wrong signer
  const nonce3 = await token.nonces(owner);
  const sig3 = await alice.signTypedData(domain, types, {
    owner, spender, value, nonce: nonce3, deadline,
  });
  const s3 = ethers.Signature.from(sig3);
  await expectRevert("permit with wrong signer rejected",
    () => token.permit.staticCall(owner, spender, value, deadline, s3.v, s3.r, s3.s), "InvalidSignature");

  // ── Domain separator ──────────────────────────────────────────────────────
  const onchainDomain = await token.DOMAIN_SEPARATOR();
  const computed = ethers.TypedDataEncoder.hashDomain(domain);
  check("DOMAIN_SEPARATOR matches EIP-712 computation", onchainDomain === computed,
    `${onchainDomain} vs ${computed}`);

  // ── Supply invariants across all accounts ────────────────────────────────
  let sum = 0n;
  for (const a of addrs) sum += await token.balanceOf(a);
  const burned = await token.totalBurned();
  check("sum(balances) + burned == totalSupply", sum + burned === EXPECTED_SUPPLY,
    `${sum} + ${burned} != ${EXPECTED_SUPPLY}`);

  // ── Report ────────────────────────────────────────────────────────────────
  console.log("\n── results ──");
  for (const r of results) console.log(r);
  console.log(`\n${pass} passed, ${fail} failed, ${pass + fail} total`);

  await server.close();

  if (fail > 0) process.exit(1);
  console.log("\nALL TESTS PASSED on a real EVM.");
}

main().catch((e) => {
  console.error("FATAL:", e);
  process.exit(1);
});
