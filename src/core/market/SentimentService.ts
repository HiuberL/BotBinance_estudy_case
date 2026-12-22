export interface SentimientoMercado {
  value: number; // 0 (Miedo Extremo) a 100 (Codicia Extrema)
  clasificacion: string; // 'Extreme Fear' | 'Fear' | 'Neutral' | 'Greed' | 'Extreme Greed'
  clasificacionEs: string;
  actualizadoEn: number;
  origen: 'API' | 'CACHE' | 'FALLBACK';
}

export interface AjusteSentimiento {
  probabilidadMinimaExigida: number;
  factorCapital: number; // 0.5 = 50% del monto, 1.0 = monto normal
  permitirNuevasCompras: boolean;
  motivo: string;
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
   * Da peso real al Fear & Greed Index en todo el rango (0-100):
   * ajusta la probabilidad mínima exigida en TrendPredictor y el factor de capital.
   */
  calcularAjustePorSentimiento(sentimiento: SentimientoMercado): AjusteSentimiento {
    const v = sentimiento.value;

    if (v <= 20) {
      return {
        probabilidadMinimaExigida: 75,
        factorCapital: 0.5,
        permitirNuevasCompras: true,
        motivo: `Miedo Extremo (${v}/100 - ${sentimiento.clasificacionEs}): exige prob. >= 75% y reduce capital al 50%`,
      };
    }

    if (v <= 40) {
      return {
        probabilidadMinimaExigida: 65,
        factorCapital: 0.75,
        permitirNuevasCompras: true,
        motivo: `Miedo (${v}/100 - ${sentimiento.clasificacionEs}): exige prob. >= 65% y reduce capital al 75%`,
      };
    }

    if (v <= 70) {
      return {
        probabilidadMinimaExigida: 55,
        factorCapital: 1.0,
        permitirNuevasCompras: true,
        motivo: `Entorno favorable/neutral (${v}/100 - ${sentimiento.clasificacionEs}): reglas estándar (prob. >= 55%)`,
      };
    }

    if (v <= 84) {
      return {
        probabilidadMinimaExigida: 65,
        factorCapital: 0.8,
        permitirNuevasCompras: true,
        motivo: `Codicia (${v}/100 - ${sentimiento.clasificacionEs}): exige prob. >= 65% y reduce capital al 80%`,
      };
    }

    return {
      probabilidadMinimaExigida: 75,
      factorCapital: 0.5,
      permitirNuevasCompras: true,
      motivo: `Codicia Extrema (${v}/100 - ${sentimiento.clasificacionEs}): exige prob. >= 75% y reduce capital al 50%`,
    };
  }

  /**
   * Evalúa si una compra debe permitirse según el sentimiento macro del mercado.
   * Devuelve además el factorCapital sugerido para ajustar el tamaño de la orden.
   */
  evaluarFiltroCompra(
    sentimiento: SentimientoMercado,
    probabilidadPct: number
  ): { permitido: boolean; factorCapital: number; motivo?: string } {
    const ajuste = this.calcularAjustePorSentimiento(sentimiento);

    if (!ajuste.permitirNuevasCompras || probabilidadPct < ajuste.probabilidadMinimaExigida) {
      return {
        permitido: false,
        factorCapital: ajuste.factorCapital,
        motivo: `${ajuste.motivo} (actual ${probabilidadPct}%)`,
      };
    }

    return {
      permitido: true,
      factorCapital: ajuste.factorCapital,
      motivo: ajuste.motivo,
    };
  }
}

export const sentimentService = new SentimentService();