import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { ENV } from './core/config/env';
import { scannerService } from './core/scanner/ScannerService';
import { executorService } from './core/executor/ExecutorService';

const prisma = new PrismaClient();

async function asegurarBotInicial(): Promise<string> {
  const existente = await prisma.botConfig.findFirst({
    orderBy: { creado_en: 'asc' },
  });

  if (existente) return existente.id;

  const nuevo = await prisma.botConfig.create({
    data: {
      nombre: 'Bot Principal (Scanner + Executor)',
      modo: ENV.BOT_MODE,
      estado: 'PAUSADO',
      capital_asignado: ENV.PAPER_INITIAL_CAPITAL_USDT,
      max_posiciones: 3,
      max_perdida_diaria_p: ENV.RISK_MAX_PERDIDA_DIARIA_PCT,
      circuit_breaker_pct: ENV.RISK_CIRCUIT_BREAKER_BTC_PCT,
      comision_simulada_p: ENV.PAPER_COMISION_PCT,
      timeframe: ENV.SCANNER_TIMEFRAME,
      score_minimo: ENV.SCANNER_MIN_SCORE,
      market_cap_ttl_ms: 300000,
      scanner_interval_ms: Math.max(5000, ENV.SCANNER_INTERVAL_MS),
      min_market_cap_usd: ENV.SCANNER_MIN_MARKET_CAP_USD,
      min_volumen_24h_usd: ENV.SCANNER_MIN_VOLUMEN_24H_USD,
      max_spread_pct: ENV.SCANNER_MAX_SPREAD_PCT,
      max_caida_24h_pct: ENV.SCANNER_MAX_CAIDA_24H_PCT,
      worker_heartbeat_ms: Math.max(5000, ENV.WORKER_HEARTBEAT_MS),
      binance_testnet: ENV.BINANCE_TESTNET_ENABLED,
      ultimo_heartbeat: new Date(),
    },
  });

  await prisma.botPortafolioVirtual.create({
    data: {
      bot_id: nuevo.id,
      activo: 'USDT',
      saldo_disponible: ENV.PAPER_INITIAL_CAPITAL_USDT,
    },
  });

  console.log(
    `[WORKER] Bot inicial creado en modo ${nuevo.modo} con $${ENV.PAPER_INITIAL_CAPITAL_USDT} USDT virtuales.`
  );
  return nuevo.id;
}

async function loopScanner() {
  let intervalo = Math.max(5000, ENV.SCANNER_INTERVAL_MS);
  try {
    const cfg = await prisma.botConfig.findFirst({ orderBy: { creado_en: 'asc' } });
    if (cfg?.scanner_interval_ms) {
      intervalo = Math.max(5000, cfg.scanner_interval_ms);
    }
    console.log(`[SCANNER] Escaneando mercado (${new Date().toLocaleTimeString()})...`);
    await scannerService.ejecutarEscaneo();
  } catch (err) {
    console.error('[SCANNER] Error en ciclo:', err);
  } finally {
    setTimeout(() => void loopScanner(), intervalo);
  }
}

async function loopExecutor(botId: string) {
  let intervalo = Math.max(5000, ENV.WORKER_HEARTBEAT_MS);
  try {
    const cfg = await prisma.botConfig.findUnique({ where: { id: botId } });
    if (cfg?.worker_heartbeat_ms) {
      intervalo = Math.max(5000, cfg.worker_heartbeat_ms);
    }
    await executorService.ejecutarCiclo(botId);
  } catch (err) {
    console.error('[EXECUTOR] Error en ciclo:', err);
  } finally {
    setTimeout(() => void loopExecutor(botId), intervalo);
  }
}

async function iniciarWorker() {
  console.log('[WORKER] Iniciando Crypto Bot Worker 24/7...');
  const botId = await asegurarBotInicial();

  // 1. Crash Recovery obligatorio
  await executorService.reconciliarAlArrancar(botId);

  // 2. Arrancar ambos bucles dinámicos leyendo intervalos de PostgreSQL
  void loopScanner();
  void loopExecutor(botId);
}

iniciarWorker().catch((err) => {
  console.error('[WORKER] Error fatal al iniciar:', err);
  process.exit(1);
});