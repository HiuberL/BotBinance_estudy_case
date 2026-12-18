import { PrismaClient, EstadoWatchlist } from '@prisma/client';
import { ENV } from '../config/env';
import { marketData } from '../market/MarketData';
import { ResultadoScanner, Timeframe, VelaOHLCV } from '../types';

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
};

const prisma = globalForPrisma.prisma ?? new PrismaClient();

if (process.env.NODE_ENV !== 'production') {
  globalForPrisma.prisma = prisma;
}

interface ResultadoMACD {
  macd: number;
  senal: number;
  histograma: number;
  histogramaPrevio: number;
}

function calcularEMA(valores: number[], periodo: number): number | null {
  if (periodo <= 0 || valores.length < periodo) return null;

  let sumaInicial = 0;
  for (let i = 0; i < periodo; i++) {
    sumaInicial += valores[i];
  }
  let ema = sumaInicial / periodo;
  const multiplicador = 2 / (periodo + 1);

  for (let i = periodo; i < valores.length; i++) {
    ema = (valores[i] - ema) * multiplicador + ema;
  }

  return Number(ema.toFixed(8));
}

function calcularSerieEMA(valores: number[], periodo: number): number[] {
  if (periodo <= 0 || valores.length < periodo) return [];

  const serie: number[] = [];
  let sumaInicial = 0;
  for (let i = 0; i < periodo; i++) {
    sumaInicial += valores[i];
  }
  let ema = sumaInicial / periodo;
  serie.push(ema);

  const multiplicador = 2 / (periodo + 1);
  for (let i = periodo; i < valores.length; i++) {
    ema = (valores[i] - ema) * multiplicador + ema;
    serie.push(ema);
  }

  return serie;
}

function calcularRSI(valores: number[], periodo = 14): number | null {
  if (valores.length <= periodo) return null;

  let ganancias = 0;
  let perdidas = 0;

  for (let i = 1; i <= periodo; i++) {
    const diff = valores[i] - valores[i - 1];
    if (diff >= 0) ganancias += diff;
    else perdidas += Math.abs(diff);
  }

  let avgGain = ganancias / periodo;
  let avgLoss = perdidas / periodo;

  for (let i = periodo + 1; i < valores.length; i++) {
    const diff = valores[i] - valores[i - 1];
    const gananciaActual = diff > 0 ? diff : 0;
    const perdidaActual = diff < 0 ? Math.abs(diff) : 0;

    avgGain = (avgGain * (periodo - 1) + gananciaActual) / periodo;
    avgLoss = (avgLoss * (periodo - 1) + perdidaActual) / periodo;
  }

  if (avgLoss === 0) return 100;
  const rs = avgGain / avgLoss;
  const rsi = 100 - 100 / (1 + rs);
  return Number(rsi.toFixed(2));
}

function calcularRVOL(velas: VelaOHLCV[], periodo = 20): number | null {
  if (velas.length < periodo + 1) return null;

  const velasPrevias = velas.slice(-(periodo + 1), -1);
  const velaActual = velas[velas.length - 1];

  const promedioVolumen =
    velasPrevias.reduce((acc, v) => acc + v.volume, 0) / velasPrevias.length;

  if (!Number.isFinite(promedioVolumen) || promedioVolumen <= 0) return null;

  return Number((velaActual.volume / promedioVolumen).toFixed(2));
}

