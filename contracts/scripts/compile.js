/**
 * Compile CypherCoin.sol with solc-js.
 * Emits: build/CypherCoin.json { abi, bytecode, deployedBytecode, metadata }
 */
const fs = require("fs");
const path = require("path");
const solc = require("solc");

const SRC = path.join(__dirname, "..", "src");
const OUT = path.join(__dirname, "..", "build");

function readSources(dir) {
  const sources = {};
  for (const f of fs.readdirSync(dir)) {
    if (f.endsWith(".sol")) {
      sources[f] = { content: fs.readFileSync(path.join(dir, f), "utf8") };
    }
  }
  return sources;
}

function main() {
  const sources = readSources(SRC);
  const input = {
    language: "Solidity",
    sources,
    settings: {
      optimizer: { enabled: true, runs: 200 },
      evmVersion: "paris",
      outputSelection: {
        "*": { "*": ["abi", "evm.bytecode.object", "evm.deployedBytecode.object", "metadata"] },
      },
    },
  };

  const out = JSON.parse(solc.compile(JSON.stringify(input)));

  const errors = (out.errors ?? []).filter((e) => e.severity === "error");
  const warnings = (out.errors ?? []).filter((e) => e.severity === "warning");

  if (warnings.length) {
    console.log("── warnings ──");
    for (const w of warnings) console.log("  " + w.formattedMessage.trim());
  }
  if (errors.length) {
    console.error("── COMPILE FAILED ──");
    for (const e of errors) console.error(e.formattedMessage);
    process.exit(1);
  }

  fs.mkdirSync(OUT, { recursive: true });

  for (const [file, contracts] of Object.entries(out.contracts)) {
    for (const [name, c] of Object.entries(contracts)) {
      const artifact = {
        contractName: name,
        sourceFile: file,
        abi: c.abi,
        bytecode: "0x" + c.evm.bytecode.object,
        deployedBytecode: "0x" + c.evm.deployedBytecode.object,
        compiler: solc.version(),
      };
      const p = path.join(OUT, `${name}.json`);
      fs.writeFileSync(p, JSON.stringify(artifact, null, 2));
      console.log(
        `${name.padEnd(14)} abi=${String(c.abi.length).padStart(3)} items  ` +
          `bytecode=${(artifact.bytecode.length / 2 - 1).toLocaleString()} bytes  -> ${p}`
      );
    }
  }
  console.log(`\ncompiler: ${solc.version()}`);
}

main();
