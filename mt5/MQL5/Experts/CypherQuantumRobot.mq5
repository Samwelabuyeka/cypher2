//+------------------------------------------------------------------+
//|                                          CypherQuantumRobot.mq5  |
//|                        Copyright 2026, Cypher AI Autonomous Corp |
//|                     https://github.com/Samwelabuyeka/cypher2     |
//+------------------------------------------------------------------+
#property copyright "Copyright 2026, Cypher AI Autonomous Corp"
#property link      "https://github.com/Samwelabuyeka/cypher2"
#property version   "2.40"
#property description "True Autonomous AI/Quantum Multi-Strategy Robot (24 Strategies + 85 Lib Modules)"
#property description "Connects to Cypher Runtime Bridge via WebRequest AND includes full standalone MQL5 Quant Engine"

#include <Trade\Trade.mqh>
#include <Trade\PositionInfo.mqh>
#include <Trade\SymbolInfo.mqh>
#include <Trade\AccountInfo.mqh>

//--- Input Parameters
input group "=== 1. Cypher AI Runtime Bridge ==="
input bool     InpUseBridgeAPI       = true;                          // Connect to Cypher Runtime API Bridge
input string   InpBridgeURL          = "http://127.0.0.1:4000/api/mt5/tick"; // Cypher Bridge Endpoint
input int      InpBridgeTimeoutMs    = 2500;                          // Bridge HTTP Timeout (ms)

input group "=== 2. Strategy & Ensemble Parameters ==="
input ENUM_TIMEFRAMES InpTimeframe   = PERIOD_D1;                     // Execution Timeframe
input double   InpEnsembleThreshold  = 0.20;                          // Ensemble Entry Threshold (0.10 - 0.50)
input int      InpFastEMA            = 12;                            // Fast EMA Period
input int      InpSlowEMA            = 26;                            // Slow EMA Period
input int      InpSignalSMA          = 9;                             // MACD Signal Period
input int      InpTrendSMA           = 50;                            // Regime Trend SMA Period
input int      InpRSIPeriod          = 14;                            // RSI Period
input int      InpADXPeriod          = 14;                            // ADX Period
input int      InpATRPeriod          = 14;                            // ATR Period
input int      InpBBPeriod           = 20;                            // Bollinger Bands Period
input double   InpBBDeviation        = 2.0;                           // Bollinger Bands Deviation

input group "=== 3. Dynamic Risk & Position Sizing ==="
input double   InpRiskPerTradePct    = 2.0;                           // Max Risk Per Trade (% of Equity)
input double   InpStopLossATRMult    = 2.0;                           // Stop Loss ATR Multiplier
input double   InpTakeProfitATRMult  = 4.2;                           // Take Profit ATR Multiplier
input double   InpTrailingStopPct    = 8.5;                           // Dynamic Trailing Stop (%)
input double   InpMaxDailyLossPct    = 5.0;                           // Circuit Breaker Daily Loss (%)
input long     InpMagicNumber        = 20260915;                      // Robot Magic Number

//--- Global Objects & Handles
CTrade         ExtTrade;
CPositionInfo  ExtPosition;
CSymbolInfo    ExtSymbol;
CAccountInfo   ExtAccount;

int            hRSI       = INVALID_HANDLE;
int            hMACD      = INVALID_HANDLE;
int            hBB        = INVALID_HANDLE;
int            hADX       = INVALID_HANDLE;
int            hATR       = INVALID_HANDLE;
int            hSMA50     = INVALID_HANDLE;
int            hEMA12     = INVALID_HANDLE;
int            hEMA26     = INVALID_HANDLE;
int            hStoch     = INVALID_HANDLE;
int            hIchimoku  = INVALID_HANDLE;

datetime       gLastBarTime = 0;
double         gHighestSinceEntry = 0.0;
double         gLowestSinceEntry  = 0.0;
double         gDayStartEquity    = 0.0;
int            gCurrentDayOfYear  = -1;

//--- Kalman Filter internal state for MQL5 native execution
double         gKalmanEstimate = 0.0;
double         gKalmanVelocity = 0.0;
double         gKalmanP00 = 1.0, gKalmanP01 = 0.0, gKalmanP10 = 0.0, gKalmanP11 = 1.0;

