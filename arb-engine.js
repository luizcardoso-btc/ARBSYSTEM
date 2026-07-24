/**
 * arb-engine.js — Motor de detecção de oportunidades de arbitragem
 * Tipos: Cross-Exchange | Triangular | Funding Rate | Spot-Futures Basis
 */
"use strict";

const { Bybit, Binance, OKX, Kraken, GateIO } = require("./exchanges");

const EXCHANGES     = [Bybit, Binance, OKX, Kraken, GateIO];
const MIN_PROFIT_PCT = 0.15; // mínimo 0.15% após taxas para alertar
const TAKER_FEE     = 0.001; // 0.1% por operação (lado)
const NET_FEE       = TAKER_FEE * 2; // entrada + saída

// Pares monitorados — top 20 por liquidez
const WATCH_PAIRS = [
  "BTCUSDT","ETHUSDT","SOLUSDT","BNBUSDT","XRPUSDT",
  "ADAUSDT","DOGEUSDT","AVAXUSDT","LTCUSDT","LINKUSDT",
  "DOTUSDT","MATICUSDT","ATOMUSDT","NEARUSDT","ETCUSDT",
  "BCHUSDT","XLMUSDT","ALGOUSDT","VETUSDT","FILUSDT",
];

// ── TIPOS DE OPORTUNIDADE ─────────────────────────────────────────────

/**
 * Cross-Exchange: compra no mais barato, vende no mais caro
 */
async function detectCrossExchange(symbol) {
  const results = await Promise.allSettled(
    EXCHANGES.map(ex => ex.getTicker(symbol).catch(()=>null))
  );
  const tickers = results.map(r=>r.value).filter(Boolean);
  if (tickers.length < 2) return null;

  let best = null;
  for (let i=0;i<tickers.length;i++) {
    for (let j=0;j<tickers.length;j++) {
      if (i===j) continue;
      const buyAt  = tickers[i].ask;  // compra no ask
      const sellAt = tickers[j].bid;  // vende no bid
      if (!buyAt || !sellAt) continue;
      const gross  = (sellAt - buyAt) / buyAt * 100;
      const net    = gross - NET_FEE*100;
      if (net > MIN_PROFIT_PCT) {
        if (!best || net > best.profitNet) {
          best = {
            type:       "cross",
            symbol,
            buyExchange:  tickers[i].exchange,
            sellExchange: tickers[j].exchange,
            buyPrice:   buyAt,
            sellPrice:  sellAt,
            profitGross: gross.toFixed(4),
            profitNet:   net.toFixed(4),
            tickers,
            ts: Date.now(),
          };
        }
      }
    }
  }
  return best;
}

/**
 * Triangular: A→B→C→A dentro da Bybit spot
 * Usa 3 pares: BTC/USDT, ETH/BTC, ETH/USDT
 */
async function detectTriangular() {
  const opps = [];

  // Triângulos mais líquidos na Bybit
  const triangles = [
    { pairs:["BTCUSDT","ETHBTC","ETHUSDT"], direction:["buy","sell","sell"] },
    { pairs:["BTCUSDT","BNBBTC","BNBUSDT"], direction:["buy","sell","sell"] },
    { pairs:["ETHUSDT","SOLUSDT","SOLETH"],  direction:["buy","sell","sell"] },
  ];

  for (const tri of triangles) {
    try {
      const [t1,t2,t3] = await Promise.all(
        tri.pairs.map(p => Bybit.getTicker(p, "spot"))
      );
      if(!t1||!t2||!t3) continue;

      // Calcula lucro do ciclo
      let bal = 1000; // USDT inicial
      bal = bal / t1.ask;              // USDT → BTC
      bal = bal / t2.ask;              // BTC → ETH (ou outro)
      bal = bal * t3.bid;              // ETH → USDT
      const gross = (bal-1000)/10;     // % lucro bruto
      const net   = gross - NET_FEE*100*3;
      if (net > MIN_PROFIT_PCT) {
        opps.push({
          type:        "triangular",
          exchange:    "Bybit",
          path:        tri.pairs.join(" → "),
          profitGross: gross.toFixed(4),
          profitNet:   net.toFixed(4),
          startUSDT:   1000,
          endUSDT:     bal.toFixed(4),
          ts: Date.now(),
        });
      }
    } catch {}
  }
  return opps;
}

/**
 * Funding Rate: diferencial entre exchanges para o mesmo perp
 * Long em funding negativo + Short em funding positivo
 */
