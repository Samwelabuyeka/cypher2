#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
export WINEPREFIX="$SCRIPT_DIR/wineprefix"
export WINEDLLOVERRIDES="mscoree,mshtml="

MT5_PATH="$WINEPREFIX/drive_c/Program Files/MetaTrader 5"

echo "=== Cypher MetaTrader 5 Wine Runner ==="
echo "Wine Version : $(wine --version)"
echo "Wine Prefix  : $WINEPREFIX"
echo "MT5 Directory: $MT5_PATH"

mkdir -p "$MT5_PATH/MQL5/Experts"
cp -f "$SCRIPT_DIR/MQL5/Experts/CypherQuantumRobot.mq5" "$MT5_PATH/MQL5/Experts/CypherQuantumRobot.mq5"
cp -f "$SCRIPT_DIR/config/tester_btcusd.ini" "$MT5_PATH/Config/tester_btcusd.ini"

if [[ "${1:-}" == "--compile-only" ]]; then
  echo "Compiling CypherQuantumRobot.mq5 with MetaEditor64.exe..."
  xvfb-run -a wine "$MT5_PATH/MetaEditor64.exe" /compile:"C:\\Program Files\\MetaTrader 5\\MQL5\\Experts\\CypherQuantumRobot.mq5" /log:"C:\\Program Files\\MetaTrader 5\\MQL5\\Experts\\compile.log" || true
  exit 0
fi

echo "Running Cypher Full Backtest + Walk-Forward + Forward Paper Test Suite..."
cd "$REPO_ROOT/runtime"
npx tsx src/mt5Runner.ts