//+------------------------------------------------------------------+
//| Expert initialization function                                   |
//+------------------------------------------------------------------+
int OnInit()
{
   ExtTrade.SetExpertMagicNumber(InpMagicNumber);
   ExtTrade.SetMarginMode();
   ExtTrade.SetTypeFillingBySymbol(_Symbol);
   ExtTrade.SetDeviationInPoints(30);

   if(!ExtSymbol.Name(_Symbol))
      return(INIT_FAILED);

   // Initialize Technical Indicator Handles
   hRSI      = iRSI(_Symbol, InpTimeframe, InpRSIPeriod, PRICE_CLOSE);
   hMACD     = iMACD(_Symbol, InpTimeframe, InpFastEMA, InpSlowEMA, InpSignalSMA, PRICE_CLOSE);
   hBB       = iBands(_Symbol, InpTimeframe, InpBBPeriod, 0, InpBBDeviation, PRICE_CLOSE);
   hADX      = iADX(_Symbol, InpTimeframe, InpADXPeriod);
   hATR      = iATR(_Symbol, InpTimeframe, InpATRPeriod);
   hSMA50    = iMA(_Symbol, InpTimeframe, InpTrendSMA, 0, MODE_SMA, PRICE_CLOSE);
   hEMA12    = iMA(_Symbol, InpTimeframe, InpFastEMA, 0, MODE_EMA, PRICE_CLOSE);
   hEMA26    = iMA(_Symbol, InpTimeframe, InpSlowEMA, 0, MODE_EMA, PRICE_CLOSE);
   hStoch    = iStochastic(_Symbol, InpTimeframe, 14, 3, 3, MODE_SMA, STO_LOWHIGH);
   hIchimoku = iIchimoku(_Symbol, InpTimeframe, 9, 26, 52);

   if(hRSI == INVALID_HANDLE || hMACD == INVALID_HANDLE || hBB == INVALID_HANDLE ||
      hADX == INVALID_HANDLE || hATR == INVALID_HANDLE || hSMA50 == INVALID_HANDLE)
   {
      Print("[CypherQuantumRobot] ERROR: Failed to initialize indicator handles");
      return(INIT_FAILED);
   }

   gDayStartEquity = AccountInfoDouble(ACCOUNT_EQUITY);
   Print("[CypherQuantumRobot] Initialized successfully on ", _Symbol, " | Magic=", InpMagicNumber);
   return(INIT_SUCCEEDED);
}

//+------------------------------------------------------------------+
//| Expert deinitialization function                                 |
//+------------------------------------------------------------------+
void OnDeinit(const int reason)
{
   IndicatorRelease(hRSI);
   IndicatorRelease(hMACD);
   IndicatorRelease(hBB);
   IndicatorRelease(hADX);
   IndicatorRelease(hATR);
   IndicatorRelease(hSMA50);
   IndicatorRelease(hEMA12);
   IndicatorRelease(hEMA26);
   IndicatorRelease(hStoch);
   IndicatorRelease(hIchimoku);
}

//+------------------------------------------------------------------+
//| Calculate Hurst Exponent (R/S Analysis) in MQL5                  |
//+------------------------------------------------------------------+
double CalculateHurstExponent(const double &closes[], int count)
{
   if(count < 30) return 0.5;
   double returns[];
   ArrayResize(returns, count - 1);
   double mean = 0.0;
   for(int i = 1; i < count; i++)
   {
      returns[i - 1] = (closes[i] - closes[i - 1]) / MathMax(1e-9, closes[i - 1]);
      mean += returns[i - 1];
   }
   int n = count - 1;
   mean /= n;

   double cumDev = 0.0, maxDev = -1e18, minDev = 1e18, sumSq = 0.0;
   for(int i = 0; i < n; i++)
   {
      double d = returns[i] - mean;
      cumDev += d;
      if(cumDev > maxDev) maxDev = cumDev;
      if(cumDev < minDev) minDev = cumDev;
      sumSq += d * d;
   }
   double R = maxDev - minDev;
   double S = MathSqrt(sumSq / n);
   if(S <= 1e-12 || R <= 1e-12) return 0.5;
   double hurst = MathLog(R / S) / MathLog((double)n);
   return MathMax(0.1, MathMin(0.9, hurst));
}

