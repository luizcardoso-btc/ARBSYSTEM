/**
 * exchanges.js — Conectores REST + WebSocket para cada exchange
 * Normaliza o formato de orderbook e ticker para comparação
 */
"use strict";

const https  = require("https");
const crypto = require("crypto");

// ── Helper: fetch HTTPS ────────────────────────────────────────────────
function httpsGet(url, headers={}) {
  return new Promise((resolve, reject) => {
    const opts = new URL(url);
    const req  = https.request({ hostname:opts.hostname, path:opts.pathname+opts.search, headers, method:"GET" }, res => {
      let d="";
      res.on("data", c => d+=c);
      res.on("end", () => { try{ resolve(JSON.parse(d)); } catch(e){ reject(e); } });
    });
    req.on("error", reject);
    req.setTimeout(5000, ()=>{ req.destroy(); reject(new Error("Timeout")); });
    req.end();
  });
}

function httpsPost(url, body={}, headers={}) {
  return new Promise((resolve, reject) => {
    const opts = new URL(url);
    const data = JSON.stringify(body);
    const req  = https.request({
      hostname: opts.hostname, path: opts.pathname+opts.search,
      method: "POST", headers: { "Content-Type":"application/json", "Content-Length":Buffer.byteLength(data), ...headers }
    }, res => {
      let d="";
      res.on("data", c => d+=c);
      res.on("end", () => { try{ resolve(JSON.parse(d)); } catch(e){ reject(e); } });
    });
    req.on("error", reject);
    req.setTimeout(8000, ()=>{ req.destroy(); reject(new Error("Timeout")); });
    req.write(data);
    req.end();
  });
}

// ── BYBIT ──────────────────────────────────────────────────────────────
const Bybit = {
  name:    "Bybit",
  color:   "#F7A600",
  baseURL: "https://api.bybit.com",
  wssURL:  "wss://stream.bybit.com/v5/public/spot",
  wssFURL: "wss://stream.bybit.com/v5/public/linear",

  async getTicker(symbol, category="spot") {
    const d = await httpsGet(`${this.baseURL}/v5/market/tickers?category=${category}&symbol=${symbol}`);
    const t = d?.result?.list?.[0];
    if (!t) throw new Error("Bybit: ticker não encontrado");
    return { exchange:"Bybit", symbol, bid:parseFloat(t.bid1Price), ask:parseFloat(t.ask1Price), last:parseFloat(t.lastPrice), vol24h:parseFloat(t.volume24h), ts:Date.now() };
  },

  async getOrderbook(symbol, category="spot", limit=5) {
    const d = await httpsGet(`${this.baseURL}/v5/market/orderbook?category=${category}&symbol=${symbol}&limit=${limit}`);
    const r = d?.result;
    if (!r) throw new Error("Bybit: orderbook não encontrado");
    return {
      exchange:"Bybit", symbol,
      bids: r.b.map(([p,q])=>({ price:parseFloat(p), qty:parseFloat(q) })),
      asks: r.a.map(([p,q])=>({ price:parseFloat(p), qty:parseFloat(q) })),
      ts: Date.now()
    };
  },

  async getFundingRate(symbol="BTCUSDT") {
    const d = await httpsGet(`${this.baseURL}/v5/market/funding/history?category=linear&symbol=${symbol}&limit=1`);
    const r = d?.result?.list?.[0];
    return r ? parseFloat(r.fundingRate) : null;
  },

  signRequest(params, apiKey, apiSecret) {
    const ts   = Date.now().toString();
    const recv = "5000";
    const body = ts + apiKey + recv + JSON.stringify(params);
    const sig  = crypto.createHmac("sha256", apiSecret).update(body).digest("hex");
    return { "X-BAPI-API-KEY":apiKey, "X-BAPI-TIMESTAMP":ts, "X-BAPI-RECV-WINDOW":recv, "X-BAPI-SIGN":sig };
  },

  async placeOrder(symbol, side, qty, price=null, apiKey, apiSecret, category="spot") {
    const params = { category, symbol, side, orderType: price?"Limit":"Market", qty:String(qty), ...(price?{price:String(price)}:{}) };
    const headers = this.signRequest(params, apiKey, apiSecret);
    return await httpsPost(`${this.baseURL}/v5/order/create`, params, headers);
  },
};

// ── BINANCE ────────────────────────────────────────────────────────────
const Binance = {
  name:    "Binance",
  color:   "#F3BA2F",
  baseURL: "https://api.binance.com",
  wssURL:  "wss://stream.binance.com:9443/ws",

  async getTicker(symbol) {
    const d = await httpsGet(`${this.baseURL}/api/v3/ticker/bookTicker?symbol=${symbol}`);
    const last = await httpsGet(`${this.baseURL}/api/v3/ticker/price?symbol=${symbol}`);
    if (!d.bidPrice) throw new Error("Binance: ticker não encontrado");
    return { exchange:"Binance", symbol, bid:parseFloat(d.bidPrice), ask:parseFloat(d.askPrice), last:parseFloat(last.price), ts:Date.now() };
  },

  async getOrderbook(symbol, limit=5) {
    const d = await httpsGet(`${this.baseURL}/api/v3/depth?symbol=${symbol}&limit=${limit}`);
    return {
      exchange:"Binance", symbol,
      bids: d.bids.map(([p,q])=>({ price:parseFloat(p), qty:parseFloat(q) })),
      asks: d.asks.map(([p,q])=>({ price:parseFloat(p), qty:parseFloat(q) })),
      ts: Date.now()
    };
  },

  async getFundingRate(symbol="BTCUSDT") {
    const d = await httpsGet(`https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${symbol}`);
    return d?.lastFundingRate ? parseFloat(d.lastFundingRate) : null;
  },

  sign(queryString, apiSecret) {
    return crypto.createHmac("sha256", apiSecret).update(queryString).digest("hex");
  },

  async placeOrder(symbol, side, qty, price=null, apiKey, apiSecret) {
    const ts   = Date.now();
    let params = `symbol=${symbol}&side=${side}&type=${price?"LIMIT":"MARKET"}&quantity=${qty}&timestamp=${ts}&recvWindow=5000`;
    if(price) params += `&price=${price}&timeInForce=GTC`;
    const sig = this.sign(params, apiSecret);
    const url = `${this.baseURL}/api/v3/order?${params}&signature=${sig}`;
    return await httpsPost(url, {}, { "X-MBX-APIKEY": apiKey });
  },
};

