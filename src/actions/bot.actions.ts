'use server';

import {
  PrismaClient,
  EstadoBot,
  ModoTrading,
  EntornoPortafolio,
  EstrategiaBot,
} from '@prisma/client';
import { revalidatePath, unstable_noStore as noStore } from 'next/cache';
import { ENV } from '@/core/config/env';
import { scannerService } from '@/core/scanner/ScannerService';
import { marketData } from '@/core/market/MarketData';
import {
  binanceOrderClient,
  type BinanceBalanceItem,
  type BinanceOrderResponse,
} from '@/core/adapters/BinanceOrderClient';

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

const prisma = globalForPrisma.prisma ?? new PrismaClient();

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
}

const cachePreciosDashboard = new Map<string, { precio: number; actualizadoEn: number }>();

let cacheDashboardData: { data: DashboardData; actualizadoEn: number } | null = null;
let promesaDashboardEnCurso: Promise<DashboardData> | null = null;

export interface DashboardData {
  bot: {
    id: string;
    nombre: string;
    modo: ModoTrading;
    entorno: EntornoPortafolio;
    estado: EstadoBot;
    estrategia: EstrategiaBot;
    capitalAsignado: number;
    maxPosiciones: number;
    scoreMinimo: number;
    takeProfitPct: number;
    stopLossPct: number;
    maxPerdidaDiariaPct: number;
    circuitBreakerPct: number;
    comisionSimuladaPct: number;
    timeframe: string;
    marketCapTtlMs: number;
    scannerIntervalMs: number;
    minMarketCapUsd: number;
    minVolumen24hUsd: number;
    maxSpreadPct: number;
    maxCaida24hPct: number;
    workerHeartbeatMs: number;
    binanceTestnet: boolean;
    pisoVentaPct: number;
    gridNiveles: number;
    gridRangoPct: number;
    dcaCaidaPct: number;
    dcaMaxOrdenes: number;
    ultimoHeartbeat: string | null;
  } | null;
  portafolio: {
    activo: string;
    saldoDisponible: number;
    costoPromedio: number;
    precioActual: number | null;
    valorActualUsd: number;
    pnlNoRealizado: number;
    pnlPorcentaje: number;
  }[];
  saldosBinance: BinanceBalanceItem[];
  totalSpotUsd: number;
  ordenesAbiertasBinance: BinanceOrderResponse[];
  historialOrdenesBinance: BinanceOrderResponse[];
  watchlist: {
    id: string;
    simbolo: string;
    precioActual: number;
    cambio24hPct: number | null;
    rsi14: number | null;
    rvol: number | null;
    spreadPct: number | null;
    score: number;
    estado: string;
    motivo: string | null;
    evaluadoEn: string;
  }[];
  ordenes: {
    id: string;
    simbolo: string;
    lado: 'BUY' | 'SELL';
    precioEjecucion: number;
    cantidad: number;
    totalUsdt: number;
    comisionUsdt: number;
    pnlRealizado: number | null;
    motivoSenal: string | null;
    creadoEn: string;
  }[];
  logs: {
    id: string;
    proceso: string;
    nivel: string;
    mensaje: string;
    creadoEn: string;
  }[];
}

function resolverEntornoPorModo(modo: ModoTrading): EntornoPortafolio {
  return modo === 'LIVE' ? 'MAINNET' : 'PAPER';
}

function resolverUsarTestnetPorModo(modo: ModoTrading): boolean {
  // PAPER usa Testnet; LIVE usa Mainnet (false)
  return modo === 'PAPER';
}

function invalidarCachesDashboard(): void {
  cacheDashboardData = null;
  promesaDashboardEnCurso = null;
  cachePreciosDashboard.clear();
  marketData.limpiarCaches();
}

function resolverBaseUrlPrecio(usarTestnet: boolean): string {
  if (usarTestnet) {
    return ENV.BINANCE_TESTNET_API_URL;
  }
  return ENV.BINANCE_VISION_API_URL || ENV.BINANCE_LIVE_API_URL;
}

