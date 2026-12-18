import { EstrategiaBot } from '@prisma/client';
import { marketData } from '../market/MarketData';
import { calcularEMA, calcularRSI, calcularRVOL } from '../scanner/indicators';
import { ContextoBot, DecisionEstrategia } from '../types';

export class StrategyRouter {
  /**
   * Analiza el régimen de mercado actual de un símbolo y decide la mejor estrategia:
   * - BREAKOUT: tendencia alcista clara + volumen alto (Trailing TP amplio).
   * - GRID: mercado lateral / rango (compra en soporte, vende en resistencia).
   * - DCA: retroceso controlado con espacio de rebote (recompras escalonadas).
   */
  async decidirEstrategia(params: {
    bot: ContextoBot;
    simbolo: string;
    useTestnet: boolean;
  }): Promise<DecisionEstrategia> {
    const { bot, simbolo, useTestnet } = params;

    // Si el usuario forzó una estrategia manual en BotConfig, la respetamos
    if (bot.estrategia !== 'AUTO') {
      return {
        regimen: 'DESCONOCIDO',
        estrategiaElegida: bot.estrategia,
        motivo: `Estrategia fija configurada por el usuario (${bot.estrategia}).`,
      };
    }

    try {
      const velas = await marketData.obtenerVelas(simbolo, bot.timeframe, 120);
      if (velas.length < 30) {
        return {
          regimen: 'DESCONOCIDO',
          estrategiaElegida: 'BREAKOUT',
          motivo: 'Pocas velas disponibles; usando BREAKOUT por defecto.',
        };
      }

      const velasCerradas = velas.slice(0, -1);
      const closes = velasCerradas.map((v) => v.close);
      const precioActual = velas[velas.length - 1].close;

      const ema50 = calcularEMA(closes, 50);
      const ema200 = closes.length >= 200 ? calcularEMA(closes, 200) : null;
      const rsi14 = calcularRSI(closes, 14);
      const rvol = calcularRVOL(velas, 20);

      // Rango de las últimas 24 velas cerradas para soporte/resistencia
      const recientes = velasCerradas.slice(-24);
      const soporte = Math.min(...recientes.map((v) => v.low));
      const resistencia = Math.max(...recientes.map((v) => v.high));
      const amplitudPct = soporte > 0 ? ((resistencia - soporte) / soporte) * 100 : 0;

      // 1) TENDENCIA ALCISTA / BREAKOUT: Volumen fuerte + precio sobre EMA50
      if (
        rvol !== null &&
        rvol >= 1.5 &&
        ema50 !== null &&
        precioActual > ema50 &&
        (ema200 === null || ema50 >= ema200)
      ) {
        return {
          regimen: 'TENDENCIA_ALCISTA',
          estrategiaElegida: 'BREAKOUT',
          motivo: `Tendencia alcista con volumen fuerte (RVOL ${rvol}x, Precio > EMA50).`,
          soporte,
          resistencia,
        };
      }

      // 2) MERCADO LATERAL / GRID: Amplitud acotada y RSI en zona media (35 - 65)
      if (
        rsi14 !== null &&
        rsi14 >= 35 &&
        rsi14 <= 65 &&
        amplitudPct >= 2.0 &&
        amplitudPct <= Math.max(bot.gridRangoPct * 2, 12)
      ) {
        return {
          regimen: 'LATERAL',
          estrategiaElegida: 'GRID',
          motivo: `Mercado lateral (rango ${amplitudPct.toFixed(1)}%, RSI ${rsi14}).`,
          soporte,
          resistencia,
        };
      }

      // 3) RETROCESO / DCA: RSI bajo o precio cerca de soporte
      if (rsi14 !== null && rsi14 < 40) {
        return {
          regimen: 'VOLATIL_BAJISTA',
          estrategiaElegida: 'DCA',
          motivo: `RSI bajo (${rsi14}), activando compras escalonadas DCA.`,
          soporte,
          resistencia,
        };
      }

      // Fallback seguro
      return {
        regimen: 'DESCONOCIDO',
        estrategiaElegida: 'BREAKOUT',
        motivo: `Sin patrón lateral claro (RSI ${rsi14 ?? 'N/A'}, RVOL ${rvol ?? 'N/A'}x).`,
        soporte,
        resistencia,
      };
    } catch {
      return {
        regimen: 'DESCONOCIDO',
        estrategiaElegida: 'BREAKOUT',
        motivo: 'Error analizando velas; fallback a BREAKOUT.',
      };
    }
  }
}

export const strategyRouter = new StrategyRouter();