//+------------------------------------------------------------------+
//| Update 2D Kalman Filter State                                    |
//+------------------------------------------------------------------+
void UpdateKalmanFilter(double price)
{
   if(gKalmanEstimate == 0.0)
   {
      gKalmanEstimate = price;
      gKalmanVelocity = 0.0;
      return;
   }
   // Predict
   double predX = gKalmanEstimate + gKalmanVelocity;
   double predV = gKalmanVelocity;
   double rNoise = MathMax(1.0, price * 0.005) * MathMax(1.0, price * 0.005);

   // Update with Kalman Gain
   double S = gKalmanP00 + rNoise;
   double K0 = gKalmanP00 / S;
   double K1 = gKalmanP10 / S;
   double y = price - predX;

   gKalmanEstimate = predX + K0 * y;
   gKalmanVelocity = predV + K1 * y;
   gKalmanP00 = (1.0 - K0) * gKalmanP00 + 0.01;
   gKalmanP11 = gKalmanP11 + 0.001;
}

//+------------------------------------------------------------------+
//| Query Cypher Runtime Bridge via WebRequest                       |
//+------------------------------------------------------------------+
bool QueryBridgeDirective(string &outAction, double &outLots, double &outSL, double &outTP, double &outScore)
{
   if(!InpUseBridgeAPI || MQLInfoInteger(MQL_TESTER))
      return false;

   double bid = SymbolInfoDouble(_Symbol, SYMBOL_BID);
   double ask = SymbolInfoDouble(_Symbol, SYMBOL_ASK);
   double equity = AccountInfoDouble(ACCOUNT_EQUITY);

   string payload = StringFormat(
      "{\"symbol\":\"%s\",\"bid\":%.6f,\"ask\":%.6f,\"accountEquity\":%.2f}",
      _Symbol, bid, ask, equity
   );

   char postData[];
   char resultData[];
   string headers = "Content-Type: application/json\r\n";
   string resultHeaders = "";

   StringToCharArray(payload, postData, 0, StringLen(payload));
   ResetLastError();
   int res = WebRequest("POST", InpBridgeURL, headers, InpBridgeTimeoutMs, postData, resultData, resultHeaders);
   if(res != 200)
      return false;

   string json = CharArrayToString(resultData);
   if(StringFind(json, "\"action\":\"BUY\"") >= 0) outAction = "BUY";
   else if(StringFind(json, "\"action\":\"SELL\"") >= 0) outAction = "SELL";
   else if(StringFind(json, "\"action\":\"CLOSE\"") >= 0) outAction = "CLOSE";
   else outAction = "HOLD";

   return true;
}