function calcularMACD(
  valores: number[],
  rapida = 12,
  lenta = 26,
  senalPeriodo = 9
): ResultadoMACD | null {
  if (valores.length < lenta + senalPeriodo) return null;

  const emaRapida = calcularSerieEMA(valores, rapida);
  const emaLenta = calcularSerieEMA(valores, lenta);

  if (emaRapida.length === 0 || emaLenta.length === 0) return null;

  const offset = emaRapida.length - emaLenta.length;
  const macdLine: number[] = [];

  for (let i = 0; i < emaLenta.length; i++) {
    macdLine.push(emaRapida[i + offset] - emaLenta[i]);
  }

  const signalLine = calcularSerieEMA(macdLine, senalPeriodo);
  if (signalLine.length < 2) return null;

  const macdOffset = macdLine.length - signalLine.length;
  const ultimoMacd = macdLine[macdLine.length - 1];
  const ultimaSenal = signalLine[signalLine.length - 1];
  const prevMacd = macdLine[macdLine.length - 2];
  const prevSenal = signalLine[signalLine.length - 2];

  return {
    macd: Number(ultimoMacd.toFixed(8)),
    senal: Number(ultimaSenal.toFixed(8)),
    histograma: Number((ultimoMacd - ultimaSenal).toFixed(8)),
    histogramaPrevio: Number((prevMacd - prevSenal).toFixed(8)),
  };
}

export class ScannerService {
  private evaluarBreakout(
    velas: VelaOHLCV[],
    rvol: number | null
  ): { esBreakout: boolean; motivo: string } {
    if (velas.length < 3 || rvol === null) {
      return { esBreakout: false, motivo: '' };
    }

    const velaCerrada = velas[velas.length - 2];
    if (!Number.isFinite(velaCerrada.open) || velaCerrada.open <= 0) {
      return { esBreakout: false, motivo: '' };
    }

    const cambioPct = ((velaCerrada.close - velaCerrada.open) / velaCerrada.open) * 100;

    if (
      (rvol >= 3.0 && cambioPct >= 2.5 && cambioPct <= 10.0) ||
      (rvol >= 2.2 && cambioPct >= 2.0 && cambioPct <= 8.0)
    ) {
      return {
        esBreakout: true,
        motivo: `BREAKOUT: +${cambioPct.toFixed(2)}% con RVOL ${rvol}x`,
      };
    }

    return { esBreakout: false, motivo: '' };
  }

