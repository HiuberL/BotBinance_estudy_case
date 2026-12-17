import { VelaOHLCV } from '../types';

/**
 * Calcula la Media Móvil Exponencial (EMA) sobre una serie de cierres.
 * Retorna el último valor calculado o null si no hay suficientes velas.
 */
export function calcularEMA(closes: number[], periodo: number): number | null {
  if (closes.length < periodo || periodo <= 0) return null;

  const k = 2 / (periodo + 1);
  // Seed inicial: promedio simple de los primeros N valores
  let ema = closes.slice(0, periodo).reduce((acc, v) => acc + v, 0) / periodo;

  for (let i = periodo; i < closes.length; i++) {
    ema = closes[i] * k + ema * (1 - k);
  }

  return Number(ema.toFixed(8));
}

/**
 * Calcula la serie completa de EMA (necesario para obtener la línea de señal del MACD)
 */
function calcularSerieEMA(valores: number[], periodo: number): number[] {
  if (valores.length < periodo || periodo <= 0) return [];

  const k = 2 / (periodo + 1);
  let ema = valores.slice(0, periodo).reduce((acc, v) => acc + v, 0) / periodo;
  const serie: number[] = [ema];

  for (let i = periodo; i < valores.length; i++) {
    ema = valores[i] * k + ema * (1 - k);
    serie.push(ema);
  }

  return serie;
}

/**
 * Calcula el RSI (Relative Strength Index) usando suavizado de Wilder (estándar TradingView/Binance).
 */
export function calcularRSI(closes: number[], periodo = 14): number | null {
  if (closes.length < periodo + 1) return null;

  let ganancias = 0;
  let perdidas = 0;

  for (let i = 1; i <= periodo; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) ganancias += diff;
    else perdidas += Math.abs(diff);
  }

  let avgGain = ganancias / periodo;
  let avgLoss = perdidas / periodo;

  for (let i = periodo + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;

    avgGain = (avgGain * (periodo - 1) + gain) / periodo;
    avgLoss = (avgLoss * (periodo - 1) + loss) / periodo;
  }

  if (avgLoss === 0) return 100;

  const rs = avgGain / avgLoss;
  const rsi = 100 - 100 / (1 + rs);
  return Number(rsi.toFixed(2));
}

/**
 * Calcula el Volumen Relativo (RVOL):
 * Volumen de la última vela cerrada / promedio de las últimas N velas anteriores.
 */
export function calcularRVOL(velas: VelaOHLCV[], periodo = 20): number | null {
  if (velas.length < periodo + 2) return null;

  // Usamos la penúltima vela (última cerrada) para evitar ruido de una vela recién abierta
  const ultimaCerrada = velas[velas.length - 2];
  const previas = velas.slice(velas.length - 2 - periodo, velas.length - 2);

  const promedioVol = previas.reduce((acc, v) => acc + v.volume, 0) / previas.length;
  if (promedioVol <= 0) return null;

  return Number((ultimaCerrada.volume / promedioVol).toFixed(2));
}

export interface ResultadoMACD {
  macd: number;
  signal: number;
  histograma: number;
  histogramaPrevio: number;
}

/**
 * Calcula MACD estándar (12, 26, 9) y compara el histograma actual con el previo
 */
export function calcularMACD(
  closes: number[],
  fast = 12,
  slow = 26,
  signalPeriod = 9
): ResultadoMACD | null {
  if (closes.length < slow + signalPeriod + 2) return null;

  const emaFast = calcularSerieEMA(closes, fast);
  const emaSlow = calcularSerieEMA(closes, slow);

  // Alineamos ambas series al final
  const offset = fast < slow ? slow - fast : 0;
  const macdLine: number[] = [];

  for (let i = 0; i < emaSlow.length; i++) {
    macdLine.push(emaFast[i + offset] - emaSlow[i]);
  }

  const signalLine = calcularSerieEMA(macdLine, signalPeriod);
  if (signalLine.length < 2) return null;

  const macdActual = macdLine[macdLine.length - 1];
  const signalActual = signalLine[signalLine.length - 1];
  const macdPrev = macdLine[macdLine.length - 2];
  const signalPrev = signalLine[signalLine.length - 2];

  return {
    macd: Number(macdActual.toFixed(8)),
    signal: Number(signalActual.toFixed(8)),
    histograma: Number((macdActual - signalActual).toFixed(8)),
    histogramaPrevio: Number((macdPrev - signalPrev).toFixed(8)),
  };
}