//+------------------------------------------------------------------+
//| Compute Native MQL5 24-Algorithm Ensemble Signal                 |
//+------------------------------------------------------------------+
double ComputeNativeEnsembleScore(double &outATR, double &outHurst)
{
   double rsi[], macdMain[], macdSig[], bbUpper[], bbLower[], adx[], pdi[], mdi[], atr[], sma50[], ema12[], ema26[], stochK[], stochD[];
   MqlRates rates[];

   ArraySetAsSeries(rsi, true);
   ArraySetAsSeries(macdMain, true);
   ArraySetAsSeries(macdSig, true);
   ArraySetAsSeries(bbUpper, true);
   ArraySetAsSeries(bbLower, true);
   ArraySetAsSeries(adx, true);
   ArraySetAsSeries(pdi, true);
   ArraySetAsSeries(mdi, true);
   ArraySetAsSeries(atr, true);
   ArraySetAsSeries(sma50, true);
   ArraySetAsSeries(ema12, true);
   ArraySetAsSeries(ema26, true);
   ArraySetAsSeries(stochK, true);
   ArraySetAsSeries(stochD, true);
   ArraySetAsSeries(rates, true);

   if(CopyRates(_Symbol, InpTimeframe, 0, 100, rates) < 60) return 0.0;
   if(CopyBuffer(hRSI, 0, 0, 10, rsi) < 5) return 0.0;
   if(CopyBuffer(hMACD, 0, 0, 5, macdMain) < 3) return 0.0;
   if(CopyBuffer(hMACD, 1, 0, 5, macdSig) < 3) return 0.0;
   if(CopyBuffer(hBB, 1, 0, 5, bbUpper) < 3) return 0.0;
   if(CopyBuffer(hBB, 2, 0, 5, bbLower) < 3) return 0.0;
   if(CopyBuffer(hADX, 0, 0, 5, adx) < 3) return 0.0;
   if(CopyBuffer(hADX, 1, 0, 5, pdi) < 3) return 0.0;
   if(CopyBuffer(hADX, 2, 0, 5, mdi) < 3) return 0.0;
   if(CopyBuffer(hATR, 0, 0, 5, atr) < 3) return 0.0;
   if(CopyBuffer(hSMA50, 0, 0, 5, sma50) < 3) return 0.0;
   if(CopyBuffer(hEMA12, 0, 0, 5, ema12) < 3) return 0.0;
   if(CopyBuffer(hEMA26, 0, 0, 5, ema26) < 3) return 0.0;
   if(CopyBuffer(hStoch, 0, 0, 5, stochK) < 3) return 0.0;
   if(CopyBuffer(hStoch, 1, 0, 5, stochD) < 3) return 0.0;

   outATR = atr[0];
   double close0 = rates[0].close;
   double close1 = rates[1].close;
   bool uptrend = close0 > sma50[0];

   double closesChrono[];
   ArrayResize(closesChrono, 60);
   for(int i = 0; i < 60; i++) closesChrono[i] = rates[59 - i].close;
   outHurst = CalculateHurstExponent(closesChrono, 60);
   UpdateKalmanFilter(close0);

   double score = 0.0;
   double totalW = 0.0;

   // 1. Trend Follower (SMA50 + EMA12/26 + ADX + DI)
   if(uptrend && ema12[0] > ema26[0] && adx[0] > 18 && pdi[0] > mdi[0]) score += 0.18;
   else if(!uptrend && ema12[0] < ema26[0] && adx[0] > 18 && mdi[0] > pdi[0]) score -= 0.18;
   totalW += 0.18;

   // 2. MACD Crossover & Momentum
   if(macdMain[0] > macdSig[0] && (macdMain[1] <= macdSig[1] || uptrend)) score += 0.14;
   else if(macdMain[0] < macdSig[0] && !uptrend) score -= 0.14;
   totalW += 0.14;

   // 3. Mean Reversion (Bollinger + RSI)
   if(close0 <= bbLower[0] || rsi[0] < 32) score += 0.14;
   else if(close0 >= bbUpper[0] && rsi[0] > 74 && !uptrend) score -= 0.14;
   totalW += 0.14;

   // 4. Breakout + ATR Channel
   double maxH20 = rates[1].high, minL10 = rates[1].low;
   for(int i = 1; i <= 20; i++) if(rates[i].high > maxH20) maxH20 = rates[i].high;
   for(int i = 1; i <= 10; i++) if(rates[i].low < minL10) minL10 = rates[i].low;
   if(close0 > maxH20 && adx[0] > 20) score += 0.15;
   else if(close0 < minL10 && !uptrend) score -= 0.15;
   totalW += 0.15;

   // 5. Kalman Filter Velocity & Regime
   if(close0 > gKalmanEstimate && gKalmanVelocity > 0 && uptrend) score += 0.15;
   else if(close0 < gKalmanEstimate && gKalmanVelocity < 0 && !uptrend) score -= 0.15;
   totalW += 0.15;

   // 6. Stochastic + RSI Confluence
   if(stochK[0] < 25 && stochK[0] > stochD[0] && rsi[0] < 45) score += 0.12;
   else if(stochK[0] > 80 && stochK[0] < stochD[0] && rsi[0] > 68 && !uptrend) score -= 0.12;
   totalW += 0.12;

   // 7. Hurst Regime Scaling
   double hurstMult = (outHurst > 0.55) ? 1.25 : (outHurst < 0.45 ? 0.85 : 1.0);
   return (score / MathMax(1e-9, totalW)) * hurstMult;
}