async function detectFundingArb(symbol="BTCUSDT") {
  const rates = await Promise.allSettled([
    Bybit.getFundingRate(symbol).catch(()=>null),
    Binance.getFundingRate(symbol).catch(()=>null),
    OKX.getFundingRate("BTC-USDT-SWAP").catch(()=>null),
  ]);
  const [bybit, binance, okx] = rates.map(r=>r.value);
  const named = [
    { ex:"Bybit",   rate: bybit   },
    { ex:"Binance", rate: binance },
    { ex:"OKX",     rate: okx     },
  ].filter(x=>x.rate!==null&&x.rate!==undefined);

  const opps = [];
  for (let i=0;i<named.length;i++) {
    for (let j=0;j<named.length;j++) {
      if(i===j) continue;
      const diff = named[i].rate - named[j].rate;
      if(Math.abs(diff)*100 > 0.02) { // diferença > 0.02%
        opps.push({
          type:       "funding",
          symbol,
          longAt:     diff<0 ? named[i].ex : named[j].ex,
          shortAt:    diff<0 ? named[j].ex : named[i].ex,
          longRate:   (diff<0?named[i].rate:named[j].rate)*100,
          shortRate:  (diff<0?named[j].rate:named[i].rate)*100,
          diffPct:    (Math.abs(diff)*100).toFixed(4),
          annualized: (Math.abs(diff)*100*3*365).toFixed(2), // 3x/dia * 365
          ts: Date.now(),
        });
      }
    }
  }
  return opps;
}

/**
 * Spot-Futures Basis: diferencial entre spot e perp da mesma exchange
 */
async function detectSpotFutures(symbol="BTCUSDT") {
  try {
    const [spot, perp] = await Promise.all([
      Bybit.getTicker(symbol, "spot"),
      Bybit.getTicker(symbol, "linear"),
    ]);
    const basis    = (perp.last - spot.last) / spot.last * 100;
    const annualized = basis * 365 / 30; // assume 30 dias para contrato
    return {
      type:        "basis",
      exchange:    "Bybit",
      symbol,
      spotPrice:   spot.last,
      perpPrice:   perp.last,
      basis:       basis.toFixed(4),
      annualized:  annualized.toFixed(2),
      direction:   basis > 0 ? "Short Perp / Long Spot" : "Long Perp / Short Spot",
      profitable:  Math.abs(basis) > NET_FEE*100,
      ts: Date.now(),
    };
  } catch(e) { return null; }
}

// ── SCAN COMPLETO ─────────────────────────────────────────────────────

async function fullScan(onResult) {
  const startTime = Date.now();
  let total = 0, found = 0;

  // Cross-exchange — 10 pares em paralelo
  for (let i=0; i<WATCH_PAIRS.length; i+=5) {
    const batch = WATCH_PAIRS.slice(i,i+5);
    const results = await Promise.allSettled(batch.map(p=>detectCrossExchange(p)));
    results.forEach((r,idx) => {
      total++;
      if (r.value) { found++; onResult(r.value); }
    });
  }

  // Triangular
  const tris = await detectTriangular();
  tris.forEach(t=>{ found++; onResult(t); });

  // Funding
  const fundOpps = await Promise.allSettled(
    ["BTCUSDT","ETHUSDT","SOLUSDT"].map(s=>detectFundingArb(s))
  );
  fundOpps.forEach(r=>{
    if(r.value) r.value.forEach(o=>{ found++; onResult(o); });
  });

  // Basis
  const basisOpps = await Promise.allSettled(
    ["BTCUSDT","ETHUSDT"].map(s=>detectSpotFutures(s))
  );
  basisOpps.forEach(r=>{ if(r.value&&r.value.profitable){ found++; onResult(r.value); } });

  return { total, found, ms: Date.now()-startTime };
}

// ── QUICK SCAN — só cross-exchange, 5 pares top ────────────────────────
async function quickScan(onResult) {
  const TOP5 = ["BTCUSDT","ETHUSDT","SOLUSDT","BNBUSDT","XRPUSDT"];
  const results = await Promise.allSettled(TOP5.map(p=>detectCrossExchange(p)));
  results.forEach(r=>{ if(r.value) onResult(r.value); });
}

module.exports = { fullScan, quickScan, detectCrossExchange, detectTriangular, detectFundingArb, detectSpotFutures, WATCH_PAIRS, EXCHANGES };
