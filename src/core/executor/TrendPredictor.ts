import { VelaOHLCV } from '../types';
import { calcularEMA, calcularRSI, calcularRVOL } from '../scanner/indicators';

export type TendenciaPredicha = 'ALCISTA' | 'LATERAL' | 'BAJISTA';
export type RegimenMercado =
  | 'TENDENCIA_ALCISTA'
  | 'RANGO'
  | 'TENDENCIA_BAJISTA'
  | 'ALTA_VOLATILIDAD';

export interface PrediccionCompra {
  permitirCompra: boolean;
  tendencia: TendenciaPredicha;
  regimen: RegimenMercado;
  probabilidadPct: number; // 0 a 100
  obi: number; // -1 a +1 (Order Book Imbalance)
  reglaFormada: string;
  motivos: string[];
  entradaSugerida: number;
  esperarPullback: boolean;
  tpSugeridoPct: number;
  slSugeridoPct: number;
}

export class TrendPredictor {
  private detectarRegimen(velas: VelaOHLCV[]): RegimenMercado {
    if (velas.length < 25) return 'RANGO';
    const cerradas = velas.slice(0, -1);
    const closes = cerradas.map((v) => v.close);

    const ema20 = calcularEMA(closes, 20);
    const ema50 = calcularEMA(closes, Math.min(50, closes.length));

    // Volatilidad promedio de las últimas 14 velas (%)
    const ultimas14 = cerradas.slice(-14);
    const rangoPromPct =
      ultimas14.reduce(
        (acc, v) => acc + ((v.high - v.low) / Math.max(v.open, 1e-8)) * 100,
        0
      ) / ultimas14.length;

    if (rangoPromPct > 3.5) return 'ALTA_VOLATILIDAD';

    if (ema20 !== null && ema50 !== null) {
      const diffPct = ((ema20 - ema50) / Math.max(ema50, 1e-8)) * 100;
      if (diffPct > 0.4) return 'TENDENCIA_ALCISTA';
      if (diffPct < -0.4) return 'TENDENCIA_BAJISTA';
    }

    return 'RANGO';
  }

  /**
   * Decide el precio óptimo de entrada para evitar comprar en picos (mechas altas),
   * sin quedarse fuera de movimientos con momentum confirmado.
   */
  private calcularEntradaSugerida(params: {
    precioActual: number;
    velasCerradas: VelaOHLCV[];
    regimen: RegimenMercado;
    ema9: number | null;
    rvol: number | null;
  }): { entradaSugerida: number; esperarPullback: boolean; notaEntrada: string } {
    const { precioActual, velasCerradas, regimen, ema9, rvol } = params;

    // 1. Entrada directa si hay volumen (RVOL >= 1.2) O la última vela es verde con cuerpo fuerte (poca mecha)
    const ultimaVela = velasCerradas[velasCerradas.length - 1];
    const rangoVela = ultimaVela ? ultimaVela.high - ultimaVela.low : 0;
    const cuerpoVerdeFuerte =
      ultimaVela &&
      ultimaVela.close > ultimaVela.open &&
      rangoVela > 0 &&
      (ultimaVela.close - ultimaVela.open) / rangoVela >= 0.65;

    if (
      (regimen === 'TENDENCIA_ALCISTA' && rvol !== null && rvol >= 1.2) ||
      (cuerpoVerdeFuerte && rvol !== null && rvol >= 1.0)
    ) {
      return {
        entradaSugerida: precioActual,
        esperarPullback: false,
        notaEntrada: `Entrada directa (momentum confirmado: RVOL ${rvol ?? 'N/A'}x)`,
      };
    }

    // 2. Solo esperar pullback si está REALMENTE muy estirada (> 1.5% sobre EMA9)
    if (ema9 !== null && precioActual > ema9 * 1.015) {
      const objetivoEma = ema9 * 1.003; // Un poco más arriba para facilitar el fill
      const maxDescuento = precioActual * 0.99; // No esperar más de -1.0%
      const objetivo = Math.max(objetivoEma, maxDescuento);
      return {
        entradaSugerida: Number(objetivo.toFixed(8)),
        esperarPullback: true,
        notaEntrada: `Precio muy estirado sobre EMA9; esperar leve pullback @ $${objetivo.toFixed(4)}`,
      };
    }

    // 3. En alta volatilidad, exigir un pequeño descuento (-0.8%)
    if (regimen === 'ALTA_VOLATILIDAD') {
      const objetivo = precioActual * 0.992;
      return {
        entradaSugerida: Number(objetivo.toFixed(8)),
        esperarPullback: true,
        notaEntrada: `Alta volatilidad; esperar descuento (-0.8%) @ $${objetivo.toFixed(4)}`,
      };
    }

    // 4. En rango, apoyarse en el soporte reciente (mínimo de las últimas 6 velas)
    if (regimen === 'RANGO' && velasCerradas.length >= 6) {
      const soporteCorto = Math.min(...velasCerradas.slice(-6).map((v) => v.low));
      if (precioActual > soporteCorto * 1.008) {
        const objetivo = Math.max(soporteCorto * 1.002, precioActual * 0.993);
        return {
          entradaSugerida: Number(objetivo.toFixed(8)),
          esperarPullback: true,
          notaEntrada: `En rango; esperar apoyo en soporte @ $${objetivo.toFixed(4)}`,
        };
      }
    }

    return {
      entradaSugerida: precioActual,
      esperarPullback: false,
      notaEntrada: `Buena zona de entrada @ $${precioActual.toFixed(4)}`,
    };
  }

