/**
 * server.js — ACS Arbitrage Platform
 * Express + WebSocket para broadcast em tempo real
 */
"use strict";

const express    = require("express");
const http       = require("http");
const path       = require("path");
const crypto     = require("crypto");
const { WebSocketServer } = require("ws");
const engine     = require("./arb-engine");
const { Bybit, Binance, OKX, Kraken, GateIO } = require("./exchanges");

const app    = express();
const server = http.createServer(app);
const wss    = new WebSocketServer({ server });
const PORT   = process.env.PORT || 3001;

app.use(express.json());
app.use(express.static(__dirname));

// ── ESTADO ────────────────────────────────────────────────────────────
const state = {
  opportunities: [],   // últimas oportunidades detectadas
  history:       [],   // histórico de opps
  stats: { scans:0, found:0, totalProfit:0, lastScan:null },
  scanning:      false,
  scanInterval:  null,
  apiKeys: {},         // chaves API por exchange (sem salvar em disco)
  orderLog: [],
};

// ── WEBSOCKET BROADCAST ────────────────────────────────────────────────
function broadcast(type, data) {
  const msg = JSON.stringify({ type, data, ts: Date.now() });
  wss.clients.forEach(client => {
    if (client.readyState === 1) client.send(msg);
  });
}

wss.on("connection", ws => {
  // Envia estado atual para novo cliente
  ws.send(JSON.stringify({ type:"init", data:{ opportunities:state.opportunities, stats:state.stats, history:state.history.slice(-50) }, ts:Date.now() }));
  ws.on("error", ()=>{});
});

// ── SCAN ENGINE ────────────────────────────────────────────────────────
async function runScan(mode="full") {
  if (state.scanning) return;
  state.scanning = true;
  broadcast("scan_start", { mode });

  const onOpp = (opp) => {
    opp.id = crypto.randomBytes(8).toString("hex");
    state.opportunities.unshift(opp);
    if (state.opportunities.length > 100) state.opportunities = state.opportunities.slice(0,100);
    state.history.unshift(opp);
    if (state.history.length > 500) state.history = state.history.slice(0,500);
    state.stats.found++;
    broadcast("opportunity", opp);
  };

  try {
    const res = mode==="quick"
      ? await engine.quickScan(onOpp)
      : await engine.fullScan(onOpp);
    state.stats.scans++;
    state.stats.lastScan = new Date().toISOString();
    broadcast("scan_done", { ...res, mode });
  } catch(e) {
    broadcast("scan_error", { message: e.message });
  } finally {
    state.scanning = false;
  }
}

// ── AUTO SCAN ─────────────────────────────────────────────────────────
function startAutoScan(intervalMs=15000) {
  stopAutoScan();
  runScan("quick"); // imediato
  state.scanInterval = setInterval(()=>runScan("quick"), intervalMs);
  broadcast("auto_start", { interval: intervalMs });
}

function stopAutoScan() {
  if (state.scanInterval) { clearInterval(state.scanInterval); state.scanInterval=null; }
  broadcast("auto_stop", {});
}

// ── ROTAS API ─────────────────────────────────────────────────────────

// Preços de todas as exchanges para um par
app.get("/api/prices/:symbol", async (req,res)=>{
  const { symbol } = req.params;
  const results = await Promise.allSettled([
    Bybit.getTicker(symbol,"spot"), Binance.getTicker(symbol),
    OKX.getTicker(symbol),          Kraken.getTicker(symbol),
    GateIO.getTicker(symbol),
  ]);
  const tickers = results.map(r=>r.value||r.reason?.message).filter(Boolean);
  res.json({ symbol, tickers, ts:Date.now() });
});

// Orderbook comparado
app.get("/api/orderbook/:symbol", async (req,res)=>{
  const { symbol } = req.params;
  const results = await Promise.allSettled([
    Bybit.getOrderbook(symbol,"spot"), Binance.getOrderbook(symbol),
    OKX.getOrderbook(symbol),          Kraken.getOrderbook(symbol),
    GateIO.getOrderbook(symbol),
  ]);
  const books = results.map(r=>r.value).filter(Boolean);
  res.json({ symbol, books, ts:Date.now() });
});

// Funding rates
app.get("/api/funding", async (req,res)=>{
  const symbols = (req.query.symbols||"BTCUSDT,ETHUSDT,SOLUSDT").split(",");
  const results = await Promise.allSettled(symbols.map(s=>engine.detectFundingArb(s)));
  res.json({ funding: results.flatMap(r=>r.value||[]), ts:Date.now() });
});

// Basis (spot vs perp)
app.get("/api/basis", async (req,res)=>{
  const symbols = ["BTCUSDT","ETHUSDT","SOLUSDT","BNBUSDT"];
  const results = await Promise.allSettled(symbols.map(s=>engine.detectSpotFutures(s)));
  res.json({ basis: results.map(r=>r.value).filter(Boolean), ts:Date.now() });
});