async function obtenerPreciosVivosBinance(
  activos: string[],
  usarTestnet: boolean,
  ttlMs: number
): Promise<Map<string, number>> {
  const mapa = new Map<string, number>();
  if (activos.length === 0) return mapa;

  const baseUrl = resolverBaseUrlPrecio(usarTestnet).replace(/\/+$/, '');
  const ahora = Date.now();

  await Promise.all(
    activos.map(async (activo) => {
      const symBase = activo.toUpperCase();
      const cacheKey = `${usarTestnet ? 'TESTNET' : 'MAINNET'}:${symBase}`;
      const cached = cachePreciosDashboard.get(cacheKey);

      if (cached && ahora - cached.actualizadoEn <= ttlMs) {
        mapa.set(symBase, cached.precio);
        return;
      }

      try {
        const res = await fetch(`${baseUrl}/api/v3/ticker/price?symbol=${symBase}USDT`, {
          cache: 'no-store',
        });
        if (res.ok) {
          const data: { price?: string } = await res.json();
          if (data.price) {
            const precio = Number.parseFloat(data.price);
            if (Number.isFinite(precio)) {
              mapa.set(symBase, precio);
              cachePreciosDashboard.set(cacheKey, { precio, actualizadoEn: ahora });
            }
          }
        }
      } catch {
        if (cached) {
          mapa.set(symBase, cached.precio);
        }
      }
    })
  );

  return mapa;
}