  evaluar(params: {
    velasCortas: VelaOHLCV[];
    velasMayores?: VelaOHLCV[]; // Ej: 1h o 4h
    precioActual: number;
    obi?: number; // -1 (venta) a +1 (compra)
    takeProfitBasePct: number;
    stopLossBasePct: number;
    probabilidadMinima?: number;
  }): PrediccionCompra {
    const {
      velasCortas,
      velasMayores = [],
      precioActual,
      obi = 0,
      takeProfitBasePct,
      stopLossBasePct,
      probabilidadMinima = 68,
    } = params;

    if (velasCortas.length < 25) {
      return {
        permitirCompra: false,
        tendencia: 'LATERAL',
        regimen: 'RANGO',
        probabilidadPct: 0,
        obi,
        reglaFormada: 'Datos insuficientes para predecir tendencia (< 25 velas).',
        motivos: ['Histórico insuficiente'],
        entradaSugerida: precioActual,
        esperarPullback: false,
        tpSugeridoPct: takeProfitBasePct,
        slSugeridoPct: stopLossBasePct,
      };
    }

    const regimen = this.detectarRegimen(
      velasMayores.length >= 25 ? velasMayores : velasCortas
    );
    const cerradas = velasCortas.slice(0, -1);
    const closes = cerradas.map((v) => v.close);

    const ema9 = calcularEMA(closes, 9);
    const ema21 = calcularEMA(closes, 21);
    const rsi = calcularRSI(closes, 14);
    const rvol = calcularRVOL(velasCortas, 20);

    let score = 0;
    const motivos: string[] = [`Régimen: ${regimen}`];

    // 1. ESTRUCTURA CORTA (EMA 9 vs EMA 21) -> hasta 20 pts
    if (ema9 !== null && ema21 !== null) {
      if (ema9 > ema21 && precioActual >= ema9) {
        score += 20;
        motivos.push(`EMA9(${ema9.toFixed(4)}) > EMA21(${ema21.toFixed(4)}) y precio encima`);
      } else if (ema9 > ema21) {
        score += 10;
        motivos.push('EMA9 > EMA21 (leve retroceso)');
      } else {
        motivos.push('EMA9 <= EMA21 (sin cruce alcista)');
      }
    }

    // 2. PENDIENTE + PRESIÓN COMPRADORA (últimas 6 velas) -> hasta 15 pts
    const ultimas6 = closes.slice(-6);
    const cambioRecientePct =
      ultimas6.length === 6 && ultimas6[0] > 0
        ? ((ultimas6[ultimas6.length - 1] - ultimas6[0]) / ultimas6[0]) * 100
        : 0;
    const velasVerdes = cerradas.slice(-5).filter((v) => v.close > v.open).length;

    if (cambioRecientePct > 0.25 && velasVerdes >= 3) {
      score += 15;
      motivos.push(`Momentum +${cambioRecientePct.toFixed(2)}% (${velasVerdes}/5 verdes)`);
    } else if (cambioRecientePct > 0) {
      score += 7;
      motivos.push(`Pendiente leve +${cambioRecientePct.toFixed(2)}%`);
    } else {
      motivos.push(`Pendiente negativa (${cambioRecientePct.toFixed(2)}%)`);
    }

    // 3. RSI EN ZONA SANA -> hasta 10 pts
    if (rsi !== null) {
      if (rsi >= 46 && rsi <= 68) {
        score += 10;
        motivos.push(`RSI alcista sano (${rsi})`);
      } else if (rsi > 68 && rsi <= 76 && rvol !== null && rvol >= 1.5) {
        score += 7;
        motivos.push(`RSI momentum (${rsi}) con volumen`);
      } else {
        motivos.push(`RSI fuera de zona (${rsi})`);
      }
    }

    // 4. ALINEACIÓN MULTI-TIMEFRAME (1h / 4h) -> hasta 30 pts
    if (velasMayores.length >= 25) {
      const cerradasM = velasMayores.slice(0, -1);
      const closesM = cerradasM.map((v) => v.close);
      const ema9M = calcularEMA(closesM, 9);
      const ema21M = calcularEMA(closesM, 21);

      if (ema9M !== null && ema21M !== null) {
        if (ema9M > ema21M && precioActual >= ema21M) {
          score += 30;
          motivos.push('MTF ALCISTA confirmado');
        } else if (precioActual >= ema21M) {
          score += 15;
          motivos.push('MTF neutral/soporte');
        } else {
          motivos.push('MTF en contra (tendencia mayor bajista)');
        }
      }
    } else {
      score += 12; // Neutro si no se pasaron velas mayores
    }

    // 5. ORDER BOOK IMBALANCE (OBI) + RVOL -> hasta 25 pts
    if (obi >= 0.15) {
      score += 15;
      motivos.push(`OrderBook comprador (OBI +${(obi * 100).toFixed(1)}%)`);
    } else if (obi >= 0.0) {
      score += 7;
      motivos.push(`OrderBook equilibrado (OBI ${(obi * 100).toFixed(1)}%)`);
    } else {
      motivos.push(`OrderBook vendedor (OBI ${(obi * 100).toFixed(1)}%)`);
    }

    if (rvol !== null) {
      if (rvol >= 1.3) {
        score += 10;
        motivos.push(`RVOL fuerte (${rvol}x)`);
      } else if (rvol >= 0.9) {
        score += 5;
        motivos.push(`RVOL normal (${rvol}x)`);
      } else {
        motivos.push(`RVOL bajo (${rvol}x)`);
      }
    }

    const probabilidadPct = Math.min(100, Math.max(0, score));

    let tendencia: TendenciaPredicha = 'LATERAL';
    if (
      probabilidadPct >= probabilidadMinima &&
      cambioRecientePct > 0 &&
      regimen !== 'TENDENCIA_BAJISTA'
    ) {
      tendencia = 'ALCISTA';
    } else if (
      regimen === 'TENDENCIA_BAJISTA' ||
      cambioRecientePct < -0.5 ||
      (ema9 !== null && ema21 !== null && ema9 < ema21)
    ) {
      tendencia = 'BAJISTA';
    }

    const permitirCompra =
      tendencia === 'ALCISTA' &&
      probabilidadPct >= probabilidadMinima &&
      obi >= -0.05; // Bloquea si el libro está cargado de vendedores

    // Cálculo del mejor precio de entrada
    const { entradaSugerida, esperarPullback, notaEntrada } = this.calcularEntradaSugerida({
      precioActual,
      velasCerradas: cerradas,
      regimen,
      ema9,
      rvol,
    });
    motivos.push(notaEntrada);

    // Ajuste dinámico de TP/SL según convicción y régimen
    const tpSugeridoPct =
      probabilidadPct >= 82 && regimen === 'TENDENCIA_ALCISTA'
        ? Number((takeProfitBasePct * 1.4).toFixed(2))
        : probabilidadPct >= 75
        ? Number((takeProfitBasePct * 1.2).toFixed(2))
        : takeProfitBasePct;

    const slSugeridoPct =
      regimen === 'ALTA_VOLATILIDAD'
        ? Number((stopLossBasePct * 1.15).toFixed(2))
        : stopLossBasePct;

    const reglaFormada = permitirCompra
      ? `REGLA: Comprar ${esperarPullback ? `en pullback $${entradaSugerida.toFixed(4)} (actual $${precioActual.toFixed(4)})` : `$${precioActual.toFixed(4)}`} | ${tendencia} (${probabilidadPct}%) | OBI ${(obi * 100).toFixed(1)}% | TP +${tpSugeridoPct}% | SL ${slSugeridoPct}%`
      : `BLOQUEO: ${tendencia} (${probabilidadPct}% < ${probabilidadMinima}%) | ${regimen} | OBI ${(obi * 100).toFixed(1)}%`;

    return {
      permitirCompra,
      tendencia,
      regimen,
      probabilidadPct,
      obi,
      reglaFormada,
      motivos,
      entradaSugerida,
      esperarPullback,
      tpSugeridoPct,
      slSugeridoPct,
    };
  }
}

export const trendPredictor = new TrendPredictor();