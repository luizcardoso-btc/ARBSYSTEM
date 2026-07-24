# ACS Arbitrage Platform

## Deploy no Railway

1. Crie um **novo projeto** no Railway
2. Conecte este repositório (pasta `arb-platform/`)
3. Defina a variável: `PORT=3001` (opcional, Railway define automaticamente)
4. Start command: `node server.js`

## Exchanges suportadas
- **Bybit** (spot + futuros)
- **Binance** (spot + futuros)
- **OKX** (spot + futuros)
- **Kraken** (spot)
- **Gate.io** (spot)

## Tipos de arbitragem detectados
| Tipo | Descrição |
|------|-----------|
| **Cross-Exchange** | Mesmo par, preços diferentes entre exchanges |
| **Triangular** | BTC→ETH→ALT→BTC dentro da mesma exchange |
| **Funding Rate** | Diferencial de taxa de funding (longo prazo) |
| **Spot-Futures** | Basis trade entre spot e perpétuo |

## API Routes
```
GET  /api/prices/:symbol    → preços de todas as exchanges
GET  /api/orderbook/:symbol → orderbook comparado
GET  /api/funding           → funding rates comparados
GET  /api/basis             → spot vs futures basis
GET  /api/opportunities     → oportunidades detectadas
POST /api/scan              → inicia scan manual
POST /api/auto              → ativa/desativa auto-scan
POST /api/keys              → salva chaves API (só memória)
POST /api/execute           → executa ordem de arbitragem
GET  /api/orders            → log de ordens
GET  /api/stats             → estatísticas gerais
```

## Configurar chaves API para execução
As chaves ficam **apenas na memória** — nunca em disco.
Configure via interface ou POST /api/keys:
```json
{ "exchange": "Bybit", "apiKey": "...", "apiSecret": "..." }
```

## Lucro mínimo configurado
- Mínimo: **0.15%** após taxas (2x taker fee de 0.1%)
- Configurável no `arb-engine.js` → `MIN_PROFIT_PCT`

## Auto-scan
O servidor inicia automaticamente um scan a cada **15 segundos** ao subir.
Configurável via `POST /api/auto` com `{ "enable": true, "interval": 10000 }`