async function construirEstadoDashboard(): Promise<DashboardData> {
  const bot = await prisma.botConfig.findFirst({
    orderBy: { creado_en: 'asc' },
  });

  if (!bot) {
    return {
      bot: null,
      portafolio: [],
      saldosBinance: [],
      totalSpotUsd: 0,
      ordenesAbiertasBinance: [],
      historialOrdenesBinance: [],
      watchlist: [],
      ordenes: [],
      logs: [],
    };
  }

  const entorno = resolverEntornoPorModo(bot.modo);
  const esLive = bot.modo === 'LIVE';
  const usarTestnet = resolverUsarTestnetPorModo(bot.modo);
  const ttlVelocidadMs = Math.max(5000, Number(bot.worker_heartbeat_ms));

  const [portafolio, watchlist, ordenes, logs] = await Promise.all([
    prisma.botPortafolioVirtual.findMany({
      where: { bot_id: bot.id, entorno },
      orderBy: { activo: 'asc' },
    }),
    prisma.botWatchlist.findMany({
      orderBy: [{ evaluado_en: 'desc' }, { score: 'desc' }],
      take: 25,
    }),
    prisma.botOrden.findMany({
      where: { bot_id: bot.id, modo: bot.modo },
      orderBy: { creado_en: 'desc' },
      take: 20,
    }),
    prisma.botLog.findMany({
      where: { bot_id: bot.id },
      orderBy: { creado_en: 'desc' },
      take: 40,
    }),
  ]);

  let saldosBinance: BinanceBalanceItem[] = [];
  let ordenesAbiertasBinance: BinanceOrderResponse[] = [];
  let historialOrdenesBinance: BinanceOrderResponse[] = [];

  if (esLive) {
    const simbolosSet = new Set<string>([
      ...ordenes.map((o) => o.simbolo.toUpperCase()),
      ...portafolio
        .filter((p) => p.activo !== 'USDT' && Number(p.saldo_disponible) > 0)
        .map((p) => `${p.activo.toUpperCase()}USDT`),
    ]);

    try {
      const [saldos, abiertas, historiales] = await Promise.all([
        binanceOrderClient.obtenerCuentaBinance(false),
        binanceOrderClient.obtenerOrdenesAbiertas(false),
        Promise.all(
          Array.from(simbolosSet).map((sym) =>
            binanceOrderClient.obtenerHistorialOrdenes(false, sym).catch(() => [])
          )
        ),
      ]);

      saldosBinance = saldos;
      ordenesAbiertasBinance = abiertas;
      historialOrdenesBinance = historiales
        .flat()
        .sort((a, b) => Number(b.orderId) - Number(a.orderId));
    } catch (err) {
      console.error('Error consultando Binance Mainnet en Dashboard:', err);
      saldosBinance = [];
      ordenesAbiertasBinance = [];
      historialOrdenesBinance = [];
    }
  }

  const monedasConSaldoSet = new Set<string>([
    ...portafolio
      .filter((p) => p.activo !== 'USDT' && Number(p.saldo_disponible) > 0)
      .map((p) => p.activo.toUpperCase()),
    ...saldosBinance
      .filter((b) => b.asset.toUpperCase() !== 'USDT' && b.total > 0)
      .map((b) => b.asset.toUpperCase()),
  ]);

  const preciosVivos = await obtenerPreciosVivosBinance(
    Array.from(monedasConSaldoSet),
    usarTestnet,
    ttlVelocidadMs
  );

  const totalSpotUsd = Number(
    saldosBinance
      .reduce((acc, b) => {
        const asset = b.asset.toUpperCase();
        if (asset === 'USDT') return acc + b.total;
        const precio = preciosVivos.get(asset) ?? 0;
        return acc + b.total * precio;
      }, 0)
      .toFixed(2)
  );

  return {
    bot: {
      id: bot.id,
      nombre: bot.nombre,
      modo: bot.modo,
      entorno,
      estado: bot.estado,
      estrategia: bot.estrategia,
      capitalAsignado: Number(bot.capital_asignado),
      maxPosiciones: bot.max_posiciones,
      scoreMinimo: bot.score_minimo,
      takeProfitPct: Number(bot.take_profit_pct ?? 5),
      stopLossPct: Number(bot.stop_loss_pct ?? -3),
      maxPerdidaDiariaPct: Number(bot.max_perdida_diaria_p),
      circuitBreakerPct: Number(bot.circuit_breaker_pct),
      comisionSimuladaPct: Number(bot.comision_simulada_p),
      timeframe: bot.timeframe,
      marketCapTtlMs: bot.market_cap_ttl_ms,
      scannerIntervalMs: bot.scanner_interval_ms,
      minMarketCapUsd: Number(bot.min_market_cap_usd),
      minVolumen24hUsd: Number(bot.min_volumen_24h_usd),
      maxSpreadPct: Number(bot.max_spread_pct),
      maxCaida24hPct: Number(bot.max_caida_24h_pct),
      workerHeartbeatMs: bot.worker_heartbeat_ms,
      binanceTestnet: usarTestnet,
      pisoVentaPct: Number(bot.piso_venta_pct ?? -15),
      gridNiveles: Number(bot.grid_niveles ?? 3),
      gridRangoPct: Number(bot.grid_rango_pct ?? 6),
      dcaCaidaPct: Number(bot.dca_caida_pct ?? -3),
      dcaMaxOrdenes: Number(bot.dca_max_ordenes ?? 2),
      ultimoHeartbeat: bot.ultimo_heartbeat ? bot.ultimo_heartbeat.toISOString() : null,
    },
    portafolio: portafolio.map((p) => {
      const qty = Number(p.saldo_disponible);
      const costo = Number(p.costo_promedio_entrada ?? 0);
      const precioActual = p.activo === 'USDT' ? 1 : (preciosVivos.get(p.activo.toUpperCase()) ?? null);
      const valorActualUsd = precioActual !== null ? qty * precioActual : qty * costo;
      const baseInvertida = qty * costo;
      const pnlNoRealizado = p.activo === 'USDT' ? 0 : valorActualUsd - baseInvertida;
      const pnlPorcentaje =
        p.activo !== 'USDT' && baseInvertida > 0
          ? Number(((pnlNoRealizado / baseInvertida) * 100).toFixed(2))
          : 0;

      return {
        activo: p.activo,
        saldoDisponible: qty,
        costoPromedio: costo,
        precioActual,
        valorActualUsd: Number(valorActualUsd.toFixed(2)),
        pnlNoRealizado: Number(pnlNoRealizado.toFixed(2)),
        pnlPorcentaje,
      };
    }),
    saldosBinance,
    totalSpotUsd,
    ordenesAbiertasBinance,
    historialOrdenesBinance,
    watchlist: watchlist.map((w) => ({
      id: w.id,
      simbolo: w.simbolo,
      precioActual: Number(w.precio_actual),
      cambio24hPct: w.cambio_24h_pct !== null ? Number(w.cambio_24h_pct) : null,
      rsi14: w.rsi_14 !== null ? Number(w.rsi_14) : null,
      rvol: w.rvol !== null ? Number(w.rvol) : null,
      spreadPct: w.spread_pct !== null ? Number(w.spread_pct) : null,
      score: w.score,
      estado: w.estado,
      motivo: w.motivo ?? null,
      evaluadoEn: w.evaluado_en.toISOString(),
    })),
    ordenes: ordenes.map((o) => ({
      id: o.id,
      simbolo: o.simbolo,
      lado: o.lado as 'BUY' | 'SELL',
      precioEjecucion: Number(o.precio_ejecucion),
      cantidad: Number(o.cantidad),
      totalUsdt: Number(o.total_usdt),
      comisionUsdt: Number(o.comision_usdt),
      pnlRealizado: o.pnl_realizado !== null ? Number(o.pnl_realizado) : null,
      motivoSenal: o.motivo_senal ?? null,
      creadoEn: o.creado_en.toISOString(),
    })),
    logs: logs.map((l) => ({
      id: l.id,
      proceso: l.proceso,
      nivel: l.nivel,
      mensaje: l.mensaje,
      creadoEn: l.creado_en.toISOString(),
    })),
  };
}

