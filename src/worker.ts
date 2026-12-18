import 'dotenv/config';
import { PrismaClient } from '@prisma/client';
import { ENV } from './core/config/env';
import { scannerService } from './core/scanner/ScannerService';
import { executorService } from './core/executor/ExecutorService';
import { marketData } from './core/market/MarketData';

const prisma = new PrismaClient();

let escaneandoEnCurso = false;
let ejecutandoCicloEnCurso = false;
let apagandoWorker = false;
let ultimoReinicioProcesado: number | null = null;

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
  if (apagandoWorker) return;

  let intervalo = Math.max(5000, ENV.SCANNER_INTERVAL_MS);
  if (escaneandoEnCurso) {
    setTimeout(() => void loopScanner(), intervalo);
    return;
  }

  escaneandoEnCurso = true;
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
    escaneandoEnCurso = false;
    if (!apagandoWorker) {
      setTimeout(() => void loopScanner(), intervalo);
    }
  }
}

async function loopExecutor(botId: string) {
  if (apagandoWorker) return;

  let intervalo = Math.max(5000, ENV.WORKER_HEARTBEAT_MS);
  if (ejecutandoCicloEnCurso) {
    setTimeout(() => void loopExecutor(botId), intervalo);
    return;
  }

  ejecutandoCicloEnCurso = true;
  try {
    const cfg = await prisma.botConfig.findUnique({ where: { id: botId } });
    if (cfg?.worker_heartbeat_ms) {
      intervalo = Math.max(5000, cfg.worker_heartbeat_ms);
    }

    // Detecta solicitud de reinicio enviada desde el botón en la UI
    if (cfg?.reinicio_solicitado_en) {
      const tsReinicio = cfg.reinicio_solicitado_en.getTime();
      if (ultimoReinicioProcesado === null || tsReinicio > ultimoReinicioProcesado) {
        ultimoReinicioProcesado = tsReinicio;
        const nuevoModo = cfg.modo === 'LIVE' ? 'LIVE' : 'TESTNET';
        console.log(`[WORKER] Reinicio solicitado desde la UI (${nuevoModo})...`);
        await executorService.reiniciarWorker(botId, nuevoModo);
      }
    }

    await executorService.ejecutarCiclo(botId);
  } catch (err) {
    console.error('[EXECUTOR] Error en ciclo:', err);
  } finally {
    ejecutandoCicloEnCurso = false;
    if (!apagandoWorker) {
      setTimeout(() => void loopExecutor(botId), intervalo);
    }
  }
}

async function apagarLimpiamente(senal: string): Promise<void> {
  if (apagandoWorker) return;
  apagandoWorker = true;
  console.log(`\n[WORKER] Recibida señal ${senal}. Cerrando conexiones...`);
  try {
    marketData.cerrarStream();
    await prisma.$disconnect();
  } catch {
    // Ignorar errores al desconectar
  } finally {
    process.exit(0);
  }
}

process.on('SIGINT', () => void apagarLimpiamente('SIGINT'));
process.on('SIGTERM', () => void apagarLimpiamente('SIGTERM'));

async function iniciarWorker() {
  console.log('[WORKER] Iniciando Crypto Bot Worker 24/7...');
  const botId = await asegurarBotInicial();

  // Guardamos el último timestamp previo para no disparar un reinicio viejo al arrancar
  const cfgInicial = await prisma.botConfig.findUnique({ where: { id: botId } });
  ultimoReinicioProcesado = cfgInicial?.reinicio_solicitado_en
    ? cfgInicial.reinicio_solicitado_en.getTime()
    : null;

  // 1. Crash Recovery obligatorio
  await executorService.reconciliarAlArrancar(botId);

  // 2. Activar monitor en tiempo real (Event-Driven por WebSocket)
  executorService.iniciarMonitorTiempoReal(botId);

  // 3. Arrancar ambos bucles dinámicos leyendo intervalos de PostgreSQL
  void loopScanner();
  void loopExecutor(botId);
}

iniciarWorker().catch((err) => {
  console.error('[WORKER] Error fatal al iniciar:', err);
  process.exit(1);
});