  private esperar(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async ejecutarEscaneo(
    simbolos?: string[],
    timeframeOverride?: Timeframe
  ): Promise<ResultadoScanner[]> {
    const configBD = await prisma.botConfig.findFirst({
      orderBy: { creado_en: 'asc' },
    });

    const useTestnet = Boolean(configBD?.binance_testnet ?? ENV.BINANCE_TESTNET_ENABLED);
    const timeframe: Timeframe =
      timeframeOverride ??
      (configBD?.timeframe as Timeframe | undefined) ??
      ENV.SCANNER_TIMEFRAME;
    const scoreMinimo = configBD?.score_minimo ?? ENV.SCANNER_MIN_SCORE;
    const minMarketCapUsd = configBD?.min_market_cap_usd
      ? Number(configBD.min_market_cap_usd)
      : ENV.SCANNER_MIN_MARKET_CAP_USD;
    const minVolumen24hUsd = configBD?.min_volumen_24h_usd
      ? Number(configBD.min_volumen_24h_usd)
      : ENV.SCANNER_MIN_VOLUMEN_24H_USD;
    const maxSpreadPct = configBD?.max_spread_pct
      ? Number(configBD.max_spread_pct)
      : ENV.SCANNER_MAX_SPREAD_PCT;
    const maxCaida24hPct = configBD?.max_caida_24h_pct
      ? Number(configBD.max_caida_24h_pct)
      : ENV.SCANNER_MAX_CAIDA_24H_PCT;

    const listaSimbolos =
      simbolos && simbolos.length > 0
        ? simbolos
        : await marketData.obtenerTopParesDinamicos(25, 120_000, useTestnet);

    const snapshots = await marketData.obtenerSnapshotsMercado(listaSimbolos, {
      useTestnet,
      ttlMs: 30_000,
    });

    const resultados: ResultadoScanner[] = [];

    for (let i = 0; i < snapshots.length; i++) {
      const snap = snapshots[i];

      if (snap.marketCapUsd !== null && snap.marketCapUsd < minMarketCapUsd) {
        resultados.push({
          simbolo: snap.simbolo,
          precioActual: snap.precioActual,
          marketCapUsd: snap.marketCapUsd,
          volumen24hUsd: snap.volumen24hUsd,
          spreadPct: snap.spreadPct,
          cambio24hPct: snap.cambio24hPct,
          rsi14: null,
          ema50: null,
          ema200: null,
          rvol: null,
          score: 0,
          estado: 'DESCARTADA',
          motivo: `Market Cap bajo ($${(snap.marketCapUsd / 1e6).toFixed(0)}M < $${(minMarketCapUsd / 1e6).toFixed(0)}M)`,
        });
        continue;
      }

      if (snap.volumen24hUsd < minVolumen24hUsd) {
        resultados.push({
          simbolo: snap.simbolo,
          precioActual: snap.precioActual,
          marketCapUsd: snap.marketCapUsd,
          volumen24hUsd: snap.volumen24hUsd,
          spreadPct: snap.spreadPct,
          cambio24hPct: snap.cambio24hPct,
          rsi14: null,
          ema50: null,
          ema200: null,
          rvol: null,
          score: 0,
          estado: 'DESCARTADA',
          motivo: `Volumen 24h bajo ($${(snap.volumen24hUsd / 1e6).toFixed(1)}M)`,
        });
        continue;
      }

      if (snap.spreadPct > maxSpreadPct) {
        resultados.push({
          simbolo: snap.simbolo,
          precioActual: snap.precioActual,
          marketCapUsd: snap.marketCapUsd,
          volumen24hUsd: snap.volumen24hUsd,
          spreadPct: snap.spreadPct,
          cambio24hPct: snap.cambio24hPct,
          rsi14: null,
          ema50: null,
          ema200: null,
          rvol: null,
          score: 0,
          estado: 'DESCARTADA',
          motivo: `Spread alto (${snap.spreadPct}% > ${maxSpreadPct}%)`,
        });
        continue;
      }

      if (snap.cambio24hPct < maxCaida24hPct) {
        resultados.push({
          simbolo: snap.simbolo,
          precioActual: snap.precioActual,
          marketCapUsd: snap.marketCapUsd,
          volumen24hUsd: snap.volumen24hUsd,
          spreadPct: snap.spreadPct,
          cambio24hPct: snap.cambio24hPct,
          rsi14: null,
          ema50: null,
          ema200: null,
          rvol: null,
          score: 0,
          estado: 'DESCARTADA',
          motivo: `Caída fuerte 24h (${snap.cambio24hPct.toFixed(2)}% < ${maxCaida24hPct}%)`,
        });
        continue;
      }

      try {
        if (i > 0) {
          await this.esperar(250);
        }

        const velas = await marketData.obtenerVelas(snap.simbolo, timeframe, 220, {
          useTestnet,
          ttlMs: 60_000,
        });
        const closesCerrados = velas.slice(0, -1).map((v) => v.close);

        const ema50 = calcularEMA(closesCerrados, 50);
        const ema200 = calcularEMA(closesCerrados, 200);
        const rsi14 = calcularRSI(closesCerrados, 14);
        const rvol = calcularRVOL(velas, 20);
        const macd = calcularMACD(closesCerrados);

        let score = 0;
        const razones: string[] = [];

        if (snap.cambio24hPct >= 8) {
          score += 15;
          razones.push(`Subida fuerte 24h (+${snap.cambio24hPct.toFixed(2)}%)`);
        } else if (snap.cambio24hPct >= 4) {
          score += 10;
          razones.push(`Buena subida 24h (+${snap.cambio24hPct.toFixed(2)}%)`);
        }

        if (ema50 !== null && ema200 !== null) {
          if (ema50 > ema200 && snap.precioActual > ema50) {
            score += 25;
            razones.push('EMA50>EMA200 alcista');
          } else if (ema50 > ema200) {
            score += 15;
            razones.push('EMA50>EMA200');
          } else if (snap.precioActual > ema50) {
            score += 10;
            razones.push('Precio>EMA50');
          }
        }

        if (rsi14 !== null) {
          if (rsi14 >= 40 && rsi14 <= 60) {
            score += 20;
            razones.push(`RSI sano (${rsi14})`);
          } else if (rsi14 >= 30 && rsi14 < 40) {
            score += 15;
            razones.push(`RSI rebote (${rsi14})`);
          } else if (rsi14 > 60 && rsi14 <= 70) {
            score += 15;
            razones.push(`RSI impulso (${rsi14})`);
          } else if (rsi14 > 70 && rvol !== null && rvol >= 2.0) {
            score += 15;
            razones.push(`RSI momentum alto (${rsi14}) con RVOL`);
          } else if (rsi14 > 70) {
            razones.push(`RSI sobrecompra (${rsi14})`);
          }
        }

        if (rvol !== null) {
          if (rvol >= 1.5) {
            score += 20;
            razones.push(`RVOL fuerte (${rvol}x)`);
          } else if (rvol >= 1.1) {
            score += 12;
            razones.push(`RVOL activo (${rvol}x)`);
          } else {
            score += 5;
          }
        }

        if (macd !== null) {
          if (macd.histograma > 0 && macd.histograma > macd.histogramaPrevio) {
            score += 20;
            razones.push('MACD impulso alcista');
          } else if (macd.histograma > macd.histogramaPrevio) {
            score += 12;
            razones.push('MACD mejorando');
          }
        }

        const breakout = this.evaluarBreakout(velas, rvol);
        if (breakout.esBreakout) {
          score = Math.max(score, scoreMinimo + 5);
          razones.unshift(breakout.motivo);
        }

        score = Math.min(100, score);

        const estado: ResultadoScanner['estado'] =
          score >= scoreMinimo ? 'CANDIDATA' : 'OBSERVANDO';

        resultados.push({
          simbolo: snap.simbolo,
          precioActual: snap.precioActual,
          marketCapUsd: snap.marketCapUsd,
          volumen24hUsd: snap.volumen24hUsd,
          spreadPct: snap.spreadPct,
          cambio24hPct: snap.cambio24hPct,
          rsi14,
          ema50,
          ema200,
          rvol,
          score,
          estado,
          motivo: razones.length > 0 ? razones.join(' | ') : 'Sin momentum claro',
        });
      } catch (err) {
        resultados.push({
          simbolo: snap.simbolo,
          precioActual: snap.precioActual,
          marketCapUsd: snap.marketCapUsd,
          volumen24hUsd: snap.volumen24hUsd,
          spreadPct: snap.spreadPct,
          cambio24hPct: snap.cambio24hPct,
          rsi14: null,
          ema50: null,
          ema200: null,
          rvol: null,
          score: 0,
          estado: 'DESCARTADA',
          motivo: err instanceof Error ? err.message : 'Error al calcular indicadores',
        });
      }
    }

    resultados.sort((a, b) => b.score - a.score || b.cambio24hPct! - a.cambio24hPct!);
    await this.guardarEnWatchlist(resultados);

    return resultados;
  }

  private async guardarEnWatchlist(resultados: ResultadoScanner[]): Promise<void> {
    if (resultados.length === 0) return;

    const dataToInsert = resultados.map((r) => ({
      simbolo: r.simbolo,
      precio_actual: r.precioActual,
      market_cap_usd: r.marketCapUsd,
      volumen_24h_usd: r.volumen24hUsd,
      spread_pct: r.spreadPct,
      cambio_24h_pct: r.cambio24hPct ?? null,
      rsi_14: r.rsi14,
      ema_50: r.ema50,
      ema_200: r.ema200,
      rvol: r.rvol,
      score: r.score,
      estado: r.estado as EstadoWatchlist,
      motivo: r.motivo,
    }));

    await prisma.$transaction([
      prisma.botWatchlist.deleteMany(),
      prisma.botWatchlist.createMany({ data: dataToInsert }),
    ]);
  }
}

export const scannerService = new ScannerService();