// Oportunidades atuais
app.get("/api/opportunities", (req,res)=>{
  const type   = req.query.type;
  const minPct = parseFloat(req.query.min||"0");
  let opps     = state.opportunities;
  if(type)   opps = opps.filter(o=>o.type===type);
  if(minPct) opps = opps.filter(o=>parseFloat(o.profitNet||o.diffPct||o.basis||0)>=minPct);
  res.json({ opportunities:opps, stats:state.stats, ts:Date.now() });
});

// Histórico
app.get("/api/history", (req,res)=>{
  res.json({ history: state.history.slice(0, parseInt(req.query.limit||100)), ts:Date.now() });
});

// Scan manual
app.post("/api/scan", (req,res)=>{
  const mode = req.body?.mode||"full";
  runScan(mode);
  res.json({ ok:true, mode, message:"Scan iniciado" });
});

// Auto scan
app.post("/api/auto", (req,res)=>{
  const { enable, interval=15000 } = req.body||{};
  if(enable) startAutoScan(interval); else stopAutoScan();
  res.json({ ok:true, auto: !!enable, interval });
});

// Salva chaves API (apenas na memória — nunca em disco)
app.post("/api/keys", (req,res)=>{
  const { exchange, apiKey, apiSecret } = req.body||{};
  if(!exchange||!apiKey||!apiSecret) return res.status(400).json({ error:"Campos obrigatórios: exchange, apiKey, apiSecret" });
  state.apiKeys[exchange] = { apiKey, apiSecret };
  res.json({ ok:true, exchange, message:"Chaves salvas na memória (não persistidas)" });
});

// Status das chaves
app.get("/api/keys", (req,res)=>{
  const configured = Object.keys(state.apiKeys);
  res.json({ configured, count:configured.length });
});

// Executa ordem de arbitragem
app.post("/api/execute", async (req,res)=>{
  const { oppId, buyExchange, sellExchange, symbol, qty } = req.body||{};
  if(!buyExchange||!sellExchange||!symbol||!qty)
    return res.status(400).json({ error:"Campos obrigatórios: buyExchange, sellExchange, symbol, qty" });

  const buyKeys  = state.apiKeys[buyExchange];
  const sellKeys = state.apiKeys[sellExchange];
  if(!buyKeys||!sellKeys)
    return res.status(400).json({ error:`Configure as chaves API para ${buyExchange} e ${sellExchange}` });

  const log = { id:crypto.randomBytes(8).toString("hex"), ts:new Date().toISOString(), oppId, buyExchange, sellExchange, symbol, qty, status:"executing" };
  state.orderLog.unshift(log);

  try {
    const exMap = { Bybit, Binance, OKX, Kraken, GateIO };
    const [buyResult, sellResult] = await Promise.all([
      exMap[buyExchange]?.placeOrder(symbol,"Buy",qty,null,buyKeys.apiKey,buyKeys.apiSecret),
      exMap[sellExchange]?.placeOrder(symbol,"Sell",qty,null,sellKeys.apiKey,sellKeys.apiSecret),
    ]);
    log.status  = "filled";
    log.buyResult  = buyResult;
    log.sellResult = sellResult;
    broadcast("order_filled", log);
    res.json({ ok:true, log });
  } catch(e) {
    log.status = "error";
    log.error  = e.message;
    broadcast("order_error", log);
    res.status(500).json({ error:e.message, log });
  }
});

// Log de ordens
app.get("/api/orders", (req,res)=>{
  res.json({ orders: state.orderLog.slice(0,100), ts:Date.now() });
});

// Stats
app.get("/api/stats", (req,res)=>{
  const profitOpps = state.history.filter(o=>parseFloat(o.profitNet||0)>0);
  const avgProfit  = profitOpps.length
    ? profitOpps.reduce((a,o)=>a+parseFloat(o.profitNet||0),0)/profitOpps.length
    : 0;
  res.json({
    ...state.stats,
    avgProfitPct:  avgProfit.toFixed(4),
    totalFound:    state.history.length,
    byType: {
      cross:      state.history.filter(o=>o.type==="cross").length,
      triangular: state.history.filter(o=>o.type==="triangular").length,
      funding:    state.history.filter(o=>o.type==="funding").length,
      basis:      state.history.filter(o=>o.type==="basis").length,
    },
    ts: Date.now()
  });
});

// Serve frontend
app.get("/", (req,res) => res.sendFile(path.join(__dirname,"index.html")));

// Health check
app.get("/health", (req,res) => res.json({ ok:true, uptime: Math.floor(process.uptime())+"s" }));

server.listen(PORT, ()=>{
  console.log(`✅ ACS Arbitrage Platform rodando na porta ${PORT}`);
  console.log(`   → http://localhost:${PORT}`);
  // Inicia scan automático a cada 15s
  setTimeout(()=>startAutoScan(15000), 2000);
});

module.exports = { app, server };
