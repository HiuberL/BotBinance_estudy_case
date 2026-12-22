import { PrismaClient } from '@prisma/client';
import { marketData } from '../market/MarketData';
import { sentimentService } from '../market/SentimentService';
import { geminiCoinAdvisor } from '../ai/GeminiCoinAdvisor';
import { paperAdapter } from '../adapters/PaperAdapter';
import { liveAdapter } from '../adapters/LiveAdapter';
import { ContextoBot, SaldoActivo, TradingAdapter } from '../types';
import { riskManager } from './RiskManager';
import { gridStrategy } from './GridStrategy';
import { registrarLog } from '../utils/logger';
import { strategyRouter } from './StrategyRouter';
import { trendPredictor } from './TrendPredictor';

const prisma = new PrismaClient();

const ACTIVOS_EXCLUIDOS = new Set([
  'USDT',
  'USDC',
  'FDUSD',
  'TUSD',
  'USDP',
  'DAI',
  'TRY',
  'EUR',
]);

const VALOR_MINIMO_POSICION_USD = 5;

export class ExecutorService {
  private enProcesoVenta = new Set<string>();
  private esperandoPullbackDesde = new Map<string, number>();
  private unsubscribePrecio: (() => void) | null = null;

  private getAdapter(bot: ContextoBot): TradingAdapter {
    return bot.modo === 'LIVE' ? liveAdapter : paperAdapter;
  }

  private resolverUseTestnetPorModo(_modo: ContextoBot['modo']): boolean {
    return false;
  }

  private resolverEntornoPorModo(modo: ContextoBot['modo']): 'PAPER' | 'MAINNET' {
    return modo === 'PAPER' ? 'PAPER' : 'MAINNET';
  }

