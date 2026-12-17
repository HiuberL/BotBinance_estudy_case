import { Timeframe } from '../types';

function toNumber(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function toBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  return value.toLowerCase() === 'true';
}

export const ENV = {
  // Links de APIs de Mercado
  BINANCE_VISION_API_URL:
    process.env.BINANCE_VISION_API_URL || 'https://data-api.binance.vision',
  BINANCE_WS_URL:
    process.env.BINANCE_WS_URL || 'wss://data-stream.binance.vision/ws',
  COINGECKO_API_URL:
    process.env.COINGECKO_API_URL || 'https://api.coingecko.com/api/v3',
  MARKET_CAP_TTL_MS: toNumber(process.env.MARKET_CAP_TTL_MS, 10 * 60 * 1000),


  // Scanner (Proceso 1)
  SCANNER_INTERVAL_MS: toNumber(process.env.SCANNER_INTERVAL_MS, 15 * 60 * 1000),
  SCANNER_TIMEFRAME: (process.env.SCANNER_TIMEFRAME || '1h') as Timeframe,
  SCANNER_MIN_MARKET_CAP_USD: toNumber(process.env.SCANNER_MIN_MARKET_CAP_USD, 500_000_000),
  SCANNER_MIN_VOLUMEN_24H_USD: toNumber(process.env.SCANNER_MIN_VOLUMEN_24H_USD, 30_000_000),
  SCANNER_MAX_SPREAD_PCT: toNumber(process.env.SCANNER_MAX_SPREAD_PCT, 0.15),
  SCANNER_MAX_CAIDA_24H_PCT: toNumber(process.env.SCANNER_MAX_CAIDA_24H_PCT, -10),
  SCANNER_MIN_SCORE: toNumber(process.env.SCANNER_MIN_SCORE, 75),

  // Executor & Riesgo (Proceso 2)
  BOT_MODE: (process.env.BOT_MODE === 'LIVE' ? 'LIVE' : 'PAPER') as 'PAPER' | 'LIVE',
  PAPER_INITIAL_CAPITAL_USDT: toNumber(process.env.PAPER_INITIAL_CAPITAL_USDT, 500),
  PAPER_COMISION_PCT: toNumber(process.env.PAPER_COMISION_PCT, 0.1),
  RISK_MAX_PERDIDA_DIARIA_PCT: toNumber(process.env.RISK_MAX_PERDIDA_DIARIA_PCT, 3.0),
  RISK_CIRCUIT_BREAKER_BTC_PCT: toNumber(process.env.RISK_CIRCUIT_BREAKER_BTC_PCT, 5.0),
  WORKER_HEARTBEAT_MS: toNumber(process.env.WORKER_HEARTBEAT_MS, 60_000),

  // Exchange Real / Testnet (Etapa 6)
  BINANCE_TESTNET_ENABLED: toBoolean(process.env.BINANCE_TESTNET_ENABLED, true),
  BINANCE_TESTNET_API_URL:
    process.env.BINANCE_TESTNET_API_URL || 'https://testnet.binance.vision',
  BINANCE_LIVE_API_URL:
    process.env.BINANCE_LIVE_API_URL || 'https://api.binance.com',
  BINANCE_API_KEY_TESTNET: process.env.BINANCE_API_KEY_TESTNET || '',
  BINANCE_API_SECRET_TESTNET: process.env.BINANCE_API_SECRET_TESTNET || '',    
  BINANCE_API_KEY: process.env.BINANCE_API_KEY || '',
  BINANCE_API_SECRET: process.env.BINANCE_API_SECRET || '',
  BINANCE_TESTNET_WS_URL:
    process.env.BINANCE_TESTNET_WS_URL || 'wss://stream.testnet.binance.vision/ws',  
} as const;