// ── OKX ───────────────────────────────────────────────────────────────
const OKX = {
  name:    "OKX",
  color:   "#1677FF",
  baseURL: "https://www.okx.com",

  normSymbol: s => s.replace("USDT","").replace("BTC","") === "" ? s : s.slice(0,-4)+"-USDT",

  async getTicker(symbol) {
    const instId = symbol.slice(0,-4)+"-USDT";
    const d = await httpsGet(`${this.baseURL}/api/v5/market/ticker?instId=${instId}`);
    const t = d?.data?.[0];
    if (!t) throw new Error("OKX: ticker não encontrado");
    return { exchange:"OKX", symbol, bid:parseFloat(t.bidPx), ask:parseFloat(t.askPx), last:parseFloat(t.last), vol24h:parseFloat(t.vol24h), ts:Date.now() };
  },

  async getOrderbook(symbol, limit=5) {
    const instId = symbol.slice(0,-4)+"-USDT";
    const d = await httpsGet(`${this.baseURL}/api/v5/market/books?instId=${instId}&sz=${limit}`);
    const b = d?.data?.[0];
    if (!b) throw new Error("OKX: orderbook não encontrado");
    return {
      exchange:"OKX", symbol,
      bids: b.bids.map(([p,q])=>({ price:parseFloat(p), qty:parseFloat(q) })),
      asks: b.asks.map(([p,q])=>({ price:parseFloat(p), qty:parseFloat(q) })),
      ts: Date.now()
    };
  },

  async getFundingRate(symbol="BTC-USDT-SWAP") {
    const d = await httpsGet(`${this.baseURL}/api/v5/public/funding-rate?instId=${symbol}`);
    return d?.data?.[0]?.fundingRate ? parseFloat(d.data[0].fundingRate) : null;
  },
};

// ── KRAKEN ────────────────────────────────────────────────────────────
const Kraken = {
  name:    "Kraken",
  color:   "#5741D9",
  baseURL: "https://api.kraken.com",

  krakenPair: s => {
    const map = { BTCUSDT:"XXBTZUSD", ETHUSDT:"XETHZUSD", SOLUSDT:"SOLUSD", BNBUSDT:"BNBUSD", XRPUSDT:"XXRPZUSD", LTCUSDT:"XLTCZUSD", ADAUSDT:"ADAUSD", DOGEUSDT:"XDGUSD" };
    return map[s] || s.replace("USDT","USD");
  },

  async getTicker(symbol) {
    const pair = this.krakenPair(symbol);
    const d    = await httpsGet(`${this.baseURL}/0/public/Ticker?pair=${pair}`);
    const t    = Object.values(d?.result||{})[0];
    if (!t) throw new Error("Kraken: ticker não encontrado");
    return { exchange:"Kraken", symbol, bid:parseFloat(t.b[0]), ask:parseFloat(t.a[0]), last:parseFloat(t.c[0]), ts:Date.now() };
  },

  async getOrderbook(symbol, limit=5) {
    const pair = this.krakenPair(symbol);
    const d    = await httpsGet(`${this.baseURL}/0/public/Depth?pair=${pair}&count=${limit}`);
    const b    = Object.values(d?.result||{})[0];
    if (!b) throw new Error("Kraken: orderbook não encontrado");
    return {
      exchange:"Kraken", symbol,
      bids: b.bids.slice(0,limit).map(([p,q])=>({ price:parseFloat(p), qty:parseFloat(q) })),
      asks: b.asks.slice(0,limit).map(([p,q])=>({ price:parseFloat(p), qty:parseFloat(q) })),
      ts: Date.now()
    };
  },
};

// ── GATE.IO ───────────────────────────────────────────────────────────
const GateIO = {
  name:    "Gate.io",
  color:   "#00B4AB",
  baseURL: "https://api.gateio.ws/api/v4",

  async getTicker(symbol) {
    const pair = symbol.slice(0,-4)+"_USDT";
    const d    = await httpsGet(`${this.baseURL}/spot/tickers?currency_pair=${pair}`);
    const t    = d?.[0];
    if (!t) throw new Error("Gate.io: ticker não encontrado");
    return { exchange:"Gate.io", symbol, bid:parseFloat(t.highest_bid), ask:parseFloat(t.lowest_ask), last:parseFloat(t.last), vol24h:parseFloat(t.base_volume), ts:Date.now() };
  },

  async getOrderbook(symbol, limit=5) {
    const pair = symbol.slice(0,-4)+"_USDT";
    const d    = await httpsGet(`${this.baseURL}/spot/order_book?currency_pair=${pair}&limit=${limit}`);
    return {
      exchange:"Gate.io", symbol,
      bids: (d?.bids||[]).map(([p,q])=>({ price:parseFloat(p), qty:parseFloat(q) })),
      asks: (d?.asks||[]).map(([p,q])=>({ price:parseFloat(p), qty:parseFloat(q) })),
      ts: Date.now()
    };
  },
};

module.exports = { Bybit, Binance, OKX, Kraken, GateIO, httpsGet };