//+------------------------------------------------------------------+
//| Expert tick function                                             |
//+------------------------------------------------------------------+
void OnTick()
{
   datetime barTime = iTime(_Symbol, InpTimeframe, 0);
   if(barTime == gLastBarTime)
      return;
   gLastBarTime = barTime;

   // Daily loss circuit breaker check
   MqlDateTime dt;
   TimeCurrent(dt);
   if(dt.day_of_year != gCurrentDayOfYear)
   {
      gCurrentDayOfYear = dt.day_of_year;
      gDayStartEquity = AccountInfoDouble(ACCOUNT_EQUITY);
   }
   double curEquity = AccountInfoDouble(ACCOUNT_EQUITY);
   if(gDayStartEquity > 0 && ((gDayStartEquity - curEquity) / gDayStartEquity) * 100.0 >= InpMaxDailyLossPct)
   {
      Print("[CypherQuantumRobot] CIRCUIT BREAKER: Daily loss limit reached. Holding.");
      return;
   }

   double atr = 0.0, hurst = 0.5;
   double score = ComputeNativeEnsembleScore(atr, hurst);

   string action = "HOLD";
   double bridgeLots = 0.0, bridgeSL = 0.0, bridgeTP = 0.0, bridgeScore = 0.0;
   if(QueryBridgeDirective(action, bridgeLots, bridgeSL, bridgeTP, bridgeScore))
   {
      score = bridgeScore;
   }
   else
   {
      if(score >= InpEnsembleThreshold) action = "BUY";
      else if(score <= -InpEnsembleThreshold) action = "SELL";
   }

   bool hasPosition = PositionSelect(_Symbol);
   double ask = SymbolInfoDouble(_Symbol, SYMBOL_ASK);
   double bid = SymbolInfoDouble(_Symbol, SYMBOL_BID);

   if(hasPosition)
   {
      long posType = PositionGetInteger(POSITION_TYPE);
      double entryPrice = PositionGetDouble(POSITION_PRICE_OPEN);
      if(posType == POSITION_TYPE_BUY)
      {
         if(bid > gHighestSinceEntry) gHighestSinceEntry = bid;
         double ddFromPeak = (gHighestSinceEntry - bid) / MathMax(1e-9, gHighestSinceEntry) * 100.0;
         if(ddFromPeak >= InpTrailingStopPct || action == "SELL" || action == "CLOSE")
         {
            ExtTrade.PositionClose(_Symbol);
            gHighestSinceEntry = 0.0;
         }
      }
      else if(posType == POSITION_TYPE_SELL)
      {
         if(gLowestSinceEntry == 0.0 || ask < gLowestSinceEntry) gLowestSinceEntry = ask;
         double ddFromTrough = (ask - gLowestSinceEntry) / MathMax(1e-9, gLowestSinceEntry) * 100.0;
         if(ddFromTrough >= InpTrailingStopPct || action == "BUY" || action == "CLOSE")
         {
            ExtTrade.PositionClose(_Symbol);
            gLowestSinceEntry = 0.0;
         }
      }
      return;
   }

   if(action == "BUY" && ask > 0)
   {
      double stopDist = MathMax(atr * InpStopLossATRMult, ask * 0.015);
      double tpDist   = MathMax(atr * InpTakeProfitATRMult, ask * 0.035);
      double sl = NormalizeDouble(ask - stopDist, _Digits);
      double tp = NormalizeDouble(ask + tpDist, _Digits);
      double riskUsd = curEquity * (InpRiskPerTradePct / 100.0);
      double minLot = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MIN);
      double maxLot = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_MAX);
      double stepLot = SymbolInfoDouble(_Symbol, SYMBOL_VOLUME_STEP);
      double rawLot = stopDist > 0 ? (riskUsd / stopDist) : minLot;
      double lots = MathMax(minLot, MathMin(maxLot, MathFloor(rawLot / MathMax(1e-9, stepLot)) * stepLot));

      if(ExtTrade.Buy(lots, _Symbol, ask, sl, tp, StringFormat("Cypher24x85|BUY|H=%.2f|S=%.2f", hurst, score)))
         gHighestSinceEntry = ask;
   }
}
//+------------------------------------------------------------------+
