import { PrismaClient } from '@prisma/client';
import { marketData } from '../market/MarketData';
import { paperAdapter } from '../adapters/PaperAdapter';
import { liveAdapter } from '../adapters/LiveAdapter';
import { ContextoBot, TradingAdapter } from '../types';
import { riskManager } from './RiskManager';
import { registrarLog } from '../utils/logger';

const prisma = new PrismaClient();

export class ExecutorService {
  private getAdapter(bot: ContextoBot): TradingAdapter {
    return bot.modo === 'LIVE' ? liveAdapter : paperAdapter;
  }

  private mapConfigToContext(config: {
    id: string;
    nombre: string;
    modo: ContextoBot['modo'];
    estado: ContextoBot['estado'];
    capital_asignado: { toString(): string };
    max_posiciones: number;
    max_perdida_diaria_p: { toString(): string };
    circuit_breaker_pct: { toString(): string };
    comision_simulada_p: { toString(): string };
    timeframe: string;
    score_minimo: number;
    ultimo_heartbeat: Date | null;
    ultima_vela_evaluada: Date | null;
  }): ContextoBot {
    return {
      id: config.id,
      nombre: config.nombre,
      modo: config.modo,
      estado: config.estado,
      capitalAsignado: Number(config.capital_asignado),
      maxPosiciones: config.max_posiciones,
      maxPerdidaDiariaPct: Number(config.max_perdida_diaria_p),
      circuitBreakerPct: Number(config.circuit_breaker_pct),
      comisionSimuladaPct: Number(config.comision_simulada_p),
      timeframe: config.timeframe as ContextoBot['timeframe'],
      scoreMinimo: config.score_minimo,
      ultimoHeartbeat: config.ultimo_heartbeat,
      ultimaVelaEvaluada: config.ultima_vela_evaluada,
    };
  }

  private buildClientOrderId(botId: string, lado: 'BUY' | 'SELL', symbol: string): string {
    const cleanSymbol = symbol.replace(/[^a-zA-Z0-9]/g, '').slice(0, 12);
    const ts = Date.now().toString().slice(-10);
    return `b_${botId.slice(0, 4)}_${lado}_${cleanSymbol}_${ts}`.slice(0, 36);
  }

  /**
   * Protocolo Crash Recovery: se ejecuta obligatoriamente al arrancar el worker.
   */
  async reconciliarAlArrancar(botId: string): Promise<void> {
    const config = await prisma.botConfig.findUnique({ where: { id: botId } });
    if (!config) return;

    const bot = this.mapConfigToContext(config);
    const ahora = new Date();

    if (bot.ultimoHeartbeat) {
      const minutosApagado = Math.round((ahora.getTime() - bot.ultimoHeartbeat.getTime()) / 60000);
      if (minutosApagado > 5) {
        await registrarLog(
          bot.id,
          'RECOVERY',
          'INFO',
          `Bot "${bot.nombre}" estuvo apagado ~${minutosApagado} min. Reconciliando estado...`
        );
      }
    }

    // 1. Verificar órdenes que quedaron a medio camino ('ENVIANDO')
    const ordenesPendientes = await prisma.botOrden.findMany({
      where: { bot_id: bot.id, estado: 'ENVIANDO' },
    });

    const adapter = this.getAdapter(bot);
    for (const orden of ordenesPendientes) {
      const res = await adapter.verificarOrdenPorClientId(orden.client_order_id, orden.simbolo);
      if (!res || res.estado === 'ENVIANDO') {
        await prisma.botOrden.update({
          where: { id: orden.id },
          data: { estado: 'CANCELADA' },
        });
      }
    }

    // 2. Comprobar si hubo un desplome brusco en BTC mientras estaba apagado
    const cb = await riskManager.verificarCircuitBreakerBTC(bot);
    if (!cb.permitido && cb.activarCircuitBreaker) {
      await registrarLog(
        bot.id,
        'RECOVERY',
        'WARN',
        `${cb.motivo}. Activando CIRCUIT_BREAKER.`
      );
      await prisma.botConfig.update({
        where: { id: bot.id },
        data: { estado: 'CIRCUIT_BREAKER', ultimo_heartbeat: ahora },
      });
      return;
    }

    // 3. Actualizar heartbeat tras reconciliación exitosa
    await prisma.botConfig.update({
      where: { id: bot.id },
      data: { ultimo_heartbeat: ahora },
    });

    await registrarLog(bot.id, 'RECOVERY', 'SUCCESS', 'Reconciliación completada sin errores.');
  }

