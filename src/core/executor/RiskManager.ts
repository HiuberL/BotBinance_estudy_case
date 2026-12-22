import { PrismaClient } from '@prisma/client';
import Decimal from 'decimal.js';
import { marketData } from '../market/MarketData';
import { ContextoBot } from '../types';

const prisma = new PrismaClient();

export interface DecisionRiesgo {
  permitido: boolean;
  motivo: string;
  activarCircuitBreaker?: boolean;
}

export class RiskManager {
  /**
   * Evalúa si el mercado general (BTC) sufrió una caída brusca en la última hora.
   * Si BTC cae >= circuitBreakerPct (ej. -5%), congela el bot para no comprar ni malvender en pánico.
   */
  async verificarCircuitBreakerBTC(bot: ContextoBot): Promise<DecisionRiesgo> {
    try {
      const velasBTC = await marketData.obtenerVelas('BTCUSDT', '1h', 3, {
        useTestnet: false,
        ttlMs: 60_000,
      });
      if (velasBTC.length < 2) {
        return { permitido: true, motivo: 'Sin datos suficientes de BTC para Circuit Breaker' };
      }

      const velaAnterior = velasBTC[velasBTC.length - 2];
      const velaActual = velasBTC[velasBTC.length - 1];

      const openPrev = new Decimal(velaAnterior.open);
      const closeActual = new Decimal(velaActual.close);

      if (!openPrev.isFinite() || openPrev.lte(0) || !closeActual.isFinite()) {
        return { permitido: true, motivo: 'Datos de vela BTC inválidos; se mantiene estado actual' };
      }

      const cambioPct = closeActual.minus(openPrev).div(openPrev).mul(100);
      const limiteCaida = new Decimal(Math.abs(bot.circuitBreakerPct)).neg();

      if (cambioPct.lte(limiteCaida)) {
        return {
          permitido: false,
          activarCircuitBreaker: true,
          motivo: `Circuit Breaker: BTC cayó ${cambioPct.toFixed(2)}% (límite ${limiteCaida.toFixed(2)}%)`,
        };
      }

      return { permitido: true, motivo: `BTC estable (${cambioPct.toFixed(2)}%)` };
    } catch {
      return { permitido: true, motivo: 'Error consultando BTC; se mantiene estado actual' };
    }
  }

  /**
   * Verifica si las operaciones cerradas de hoy alcanzaron el límite de pérdida diaria (Drawdown).
   */
  async verificarDrawdownDiario(bot: ContextoBot): Promise<DecisionRiesgo> {
    const inicioDia = new Date();
    inicioDia.setUTCHours(0, 0, 0, 0);

    const ordenesVentaHoy = await prisma.botOrden.findMany({
      where: {
        bot_id: bot.id,
        modo: bot.modo,
        lado: 'SELL',
        estado: 'EJECUTADA',
        creado_en: { gte: inicioDia },
      },
      select: { pnl_realizado: true },
    });

    const pnlHoy = ordenesVentaHoy.reduce(
      (acc, o) => acc.plus(new Decimal(o.pnl_realizado?.toString() ?? '0')),
      new Decimal(0)
    );

    const limitePerdidaUsd = new Decimal(bot.capitalAsignado)
      .mul(Math.abs(bot.maxPerdidaDiariaPct))
      .div(100)
      .neg();

    if (pnlHoy.lte(limitePerdidaUsd)) {
      return {
        permitido: false,
        motivo: `Drawdown diario alcanzado: $${pnlHoy.toFixed(2)} (límite $${limitePerdidaUsd.toFixed(2)})`,
      };
    }

    return { permitido: true, motivo: `PnL hoy: $${pnlHoy.toFixed(2)}` };
  }

  /**
   * Validación completa antes de permitir una nueva COMPRA (BUY)
   */
  async puedeAbrirPosicion(
    bot: ContextoBot,
    posicionesAbiertasCount: number
  ): Promise<DecisionRiesgo> {
    if (bot.estado !== 'ACTIVO') {
      return { permitido: false, motivo: `Bot en estado ${bot.estado}` };
    }

    if (posicionesAbiertasCount >= bot.maxPosiciones) {
      return {
        permitido: false,
        motivo: `Cupo máximo alcanzado (${posicionesAbiertasCount}/${bot.maxPosiciones})`,
      };
    }

    const cb = await this.verificarCircuitBreakerBTC(bot);
    if (!cb.permitido) return cb;

    const dd = await this.verificarDrawdownDiario(bot);
    if (!dd.permitido) return dd;

    return { permitido: true, motivo: 'Todas las reglas de riesgo aprobadas' };
  }

  /**
   * Evalúa si una posición abierta debe venderse por Take Profit (Trailing Stop) o Stop-Loss.
   */
  evaluarSalidaPosicion(params: {
    precioEntrada: number;
    precioActual: number;
    maxPrecioAlcanzado: number;
    trailingActivationPct?: number;
    trailingDistancePct?: number;
    stopLossPct?: number;
  }): { vender: boolean; motivo: string } {
    const entrada = new Decimal(params.precioEntrada);
    const actual = new Decimal(params.precioActual);
    const pico = Decimal.max(params.maxPrecioAlcanzado, params.precioActual);

    if (!entrada.isFinite() || entrada.lte(0) || !actual.isFinite() || actual.lte(0)) {
      return { vender: false, motivo: '' };
    }

    const gananciaActualPct = actual.minus(entrada).div(entrada).mul(100);
    const gananciaPicoPct = pico.minus(entrada).div(entrada).mul(100);
    const retrocesoDesdePicoPct = pico.gt(0)
      ? pico.minus(actual).div(pico).mul(100)
      : new Decimal(0);

    const trailingAct = Math.abs(params.trailingActivationPct ?? 4.0);
    const trailingDist = Math.abs(params.trailingDistancePct ?? 1.5);
    const stopLoss = Math.abs(params.stopLossPct ?? 3.0);

    // 1. Trailing Stop (asegura ganancia solo si ya alcanzó el umbral, retrocede desde el máximo y sigue en positivo)
    if (
      gananciaPicoPct.gte(trailingAct) &&
      retrocesoDesdePicoPct.gte(trailingDist) &&
      gananciaActualPct.gt(0)
    ) {
      const signo = gananciaActualPct.gte(0) ? '+' : '';
      return {
        vender: true,
        motivo: `Trailing Stop ejecutado: pico +${gananciaPicoPct.toFixed(2)}%, salida en ${signo}${gananciaActualPct.toFixed(2)}%`,
      };
    }

    // 2. Stop-Loss estructurado (corta pérdida si cae >= límite configurado)
    if (gananciaActualPct.lte(-stopLoss)) {
      return {
        vender: true,
        motivo: `Stop-Loss ejecutado: ${gananciaActualPct.toFixed(2)}% (límite -${stopLoss}%)`,
      };
    }

    return { vender: false, motivo: '' };
  }
}

export const riskManager = new RiskManager();