  private mapConfigToContext(config: {
    id: string;
    nombre: string;
    modo: ContextoBot['modo'];
    estado: ContextoBot['estado'];
    estrategia: ContextoBot['estrategia'];
    capital_asignado: { toString(): string };
    max_posiciones: number;
    max_perdida_diaria_p: { toString(): string };
    circuit_breaker_pct: { toString(): string };
    comision_simulada_p: { toString(): string };
    timeframe: string;
    score_minimo: number;
    grid_niveles: number;
    grid_rango_pct: { toString(): string };
    dca_caida_pct: { toString(): string };
    dca_max_ordenes: number;
    ultimo_heartbeat: Date | null;
    ultima_vela_evaluada: Date | null;
  }): ContextoBot {
    return {
      id: config.id,
      nombre: config.nombre,
      modo: config.modo,
      estado: config.estado,
      estrategia: config.estrategia,
      capitalAsignado: Number(config.capital_asignado),
      maxPosiciones: config.max_posiciones,
      maxPerdidaDiariaPct: Number(config.max_perdida_diaria_p),
      circuitBreakerPct: Number(config.circuit_breaker_pct),
      comisionSimuladaPct: Number(config.comision_simulada_p),
      timeframe: config.timeframe as ContextoBot['timeframe'],
      scoreMinimo: config.score_minimo,
      gridNiveles: config.grid_niveles ?? 3,
      gridRangoPct: Number(config.grid_rango_pct ?? 6),
      dcaCaidaPct: Number(config.dca_caida_pct ?? -3),
      dcaMaxOrdenes: config.dca_max_ordenes ?? 2,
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
   * Calcula el monto máximo enviable en una compra USDT dejando margen
   * para la comisión de Binance/simulada (y truncando hacia abajo a 2 decimales).
   */
  private calcularMaxInvertibleConComision(saldoDisponible: number, comisionPct: number): number {
    const factorComision = 1 + (comisionPct / 100) * 1.5;
    return Math.floor((saldoDisponible / factorComision) * 100) / 100;
  }

  /**
   * Obtiene el último motivo registrado en BD que disparó el CIRCUIT_BREAKER.
   */
  private async obtenerUltimoMotivoCircuitBreaker(botId: string): Promise<string> {
    try {
      const log = await prisma.botLog.findFirst({
        where: {
          bot_id: botId,
          nivel: 'WARN',
          NOT: {
            mensaje: { startsWith: 'Ciclo omitido:' },
          },
          OR: [
            { mensaje: { contains: 'CIRCUIT_BREAKER activado' } },
            { mensaje: { contains: 'Compra no permitida' } },
            { mensaje: { contains: 'pérdida diaria' } },
            { mensaje: { contains: 'Circuit Breaker:' } },
          ],
        },
        orderBy: { creado_en: 'desc' },
      });

      return log?.mensaje ?? 'Sin detalle previo registrado en logs.';
    } catch {
      return 'No se pudo consultar el motivo previo en botLog.';
    }
  }

  /**
   * Monitor en tiempo real (Event-Driven): reacciona al instante a cada tick del WebSocket
   * y valida el precio real antes de disparar Take Profit o Stop Loss.
   */
  iniciarMonitorTiempoReal(botId: string): void {
    if (this.unsubscribePrecio) {
      this.unsubscribePrecio();
      this.unsubscribePrecio = null;
    }

    this.unsubscribePrecio = marketData.onPrecio(async (simbolo, precioWs) => {
      if (this.enProcesoVenta.has(simbolo)) return;

      try {
        const config = await prisma.botConfig.findUnique({ where: { id: botId } });
        if (!config || config.estado !== 'ACTIVO') return;

        const activo = simbolo.replace(/USDT$/, '').toUpperCase();
        const entorno = this.resolverEntornoPorModo(config.modo);
        const useTestnet = this.resolverUseTestnetPorModo(config.modo);

        const pos = await prisma.botPortafolioVirtual.findFirst({
          where: { bot_id: botId, activo, entorno, saldo_disponible: { gt: 0 } },
        });
        if (!pos) return;

        const precioEntrada = Number(pos.costo_promedio_entrada ?? 0);
        if (precioEntrada <= 0) return;

        const cantidad = Number(pos.saldo_disponible);
        if (cantidad * precioWs < VALOR_MINIMO_POSICION_USD) return;

        const cambioWsPct = ((precioWs - precioEntrada) / precioEntrada) * 100;
        const takeProfitPct = Number(config.take_profit_pct ?? 5);
        const stopLossPct = Number(config.stop_loss_pct ?? -3);
        const pisoVentaPct = Number(config.piso_venta_pct ?? -15);
        const comisionIdaVueltaPct = Number(config.comision_simulada_p ?? 0.1) * 2;

        // Exige que la subida cubra también las comisiones de compra + venta
        const tpEfectivoPct = takeProfitPct + comisionIdaVueltaPct;

        const esTP = cambioWsPct >= tpEfectivoPct;
        const esSL = cambioWsPct <= stopLossPct && cambioWsPct >= pisoVentaPct;

        if (!esTP && !esSL) return;

        this.enProcesoVenta.add(simbolo);
        try {
          // Doble confirmación: evita vender por un mechazo/tick aislado del WebSocket
          const precioConfirmado = await marketData.obtenerPrecioActual(simbolo, {
            useTestnet,
            ttlMs: 0,
            maxEdadStreamMs: 0,
          });

          const cambioConfirmadoPct =
            ((precioConfirmado - precioEntrada) / precioEntrada) * 100;

          if (esTP && cambioConfirmadoPct < tpEfectivoPct) {
            await registrarLog(
              botId,
              'EXECUTOR',
              'INFO',
              `[${simbolo}] TP WS descartado (spike): WS +${cambioWsPct.toFixed(2)}% vs real +${cambioConfirmadoPct.toFixed(2)}% (meta +${tpEfectivoPct.toFixed(2)}%).`
            );
            return;
          }

          if (esSL && (cambioConfirmadoPct > stopLossPct || cambioConfirmadoPct < pisoVentaPct)) {
            return;
          }

          const bot = this.mapConfigToContext(config);
          const adapter = this.getAdapter(bot);
          const motivo = esTP
            ? `TAKE PROFIT WS (subida): +${cambioConfirmadoPct.toFixed(2)}% >= +${tpEfectivoPct.toFixed(2)}%`
            : `STOP LOSS WS (caída): ${cambioConfirmadoPct.toFixed(2)}% <= ${stopLossPct}%`;

          await registrarLog(
            botId,
            'EXECUTOR',
            esTP ? 'INFO' : 'WARN',
            `[${simbolo}] ${motivo}. Vendiendo @ ref $${precioConfirmado.toFixed(4)}...`
          );

          const res = await adapter.ejecutarOrden({
            botId,
            clientOrderId: this.buildClientOrderId(botId, 'SELL', activo),
            simbolo,
            lado: 'SELL',
            cantidad,
            precioReferencia: precioConfirmado,
            motivoSenal: motivo,
          });

          await registrarLog(
            botId,
            'EXECUTOR',
            res.ok ? 'SUCCESS' : 'ERROR',
            `VENTA ${simbolo}: ${res.ok ? motivo : res.error}`
          );
        } finally {
          this.enProcesoVenta.delete(simbolo);
        }
      } catch (err) {
        await registrarLog(
          botId,
          'EXECUTOR',
          'ERROR',
          `Error en monitor WS para ${simbolo}: ${err instanceof Error ? err.message : 'Error desconocido'}`
        );
      }
    });
  }

  /**
   * Intenta reactivar el bot automáticamente si ya pasó el cooldown
   * y el mercado (BTC) ya no está en condición de CIRCUIT_BREAKER.
   */
  private async intentarAutoRecuperarCircuitBreaker(bot: ContextoBot): Promise<boolean> {
    const COOLDOWN_MS = 30 * 60 * 1000; // 30 minutos de espera mínima

    const ultimoEvento = await prisma.botLog.findFirst({
      where: {
        bot_id: bot.id,
        nivel: 'WARN',
        NOT: {
          mensaje: { startsWith: 'Ciclo omitido:' },
        },
        OR: [
          { mensaje: { contains: 'CIRCUIT_BREAKER activado' } },
          { mensaje: { contains: 'Circuit Breaker:' } },
        ],
      },
      orderBy: { creado_en: 'desc' },
    });

    if (ultimoEvento) {
      const tiempoTranscurridoMs = Date.now() - ultimoEvento.creado_en.getTime();
      if (tiempoTranscurridoMs < COOLDOWN_MS) {
        return false; // Aún no cumple el cooldown
      }
    }

    const cb = await riskManager.verificarCircuitBreakerBTC(bot);
    if (!cb.permitido) {
      return false; // BTC sigue en condición de riesgo
    }

    await prisma.botConfig.update({
      where: { id: bot.id },
      data: { estado: 'ACTIVO' },
    });

    await registrarLog(
      bot.id,
      'RECOVERY',
      'SUCCESS',
      `CIRCUIT_BREAKER recuperado automáticamente: condiciones de BTC normalizadas.`
    );

    return true;
  }

  async reconciliarAlArrancar(botId: string): Promise<void> {
    const config = await prisma.botConfig.findUnique({ where: { id: botId } });
    if (!config) return;

    const bot = this.mapConfigToContext(config);
    const useTestnet = this.resolverUseTestnetPorModo(bot.modo);
    const ahora = new Date();

    marketData.reiniciarStream(useTestnet ? 'TESTNET' : 'LIVE');
    if (bot.modo === 'LIVE') {
      liveAdapter.reiniciarExchange('LIVE');
    }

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

    const cb = await riskManager.verificarCircuitBreakerBTC(bot);
    if (!cb.permitido && cb.activarCircuitBreaker) {
      await registrarLog(
        bot.id,
        'RECOVERY',
        'WARN',
        `CIRCUIT_BREAKER activado al arrancar: ${cb.motivo}`
      );
      await prisma.botConfig.update({
        where: { id: bot.id },
        data: { estado: 'CIRCUIT_BREAKER', ultimo_heartbeat: ahora },
      });
      return;
    }

    await prisma.botConfig.update({
      where: { id: bot.id },
      data: { ultimo_heartbeat: ahora },
    });

    await registrarLog(bot.id, 'RECOVERY', 'SUCCESS', 'Reconciliación completada sin errores.');
  }

  async reiniciarWorker(botId: string, nuevoModo: 'TESTNET' | 'LIVE'): Promise<void> {
    const config = await prisma.botConfig.findUnique({ where: { id: botId } });
    if (!config) return;

    const modoEfectivo = nuevoModo === 'LIVE' ? 'LIVE' : 'TESTNET';
    marketData.reiniciarStream('LIVE');
    if (modoEfectivo === 'LIVE') {
      liveAdapter.reiniciarExchange('LIVE');
    }

    await prisma.botConfig.update({
      where: { id: botId },
      data: { ultimo_heartbeat: new Date() },
    });

    await registrarLog(botId, 'EXECUTOR', 'INFO', `Worker reiniciado con modo ${modoEfectivo}.`);
  }

  async ejecutarCiclo(botId: string): Promise<void> {
    const config = await prisma.botConfig.findUnique({ where: { id: botId } });
    if (!config) return;

    const bot = this.mapConfigToContext(config);
    const useTestnet = this.resolverUseTestnetPorModo(bot.modo);
    const entorno = this.resolverEntornoPorModo(bot.modo);
    const velocidadMs = Math.max(5000, Number(config.worker_heartbeat_ms));

    marketData.configurarVelocidadActualizacion({
      frescuraStreamMs: velocidadMs,
      ttlCacheMs: velocidadMs,
    });

    await prisma.botConfig.update({
      where: { id: bot.id },
      data: { ultimo_heartbeat: new Date() },
    });

    if (bot.estado !== 'ACTIVO') {
      if (bot.estado === 'CIRCUIT_BREAKER') {
        const recuperado = await this.intentarAutoRecuperarCircuitBreaker(bot);
        if (recuperado) {
          bot.estado = 'ACTIVO'; // Continúa el ciclo normal inmediatamente
        } else {
          const motivoCB = await this.obtenerUltimoMotivoCircuitBreaker(bot.id);
          await registrarLog(
            bot.id,
            'EXECUTOR',
            'WARN',
            `Ciclo omitido: bot en estado CIRCUIT_BREAKER (modo ${bot.modo}, entorno ${entorno}). Motivo: ${motivoCB}`
          );
          return;
        }
      } else {
        await registrarLog(
          bot.id,
          'EXECUTOR',
          'INFO',
          `Ciclo omitido: bot en estado ${bot.estado} (modo ${bot.modo}, entorno ${entorno}).`
        );
        return;
      }
    }

    const takeProfitPct = Number(config.take_profit_pct ?? 5);
    const stopLossPct = Number(config.stop_loss_pct ?? -3);
    const pisoVentaPct = Number(config.piso_venta_pct ?? -15);
    const trailingRetrocesoPct = -1.0;

    const adapter = this.getAdapter(bot);
    const saldos = await adapter.obtenerTodosLosSaldos(bot.id);
    const posicionesCandidatas = saldos.filter(
      (s) => !ACTIVOS_EXCLUIDOS.has(s.activo.toUpperCase()) && s.disponible > 0
    );

    const candidatas = await prisma.botWatchlist.findMany({
      where: {
        estado: 'CANDIDATA',
        score: { gte: bot.scoreMinimo },
      },
      orderBy: [{ evaluado_en: 'desc' }, { score: 'desc' }],
      take: 10,
    });

    marketData.suscribirPrecios(
      [
        ...posicionesCandidatas.map((p) => `${p.activo.toUpperCase()}USDT`),
        ...candidatas.map((c) => c.simbolo),
      ],
      useTestnet
    );

    const preciosActuales = new Map<string, number>();
    const posicionesAbiertas: SaldoActivo[] = [];

    for (const pos of posicionesCandidatas) {
      const simbolo = `${pos.activo.toUpperCase()}USDT`;
      let precioRef = pos.costoPromedioEntrada ?? 0;

      try {
        const precioMercado = await marketData.obtenerPrecioActual(simbolo, {
          useTestnet,
          ttlMs: 2000,
          maxEdadStreamMs: 2000,
        });
        if (Number.isFinite(precioMercado) && precioMercado > 0) {
          preciosActuales.set(simbolo, precioMercado);
          precioRef = precioMercado;
        }
      } catch {
        // Mantiene costoPromedioEntrada si no hay precio disponible
      }

      const valorEstimadoUsd = pos.disponible * precioRef;
      if (valorEstimadoUsd >= VALOR_MINIMO_POSICION_USD) {
        posicionesAbiertas.push(pos);
      }
    }

    // PASO A: Gestionar posiciones abiertas (Salidas por % de subida/caída del precio / DCA)
    for (const pos of posicionesAbiertas) {
      const activo = pos.activo.toUpperCase();
      const simbolo = `${activo}USDT`;
      if (this.enProcesoVenta.has(simbolo)) continue;

      try {
        const precioActual =
          preciosActuales.get(simbolo) ??
          (await marketData.obtenerPrecioActual(simbolo, {
            useTestnet,
            ttlMs: 2000,
            maxEdadStreamMs: 2000,
          }));
        const maxPrevio = pos.maxPrecioAlcanzado ?? 0;
        const maxPrecio = Math.max(maxPrevio, precioActual);

        if (precioActual > maxPrevio) {
          await prisma.botPortafolioVirtual.updateMany({
            where: { bot_id: bot.id, activo, entorno },
            data: { max_precio_alcanzado: precioActual },
          });
        }

        const precioEntrada = pos.costoPromedioEntrada ?? 0;
        const cambioPrecioPct =
          precioEntrada > 0 ? ((precioActual - precioEntrada) / precioEntrada) * 100 : 0;

        // Log de proximidad a Take Profit / Stop Loss para diagnóstico en tiempo real
        if (precioEntrada > 0) {
          const cercaTP = cambioPrecioPct >= takeProfitPct * 0.7 && cambioPrecioPct < takeProfitPct;
          const cercaSL = cambioPrecioPct <= stopLossPct * 0.7 && cambioPrecioPct > stopLossPct;

          if (cercaTP) {
            await registrarLog(
              bot.id,
              'EXECUTOR',
              'INFO',
              `[${simbolo}] ACERCÁNDOSE A TAKE PROFIT: subida ${cambioPrecioPct.toFixed(2)}% (meta +${takeProfitPct}%). Entrada $${precioEntrada.toFixed(4)} → Actual $${precioActual.toFixed(4)}`
            );
          } else if (cercaSL) {
            await registrarLog(
              bot.id,
              'EXECUTOR',
              'WARN',
              `[${simbolo}] ACERCÁNDOSE A STOP LOSS: caída ${cambioPrecioPct.toFixed(2)}% (límite ${stopLossPct}%). Entrada $${precioEntrada.toFixed(4)} → Actual $${precioActual.toFixed(4)}`
            );
          }
        }

        // Recompra DCA automática si la estrategia es DCA o AUTO y cae lo suficiente
        if (
          (bot.estrategia === 'DCA' || bot.estrategia === 'AUTO') &&
          precioEntrada > 0 &&
          cambioPrecioPct <= bot.dcaCaidaPct &&
          cambioPrecioPct > pisoVentaPct
        ) {
          const ordenesDcaHoy = await prisma.botOrden.count({
            where: {
              bot_id: bot.id,
              simbolo,
              lado: 'BUY',
              estado: 'EJECUTADA',
              motivo_senal: { contains: 'DCA' },
            },
          });

          if (ordenesDcaHoy < bot.dcaMaxOrdenes) {
            const saldoUsdtDca = await adapter.obtenerSaldo(bot.id, 'USDT');
            const maxDcaConComision = this.calcularMaxInvertibleConComision(
              saldoUsdtDca.disponible,
              bot.comisionSimuladaPct
            );
            const montoDca = Math.min(6.5, maxDcaConComision);
            if (montoDca >= 5.5) {
              const clientOrderId = this.buildClientOrderId(bot.id, 'BUY', activo);
              const compraDca = await adapter.ejecutarOrden({
                botId: bot.id,
                clientOrderId,
                simbolo,
                lado: 'BUY',
                montoUsdt: montoDca,
                precioReferencia: precioActual,
                motivoSenal: `DCA Escalonado #${ordenesDcaHoy + 1}: caída ${cambioPrecioPct.toFixed(2)}% <= ${bot.dcaCaidaPct}%`,
              });

              // Reiniciar max_precio_alcanzado tras un DCA para evitar que el Trailing Stop use un pico viejo
              if (compraDca.ok) {
                await prisma.botPortafolioVirtual.updateMany({
                  where: { bot_id: bot.id, activo, entorno },
                  data: { max_precio_alcanzado: precioActual },
                });
              }

              await registrarLog(
                bot.id,
                'EXECUTOR',
                compraDca.ok ? 'SUCCESS' : 'ERROR',
                `DCA ${simbolo}: ${compraDca.ok ? `recompra $${montoDca.toFixed(2)} @ $${precioActual}` : compraDca.error}`
              );
              continue;
            }
          }
        }

        const caidaExtrema = precioEntrada > 0 && cambioPrecioPct < pisoVentaPct;

        let debeVender = false;
        let motivoSalida = '';

        // 1. Take Profit directo por % de subida del precio
        if (precioEntrada > 0 && cambioPrecioPct >= takeProfitPct) {
          debeVender = true;
          motivoSalida = `TAKE PROFIT alcanzado: subida +${cambioPrecioPct.toFixed(2)}% >= +${takeProfitPct}%`;
          await registrarLog(
            bot.id,
            'EXECUTOR',
            'INFO',
            `[${simbolo}] TAKE PROFIT DISPARADO (+${cambioPrecioPct.toFixed(2)}% >= +${takeProfitPct}%). Iniciando VENTA @ $${precioActual.toFixed(4)}...`
          );
        } else if (caidaExtrema) {
          await registrarLog(
            bot.id,
            'EXECUTOR',
            'WARN',
            `VENTA BLOQUEADA ${simbolo}: caída ${cambioPrecioPct.toFixed(2)}% supera el piso de protección (${pisoVentaPct}%).`
          );
        } else if (precioEntrada > 0 && cambioPrecioPct <= stopLossPct) {
          debeVender = true;
          motivoSalida = `STOP LOSS proporcional: caída ${cambioPrecioPct.toFixed(2)}% <= ${stopLossPct}%`;
          await registrarLog(
            bot.id,
            'EXECUTOR',
            'WARN',
            `[${simbolo}] STOP LOSS DISPARADO (${cambioPrecioPct.toFixed(2)}% <= ${stopLossPct}%). Iniciando VENTA @ $${precioActual.toFixed(4)}...`
          );
        } else {
          const salida = riskManager.evaluarSalidaPosicion({
            precioEntrada: precioEntrada > 0 ? precioEntrada : precioActual,
            precioActual,
            maxPrecioAlcanzado: maxPrecio,
            trailingActivationPct: takeProfitPct,
            trailingDistancePct: Math.abs(trailingRetrocesoPct),
            stopLossPct: Math.abs(stopLossPct),
          });
          if (salida.vender && !caidaExtrema) {
            debeVender = true;
            motivoSalida = salida.motivo;
            await registrarLog(
              bot.id,
              'EXECUTOR',
              'INFO',
              `[${simbolo}] SALIDA POR RISK MANAGER: ${salida.motivo}. Iniciando VENTA @ $${precioActual.toFixed(4)}...`
            );
          }
        }

        if (debeVender) {
          this.enProcesoVenta.add(simbolo);
          try {
            const clientOrderId = this.buildClientOrderId(bot.id, 'SELL', activo);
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
          } finally {
            this.enProcesoVenta.delete(simbolo);
          }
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

    // PASO B: Diagnóstico, predicción pre-compra Pro (MTF + Régimen + OBI), sentimiento con peso real, estrategia, Gemini y compra
    const riesgo = await riskManager.puedeAbrirPosicion(bot, posicionesAbiertas.length);
    if (!riesgo.permitido) {
      if (riesgo.activarCircuitBreaker) {
        await registrarLog(
          bot.id,
          'EXECUTOR',
          'WARN',
          `CIRCUIT_BREAKER activado (${entorno}): ${riesgo.motivo} | Posiciones abiertas: ${posicionesAbiertas.length}/${bot.maxPosiciones}.`
        );
        await prisma.botConfig.update({
          where: { id: bot.id },
          data: { estado: 'CIRCUIT_BREAKER' },
        });
      } else {
        await registrarLog(
          bot.id,
          'EXECUTOR',
          'WARN',
          `Compra no permitida (${entorno}): ${riesgo.motivo} | Posiciones abiertas: ${posicionesAbiertas.length}/${bot.maxPosiciones}.`
        );
      }
      return;
    }

    const saldoUsdt = await adapter.obtenerSaldo(bot.id, 'USDT');
    const slotsLibres = Math.max(1, bot.maxPosiciones - posicionesAbiertas.length);

    // En LIVE asigna según el USDT real disponible en Binance; en PAPER respeta el capitalAsignado de BD
    const baseCapital =
      bot.modo === 'LIVE'
        ? saldoUsdt.disponible
        : Math.min(bot.capitalAsignado, saldoUsdt.disponible);

    const montoPorPosicion = baseCapital / slotsLibres;
    const minimoSeguro = 6.5;
    const saldoMinimoRequerido = Math.max(Math.min(montoPorPosicion, 10), minimoSeguro);
    const toleranciaRedondeo = 0.02;

    if (saldoUsdt.disponible + toleranciaRedondeo < saldoMinimoRequerido) {
      await registrarLog(
        bot.id,
        'EXECUTOR',
        'WARN',
        `Sin compra (${entorno}): saldo USDT $${saldoUsdt.disponible.toFixed(2)} < requerido $${saldoMinimoRequerido.toFixed(2)} (asignado $${montoPorPosicion.toFixed(2)}/pos).`
      );
      return;
    }

    const activosAbiertos = new Set(posicionesAbiertas.map((p) => `${p.activo.toUpperCase()}USDT`));
    const candidatasLibres = candidatas.filter((c) => !activosAbiertos.has(c.simbolo));

    if (candidatasLibres.length === 0) {
      await registrarLog(
        bot.id,
        'EXECUTOR',
        'INFO',
        `Sin compra (${entorno}): ${candidatas.length} candidatas con score >= ${bot.scoreMinimo}, pero ninguna libre.`
      );
      return;
    }

    // Sentimiento macro (Fear & Greed Index con caché de 30 min) y ajuste dinámico
    const sentimiento = await sentimentService.obtenerSentimientoMercado();
    const ajusteSentimiento = sentimentService.calcularAjustePorSentimiento(sentimiento);

    await registrarLog(
      bot.id,
      'EXECUTOR',
      'INFO',
      `[SENTIMIENTO ${sentimiento.origen}] ${ajusteSentimiento.motivo}`
    );

    const timeframeMayor =
      bot.timeframe === '1h' || bot.timeframe === '4h' ? '4h' : '1h';

    const maxInvertibleConComision = this.calcularMaxInvertibleConComision(
      saldoUsdt.disponible,
      bot.comisionSimuladaPct
    );

    const montoPorPosicionAjustado = montoPorPosicion * ajusteSentimiento.factorCapital;
    let compraEjecutada = false;

    for (const mejor of candidatasLibres) {
      const precioActual = await marketData.obtenerPrecioActual(mejor.simbolo, {
        useTestnet,
        ttlMs: velocidadMs,
        maxEdadStreamMs: velocidadMs,
      });

      // PREDICCIÓN PRO (MTF + Régimen + Order Book Imbalance) con umbral ajustado por Fear & Greed
      const [velasCortas, velasMayores, libro] = await Promise.all([
        marketData.obtenerVelas(mejor.simbolo, bot.timeframe, 60, {
          useTestnet,
          ttlMs: velocidadMs,
        }),
        marketData.obtenerVelas(mejor.simbolo, timeframeMayor, 60, {
          useTestnet,
          ttlMs: Math.max(velocidadMs, 60_000),
        }),
        marketData.obtenerOrderBookImbalance(mejor.simbolo, {
          useTestnet: false, // Liquidez real pública de Binance
          limit: 20,
          ttlMs: Math.max(velocidadMs, 10_000),
        }),
      ]);

      const prediccion = trendPredictor.evaluar({
        velasCortas,
        velasMayores,
        precioActual,
        obi: libro.obi,
        takeProfitBasePct: takeProfitPct,
        stopLossBasePct: stopLossPct,
        probabilidadMinima: ajusteSentimiento.probabilidadMinimaExigida,
      });

      await registrarLog(
        bot.id,
        'EXECUTOR',
        prediccion.permitirCompra ? 'INFO' : 'WARN',
        `[${mejor.simbolo}] ${prediccion.reglaFormada} | ${prediccion.motivos.join(' · ')}`
      );

      if (!prediccion.permitirCompra) {
        this.esperandoPullbackDesde.delete(mejor.simbolo);
        continue; // Pasa a la siguiente candidata libre
      }

      // Filtro de Sentimiento Global (Fear & Greed Index)
      const filtroSentimiento = sentimentService.evaluarFiltroCompra(
        sentimiento,
        prediccion.probabilidadPct
      );

      if (!filtroSentimiento.permitido) {
        this.esperandoPullbackDesde.delete(mejor.simbolo);
        await registrarLog(
          bot.id,
          'EXECUTOR',
          'WARN',
          `[${mejor.simbolo}] BLOQUEADO POR SENTIMIENTO: ${filtroSentimiento.motivo}`
        );
        continue; // Pasa a la siguiente candidata libre
      }

      // Esperar el pullback si el TrendPredictor sugiere un mejor precio de entrada (con 0.3% de tolerancia y timeout de 3 min)
      const toleranciaEntrada = 1.003;
      const TIMEOUT_PULLBACK_MS = 3 * 60 * 1000;
      const ahoraMs = Date.now();

      if (
        prediccion.esperarPullback &&
        precioActual > prediccion.entradaSugerida * toleranciaEntrada
      ) {
        const inicioEspera = this.esperandoPullbackDesde.get(mejor.simbolo) ?? ahoraMs;
        if (!this.esperandoPullbackDesde.has(mejor.simbolo)) {
          this.esperandoPullbackDesde.set(mejor.simbolo, inicioEspera);
        }

        const tiempoEsperadoMs = ahoraMs - inicioEspera;
        const altaConviccion = prediccion.probabilidadPct >= 80 && libro.obi >= 0.1;

        if (tiempoEsperadoMs >= TIMEOUT_PULLBACK_MS && altaConviccion) {
          await registrarLog(
            bot.id,
            'EXECUTOR',
            'INFO',
            `[${mejor.simbolo}] Timeout pullback (${Math.round(tiempoEsperadoMs / 1000)}s) con alta convicción (${prediccion.probabilidadPct}%, OBI ${(libro.obi * 100).toFixed(1)}%). Entrando @ $${precioActual.toFixed(4)}`
          );
          this.esperandoPullbackDesde.delete(mejor.simbolo);
        } else {
          await registrarLog(
            bot.id,
            'EXECUTOR',
            'INFO',
            `[${mejor.simbolo}] Esperando mejor precio de entrada (${Math.round(tiempoEsperadoMs / 1000)}s/${TIMEOUT_PULLBACK_MS / 1000}s): actual $${precioActual.toFixed(4)} > objetivo $${(prediccion.entradaSugerida * toleranciaEntrada).toFixed(4)}`
          );
          continue; // Pasa a la siguiente candidata libre
        }
      } else {
        this.esperandoPullbackDesde.delete(mejor.simbolo);
      }

      // El StrategyRouter elige la mejor estrategia para esta moneda
      const decision = await strategyRouter.decidirEstrategia({
        bot,
        simbolo: mejor.simbolo,
        useTestnet,
      });

      await registrarLog(
        bot.id,
        'EXECUTOR',
        'INFO',
        `Estrategia elegida para ${mejor.simbolo}: [${decision.estrategiaElegida}] — ${decision.motivo}`
      );

      // Filtro opcional con Gemini (caché 6h, tope diario y fallback seguro)
      const iaCheck = await geminiCoinAdvisor.evaluarMonedaAntesDeComprar({
        simbolo: mejor.simbolo,
        scoreScanner: mejor.score,
        probabilidadPct: prediccion.probabilidadPct,
        reglaFormada: prediccion.reglaFormada,
        obiPct: libro.obi * 100,
      });

      await registrarLog(
        bot.id,
        'EXECUTOR',
        iaCheck.permitir ? 'INFO' : 'WARN',
        `[${mejor.simbolo}] GEMINI (${iaCheck.origen}): ${iaCheck.permitir ? 'APROBADA' : 'VETADA'} — ${iaCheck.motivo}`
      );

      if (!iaCheck.permitir) {
        continue; // Salta esta moneda y prueba la siguiente candidata libre
      }

      if (decision.estrategiaElegida === 'GRID') {
        const niveles = await gridStrategy.asegurarNivelesEnBD({
          bot,
          simbolo: mejor.simbolo,
          entorno,
          precioActual,
          capitalParaSimbolo: Math.min(montoPorPosicionAjustado, maxInvertibleConComision),
          soporte: decision.soporte,
          resistencia: decision.resistencia,
        });

        const nivelCompra = niveles.find(
          (n) => n.estado === 'ESPERANDO_COMPRA' && precioActual <= Number(n.precio_compra)
        );

        if (!nivelCompra) {
          await registrarLog(
            bot.id,
            'EXECUTOR',
            'INFO',
            `GRID ${mejor.simbolo}: esperando precio en zona de compra (actual $${precioActual}). Probando siguiente candidata...`
          );
          continue; // Pasa a la siguiente candidata libre
        }

        const montoGrid = Math.min(Number(nivelCompra.monto_usdt), maxInvertibleConComision);
        const clientOrderId = this.buildClientOrderId(bot.id, 'BUY', mejor.simbolo);
        const compraGrid = await adapter.ejecutarOrden({
          botId: bot.id,
          clientOrderId,
          simbolo: mejor.simbolo,
          lado: 'BUY',
          montoUsdt: montoGrid,
          precioReferencia: precioActual,
          motivoSenal: `GRID Nivel ${nivelCompra.nivel} @ $${precioActual} | ${prediccion.reglaFormada} | F&G ${sentimiento.value}`,
        });

        if (compraGrid.ok) {
          this.esperandoPullbackDesde.delete(mejor.simbolo);
          await prisma.botGridNivel.update({
            where: { id: nivelCompra.id },
            data: {
              estado: 'COMPRADO',
              cantidad: compraGrid.cantidad,
            },
          });
          await registrarLog(
            bot.id,
            'EXECUTOR',
            'SUCCESS',
            `GRID COMPRA ${mejor.simbolo} Nivel ${nivelCompra.nivel}: $${montoGrid.toFixed(2)} @ $${precioActual}`
          );
          compraEjecutada = true;
          break;
        }
        continue;
      }

      // BREAKOUT o DCA entrada inicial (capital ajustado por Fear & Greed)
      const montoInvertir = Math.min(
        Math.max(montoPorPosicionAjustado, minimoSeguro),
        maxInvertibleConComision
      );
      const clientOrderId = this.buildClientOrderId(bot.id, 'BUY', mejor.simbolo);

      await registrarLog(
        bot.id,
        'EXECUTOR',
        'INFO',
        `Enviando COMPRA ${mejor.simbolo} (${entorno} | ${decision.estrategiaElegida}) por $${montoInvertir.toFixed(2)} @ $${precioActual} (score ${mejor.score}, prob. ${prediccion.probabilidadPct}%, OBI ${(libro.obi * 100).toFixed(1)}%, F&G ${sentimiento.value}/100 ${sentimiento.clasificacionEs}, factorCap ${ajusteSentimiento.factorCapital}x).`
      );

      const compra = await adapter.ejecutarOrden({
        botId: bot.id,
        clientOrderId,
        simbolo: mejor.simbolo,
        lado: 'BUY',
        montoUsdt: montoInvertir,
        precioReferencia: precioActual,
        motivoSenal: `[${decision.estrategiaElegida}] Score ${mejor.score} | ${prediccion.reglaFormada} | F&G ${sentimiento.value} (${sentimiento.clasificacionEs})`,
      });

      if (compra.ok) {
        this.esperandoPullbackDesde.delete(mejor.simbolo);
        await prisma.botWatchlist.updateMany({
          where: {
            OR: [{ id: mejor.id }, { simbolo: mejor.simbolo }],
          },
          data: { estado: 'OPERADA' },
        });
        await registrarLog(
          bot.id,
          'EXECUTOR',
          'SUCCESS',
          `COMPRA ${mejor.simbolo} (${decision.estrategiaElegida}) ejecutada: $${montoInvertir.toFixed(2)} @ $${precioActual}`
        );
        compraEjecutada = true;
        break;
      } else {
        await registrarLog(
          bot.id,
          'EXECUTOR',
          'ERROR',
          `Error comprando ${mejor.simbolo} (${entorno}): ${compra.error}`
        );
      }
    }

    if (!compraEjecutada) {
      await registrarLog(
        bot.id,
        'EXECUTOR',
        'INFO',
        `Sin compra (${entorno}): se evaluaron ${candidatasLibres.length} candidatas libres, ninguna pasó el filtro de predicción/sentimiento/estrategia/IA.`
      );
    }
  }
}

export const executorService = new ExecutorService();