export async function obtenerEstadoDashboard(forzarFrescura = false): Promise<DashboardData> {
  noStore();

  const botCfg = await prisma.botConfig.findFirst({
    orderBy: { creado_en: 'asc' },
    select: { worker_heartbeat_ms: true },
  });
  const ttlDashboardMs = Math.max(5000, Number(botCfg?.worker_heartbeat_ms ?? 10_000));

  const ahora = Date.now();
  if (!forzarFrescura && cacheDashboardData && ahora - cacheDashboardData.actualizadoEn <= ttlDashboardMs) {
    return cacheDashboardData.data;
  }

  if (!forzarFrescura && promesaDashboardEnCurso) {
    return promesaDashboardEnCurso;
  }

  promesaDashboardEnCurso = construirEstadoDashboard()
    .then((resultado) => {
      cacheDashboardData = {
        data: resultado,
        actualizadoEn: Date.now(),
      };
      return resultado;
    })
    .finally(() => {
      promesaDashboardEnCurso = null;
    });

  return promesaDashboardEnCurso;
}

export async function cambiarEstadoBot(botId: string, nuevoEstado: EstadoBot) {
  await prisma.botConfig.update({
    where: { id: botId },
    data: { estado: nuevoEstado },
  });
  invalidarCachesDashboard();
  revalidatePath('/');
}

export async function configurarCapitalSimulado(
  botId: string,
  nuevoCapitalUsdt: number,
  reiniciarSimulacion: boolean
) {
  if (!Number.isFinite(nuevoCapitalUsdt) || nuevoCapitalUsdt <= 0) {
    throw new Error('El monto simulado debe ser mayor a 0.');
  }

  const entornoPaper = resolverEntornoPorModo('PAPER');

  await prisma.$transaction(async (tx) => {
    await tx.botConfig.update({
      where: { id: botId },
      data: {
        capital_asignado: nuevoCapitalUsdt,
        ...(reiniciarSimulacion ? { estado: 'PAUSADO' } : {}),
      },
    });

    if (reiniciarSimulacion) {
      await tx.botOrden.deleteMany({
        where: { bot_id: botId, modo: 'PAPER' },
      });
      await tx.botPortafolioVirtual.deleteMany({
        where: { bot_id: botId, entorno: entornoPaper, activo: { not: 'USDT' } },
      });
      await tx.botGridNivel.deleteMany({
        where: { bot_id: botId, entorno: entornoPaper },
      });
    }

    await tx.botPortafolioVirtual.upsert({
      where: { bot_id_activo_entorno: { bot_id: botId, activo: 'USDT', entorno: entornoPaper } },
      create: {
        bot_id: botId,
        activo: 'USDT',
        entorno: entornoPaper,
        saldo_disponible: nuevoCapitalUsdt,
      },
      update: {
        saldo_disponible: nuevoCapitalUsdt,
      },
    });
  });

  invalidarCachesDashboard();
  revalidatePath('/');
}