  /**
   * Ciclo principal del Executor:
   * 1) Actualiza heartbeat
   * 2) Vigila posiciones abiertas (Trailing Take Profit / Stop Loss / Piso de protección)
   * 3) Evalúa candidatas de bot_watchlist para abrir nuevas posiciones
   */
  /**
   * Reinicia el worker con el nuevo modo (TESTNET o LIVE)
   */
  async reiniciarWorker(botId: string, nuevoModo: 'TESTNET' | 'LIVE'): Promise<void> {
    const config = await prisma.botConfig.findUnique({ where: { id: botId } });
    if (!config) return;

    // 1. Reiniciar el stream de mercado
    marketData.reiniciarStream(nuevoModo);

    // 2. Reiniciar el exchange en modo LIVE
    liveAdapter.reiniciarExchange(nuevoModo);

    // 3. Actualizar el heartbeat para indicar reinicio
    await prisma.botConfig.update({
      where: { id: botId },
      data: { ultimo_heartbeat: new Date() },
    });

    await registrarLog(
      botId,
      'EXECUTOR',
      'INFO',
      `Worker reiniciado con modo ${nuevoModo}.`
    );
  }

  async ejecutarCiclo(botId: string): Promise<void> {
    const config = await prisma.botConfig.findUnique({ where: { id: botId } });
    if (!config) return;

    const bot = this.mapConfigToContext(config);
    const useTestnet = Boolean(config.binance_testnet);

    await prisma.botConfig.update({
      where: { id: bot.id },
      data: { ultimo_heartbeat: new Date() },
    });

    if (bot.estado !== 'ACTIVO') return;

    const takeProfitPct = Number(config.take_profit_pct ?? 5);
    const stopLossPct = Number(config.stop_loss_pct ?? -3);
    const pisoVentaPct = Number(config.piso_venta_pct ?? -15);
    const trailingRetrocesoPct = -2.0; // Vende si cae 2% desde el pico una vez superado el takeProfitPct

    const adapter = this.getAdapter(bot);
    const saldos = await adapter.obtenerTodosLosSaldos(bot.id);
    const posicionesAbiertas = saldos.filter(
      (s) => s.activo !== 'USDT' && s.disponible > 0
    );

    const candidatas = await prisma.botWatchlist.findMany({
      where: {
        estado: 'CANDIDATA',
        score: { gte: bot.scoreMinimo },
      },
      orderBy: [{ evaluado_en: 'desc' }, { score: 'desc' }],
      take: 10,
    });

    // Suscribir posiciones abiertas y candidatas al WebSocket stream antes de consultar precios
    marketData.suscribirPrecios(
      [
        ...posicionesAbiertas.map((p) => `${p.activo}USDT`),
        ...candidatas.map((c) => c.simbolo),
      ],
      useTestnet
    );

    // -------------------------------------------------------------
    // PASO A: Gestionar salidas de posiciones abiertas
    // -------------------------------------------------------------
    for (const pos of posicionesAbiertas) {
      const simbolo = `${pos.activo}USDT`;
      try {
        const precioActual = await marketData.obtenerPrecioActual(simbolo, { useTestnet });
        const maxPrevio = pos.maxPrecioAlcanzado ?? 0;
        const maxPrecio = Math.max(maxPrevio, precioActual);

        if (precioActual > maxPrevio) {
          await prisma.botPortafolioVirtual.upsert({
            where: { bot_id_activo: { bot_id: bot.id, activo: pos.activo } },
            create: {
              bot_id: bot.id,
              activo: pos.activo,
              saldo_disponible: pos.disponible,
              costo_promedio_entrada: pos.costoPromedioEntrada ?? precioActual,
              max_precio_alcanzado: precioActual,
            },
            update: { max_precio_alcanzado: precioActual },
          });
        }

        const precioEntrada = pos.costoPromedioEntrada ?? 0;
        const roiPct =
          precioEntrada > 0 ? ((precioActual - precioEntrada) / precioEntrada) * 100 : 0;
        const maxRoiPct =
          precioEntrada > 0 ? ((maxPrecio - precioEntrada) / precioEntrada) * 100 : 0;
        const retrocesoDesdeMaxPct =
          maxPrecio > 0 ? ((precioActual - maxPrecio) / maxPrecio) * 100 : 0;

        const caidaExtrema = precioEntrada > 0 && roiPct < pisoVentaPct;

        let debeVender = false;
        let motivoSalida = '';

        // 1. Trailing Take Profit: deja correr subidas fuertes y asegura ganancia al retroceder 2% desde el pico
        if (precioEntrada > 0 && maxRoiPct >= takeProfitPct && retrocesoDesdeMaxPct <= trailingRetrocesoPct) {
          debeVender = true;
          motivoSalida = `TRAILING TP: Máx +${maxRoiPct.toFixed(2)}%, venta en +${roiPct.toFixed(2)}% (retroceso ${retrocesoDesdeMaxPct.toFixed(2)}%)`;
        } else if (caidaExtrema) {
          await registrarLog(
            bot.id,
            'EXECUTOR',
            'WARN',
            `VENTA BLOQUEADA ${simbolo}: pérdida ${roiPct.toFixed(2)}% supera el piso de protección (${pisoVentaPct}%).`
          );
        } else if (precioEntrada > 0 && roiPct <= stopLossPct) {
          debeVender = true;
          motivoSalida = `STOP LOSS proporcional: ${roiPct.toFixed(2)}% <= ${stopLossPct}%`;
        } else {
          const salida = riskManager.evaluarSalidaPosicion({
            precioEntrada: precioEntrada > 0 ? precioEntrada : precioActual,
            precioActual,
            maxPrecioAlcanzado: maxPrecio,
          });
          if (salida.vender) {
            debeVender = true;
            motivoSalida = salida.motivo;
          }
        }

        if (debeVender) {
          const clientOrderId = this.buildClientOrderId(bot.id, 'SELL', pos.activo);
          const result = await adapter.ejecutarOrden({
            botId: bot.id,
            clientOrderId,
            simbolo,
            lado: 'SELL',
            cantidad: pos.disponible,
            precioReferencia: precioActual,
            motivoSenal: motivoSalida,
          });
          await registrarLog(
            bot.id,
            'EXECUTOR',
            result.ok ? 'SUCCESS' : 'ERROR',
            `VENTA ${simbolo}: ${result.ok ? motivoSalida : result.error}`
          );
        }
      } catch (err) {
        await registrarLog(
          bot.id,
          'EXECUTOR',
          'ERROR',
          `Error vigilando ${simbolo}: ${err instanceof Error ? err.message : 'Error desconocido'}`
        );
      }
    }

    // -------------------------------------------------------------
    // PASO B: Buscar nuevas entradas desde bot_watchlist (CANDIDATA)
    // -------------------------------------------------------------
    const riesgo = await riskManager.puedeAbrirPosicion(bot, posicionesAbiertas.length);
    if (!riesgo.permitido) {
      if (riesgo.activarCircuitBreaker) {
        await prisma.botConfig.update({
          where: { id: bot.id },
          data: { estado: 'CIRCUIT_BREAKER' },
        });
      }
      return;
    }

    const saldoUsdt = await adapter.obtenerSaldo(bot.id, 'USDT');
    const montoPorPosicion = bot.capitalAsignado / bot.maxPosiciones;
    const minimoSeguro = 6.5;

    if (saldoUsdt.disponible < Math.max(Math.min(montoPorPosicion, 10), minimoSeguro)) {
      await registrarLog(
        bot.id,
        'EXECUTOR',
        'WARN',
        `Saldo USDT insuficiente ($${saldoUsdt.disponible.toFixed(2)}) para abrir posición segura (mín. $${minimoSeguro.toFixed(2)}).`
      );
      return;
    }

    const activosAbiertos = new Set(posicionesAbiertas.map((p) => `${p.activo}USDT`));
    const mejor = candidatas.find((c) => !activosAbiertos.has(c.simbolo));
    if (!mejor) {
      await registrarLog(
        bot.id,
        'EXECUTOR',
        'INFO',
        `Sin candidatas >= ${bot.scoreMinimo} pts disponibles. Bot esperando oportunidad...`
      );
      return;
    }

    const precioActual = await marketData.obtenerPrecioActual(mejor.simbolo, { useTestnet });
    const montoInvertir = Math.min(Math.max(montoPorPosicion, minimoSeguro), saldoUsdt.disponible);
    const clientOrderId = this.buildClientOrderId(bot.id, 'BUY', mejor.simbolo);

    const compra = await adapter.ejecutarOrden({
      botId: bot.id,
      clientOrderId,
      simbolo: mejor.simbolo,
      lado: 'BUY',
      montoUsdt: montoInvertir,
      precioReferencia: precioActual,
      motivoSenal: `Score ${mejor.score}: ${mejor.motivo ?? 'Candidata Scanner'}`,
    });

    if (compra.ok) {
      await prisma.botWatchlist.update({
        where: { id: mejor.id },
        data: { estado: 'OPERADA' },
      });
      await registrarLog(
        bot.id,
        'EXECUTOR',
        'SUCCESS',
        `COMPRA ${mejor.simbolo} por $${montoInvertir.toFixed(2)} @ $${precioActual}`
      );
    } else {
      await registrarLog(
        bot.id,
        'EXECUTOR',
        'ERROR',
        `Error comprando ${mejor.simbolo}: ${compra.error}`
      );
    }
  }
}

export const executorService = new ExecutorService();