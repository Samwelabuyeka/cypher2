#!/usr/bin/env bash
# Start the CypherChain TESTNET node. No real value. Mainnet gates: 0/12.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DATA_DIR="${CYPHER_DATA_DIR:-$HERE/../../runtime/data/cypherchain}"
PORT="${CYPHER_PORT:-8545}"

if [[ ! -f "$DATA_DIR/genesis.json" ]]; then
  echo "No genesis found. Running the genesis ceremony first..."
  ( cd "$HERE/.." && .venv/bin/python scripts/cypher_init.py --chain-id cypher-testnet-1 --validators 4 )
fi

export CYPHER_DATA_DIR="$DATA_DIR"
export CYPHER_NODE_TOKEN="${CYPHER_NODE_TOKEN:-$(head -c 32 /dev/urandom | base64 | tr -d '/+=' | head -c 40)}"
export CYPHER_FAUCET="${CYPHER_FAUCET:-1}"

echo "CypherChain testnet"
echo "  data dir : $DATA_DIR"
echo "  port     : $PORT"
echo "  token    : ${CYPHER_NODE_TOKEN:0:8}…  (export CYPHER_NODE_TOKEN to reuse)"
( cd "$HERE" && exec ../.venv/bin/python -m uvicorn cypher_node:app \
    --host 0.0.0.0 --port "$PORT" --workers 1 --log-level warning )