export async function actualizarConfigBot(
  botId: string,
  datos: {
    marketCapTtlMs: number;
    scannerIntervalMs: number;
    timeframe: string;
    minMarketCapUsd: number;
    minVolumen24hUsd: number;
    maxSpreadPct: number;
    maxCaida24hPct: number;
    scoreMinimo: number;
    takeProfitPct: number;
    stopLossPct: number;
    maxPosiciones: number;
    comisionSimuladaPct: number;
    maxPerdidaDiariaPct: number;
    circuitBreakerPct: number;
    workerHeartbeatMs: number;
    binanceTestnet: boolean;
    pisoVentaPct: number;
    estrategia: EstrategiaBot;
    gridNiveles: number;
    gridRangoPct: number;
    dcaCaidaPct: number;
    dcaMaxOrdenes: number;
  }
) {
  if (!Number.isFinite(datos.scoreMinimo) || datos.scoreMinimo < 1 || datos.scoreMinimo > 100) {
    throw new Error('El score mínimo debe estar entre 1 y 100.');
  }
  if (!Number.isFinite(datos.takeProfitPct) || datos.takeProfitPct <= 0) {
    throw new Error('El Take Profit (%) debe ser mayor a 0.');
  }
  if (!Number.isFinite(datos.stopLossPct) || datos.stopLossPct >= 0) {
    throw new Error('El Stop Loss (%) debe ser un valor negativo (ej. -3).');
  }
  if (!Number.isFinite(datos.pisoVentaPct) || datos.pisoVentaPct >= 0) {
    throw new Error('El piso de venta (%) debe ser un valor negativo (ej. -15).');
  }
  if (datos.scannerIntervalMs < 5000 || datos.workerHeartbeatMs < 5000) {
    throw new Error('Por seguridad (rate limit de Binance), los intervalos deben ser >= 5000 ms.');
  }
  if (!Number.isFinite(datos.gridNiveles) || datos.gridNiveles < 2 || datos.gridNiveles > 10) {
    throw new Error('Los niveles de Grid deben estar entre 2 y 10.');
  }
  if (!Number.isFinite(datos.gridRangoPct) || datos.gridRangoPct <= 0) {
    throw new Error('El rango de Grid (%) debe ser mayor a 0.');
  }
  if (!Number.isFinite(datos.dcaCaidaPct) || datos.dcaCaidaPct >= 0) {
    throw new Error('La caída para DCA (%) debe ser un valor negativo (ej. -3).');
  }
  if (!Number.isFinite(datos.dcaMaxOrdenes) || datos.dcaMaxOrdenes < 1 || datos.dcaMaxOrdenes > 5) {
    throw new Error('El máximo de recompras DCA debe estar entre 1 y 5.');
  }

  const actual = await prisma.botConfig.findUnique({
    where: { id: botId },
    select: { modo: true },
  });
  const modoActual = actual?.modo ?? 'PAPER';
  const testnetEfectivo = resolverUsarTestnetPorModo(modoActual);

  await prisma.botConfig.update({
    where: { id: botId },
    data: {
      market_cap_ttl_ms: datos.marketCapTtlMs,
      scanner_interval_ms: datos.scannerIntervalMs,
      timeframe: datos.timeframe,
      min_market_cap_usd: datos.minMarketCapUsd,
      min_volumen_24h_usd: datos.minVolumen24hUsd,
      max_spread_pct: datos.maxSpreadPct,
      max_caida_24h_pct: datos.maxCaida24hPct,
      score_minimo: datos.scoreMinimo,
      take_profit_pct: datos.takeProfitPct,
      stop_loss_pct: datos.stopLossPct,
      max_posiciones: datos.maxPosiciones,
      comision_simulada_p: datos.comisionSimuladaPct,
      max_perdida_diaria_p: datos.maxPerdidaDiariaPct,
      circuit_breaker_pct: datos.circuitBreakerPct,
      worker_heartbeat_ms: datos.workerHeartbeatMs,
      binance_testnet: testnetEfectivo,
      piso_venta_pct: datos.pisoVentaPct,
      estrategia: datos.estrategia,
      grid_niveles: datos.gridNiveles,
      grid_rango_pct: datos.gridRangoPct,
      dca_caida_pct: datos.dcaCaidaPct,
      dca_max_ordenes: datos.dcaMaxOrdenes,
    },
  });

  marketData.configurarVelocidadActualizacion({
    frescuraStreamMs: datos.workerHeartbeatMs,
    ttlCacheMs: datos.workerHeartbeatMs,
  });

  invalidarCachesDashboard();
  revalidatePath('/');
}

export async function forzarEscaneoManual() {
  await scannerService.ejecutarEscaneo();
  invalidarCachesDashboard();
  revalidatePath('/');
}

export async function reiniciarWorkerConNuevoModo(
  botId: string,
  nuevoModo: 'PAPER' | 'TESTNET' | 'LIVE'
) {
  const modoPrisma: ModoTrading = nuevoModo === 'LIVE' ? 'LIVE' : 'PAPER';

  await prisma.botConfig.update({
    where: { id: botId },
    data: {
      modo: modoPrisma,
      binance_testnet: modoPrisma === 'PAPER',
      reinicio_solicitado_en: new Date(),
    },
  });

  revalidatePath('/');
}

export async function solicitarReinicioWorker(botId: string) {
  await prisma.botConfig.update({
    where: { id: botId },
    data: {
      reinicio_solicitado_en: new Date(),
    },
  });

  revalidatePath('/');
}

export async function cambiarModoBot(botId: string, nuevoModo: ModoTrading) {
  await prisma.botConfig.update({
    where: { id: botId },
    data: {
      modo: nuevoModo,
      estado: 'PAUSADO',
    },
  });

  invalidarCachesDashboard();
  revalidatePath('/');
}