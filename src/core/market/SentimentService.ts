export interface SentimientoMercado {
  value: number; // 0 (Miedo Extremo) a 100 (Codicia Extrema)
  clasificacion: string; // 'Extreme Fear' | 'Fear' | 'Neutral' | 'Greed' | 'Extreme Greed'
  clasificacionEs: string;
  actualizadoEn: number;
  origen: 'API' | 'CACHE' | 'FALLBACK';
}

interface AlternativeMeResponse {
  data?: Array<{
    value?: string;
    value_classification?: string;
    timestamp?: string;
  }>;
}

const URL_FEAR_AND_GREED = 'https://api.alternative.me/fng/?limit=1';
const TTL_CACHE_MS = 30 * 60 * 1000; // 30 minutos
const TIMEOUT_MS = 4000;

function traducirClasificacion(clasificacion: string): string {
  switch (clasificacion) {
    case 'Extreme Fear':
      return 'Miedo Extremo';
    case 'Fear':
      return 'Miedo';
    case 'Neutral':
      return 'Neutral';
    case 'Greed':
      return 'Codicia';
    case 'Extreme Greed':
      return 'Codicia Extrema';
    default:
      return clasificacion;
  }
}

export class SentimentService {
  private cache: SentimientoMercado | null = null;

  async obtenerSentimientoMercado(forzar = false): Promise<SentimientoMercado> {
    const ahora = Date.now();

    if (!forzar && this.cache && ahora - this.cache.actualizadoEn <= TTL_CACHE_MS) {
      return { ...this.cache, origen: 'CACHE' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

    try {
      const res = await fetch(URL_FEAR_AND_GREED, {
        cache: 'no-store',
        signal: controller.signal,
      });

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }

      const json = (await res.json()) as AlternativeMeResponse;
      const item = json.data?.[0];
      const value = Number(item?.value);
      const clasificacion = item?.value_classification ?? 'Neutral';

      if (!Number.isFinite(value)) {
        throw new Error('Valor inválido recibido de Fear & Greed API');
      }

      const resultado: SentimientoMercado = {
        value,
        clasificacion,
        clasificacionEs: traducirClasificacion(clasificacion),
        actualizadoEn: ahora,
        origen: 'API',
      };

      this.cache = resultado;
      return resultado;
    } catch {
      if (this.cache) {
        return { ...this.cache, origen: 'CACHE' };
      }

      return {
        value: 50,
        clasificacion: 'Neutral',
        clasificacionEs: 'Neutral',
        actualizadoEn: ahora,
        origen: 'FALLBACK',
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Evalúa si una compra debe permitirse según el sentimiento macro del mercado.
   * - Miedo Extremo (<= 15): exige mayor probabilidad en TrendPredictor (>= 70%).
   * - Codicia Extrema (>= 85): exige mayor probabilidad (>= 65%) para evitar techos.
   */
  evaluarFiltroCompra(
    sentimiento: SentimientoMercado,
    probabilidadPct: number
  ): { permitido: boolean; motivo?: string } {
    if (sentimiento.value <= 15 && probabilidadPct < 70) {
      return {
        permitido: false,
        motivo: `Miedo Extremo (${sentimiento.value}/100 - ${sentimiento.clasificacionEs}): exige prob. >= 70% (actual ${probabilidadPct}%)`,
      };
    }

    if (sentimiento.value >= 85 && probabilidadPct < 65) {
      return {
        permitido: false,
        motivo: `Codicia Extrema (${sentimiento.value}/100 - ${sentimiento.clasificacionEs}): exige prob. >= 65% (actual ${probabilidadPct}%)`,
      };
    }

    return { permitido: true };
  }
}

export const sentimentService = new SentimentService();