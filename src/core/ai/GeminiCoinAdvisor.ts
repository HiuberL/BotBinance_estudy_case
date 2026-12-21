export interface GeminiVetoResult {
  permitir: boolean;
  motivo: string;
  origen: 'GEMINI' | 'CACHE' | 'LIMITE_DIARIO' | 'SKIP_SIN_KEY' | 'FALLBACK_ERROR';
  sentimiento?: 'ALCISTA' | 'NEUTRAL' | 'BAJISTA' | 'PELIGRO';
}

interface CacheEntry {
  result: GeminiVetoResult;
  actualizadoEn: number;
}

const TTL_CACHE_MONEDA_MS = 6 * 60 * 60 * 1000; // 6 horas por moneda
const MAX_CONSULTAS_DIA = 15; // Tope estricto diario para cuidar tu token
const TIMEOUT_MS = 5000; // Si tarda más de 5s, se ignora y sigue el bot
const MODELO_GEMINI = 'gemini-2.0-flash';

export class GeminiCoinAdvisor {
  private cache = new Map<string, CacheEntry>();
  private consultasHoy = 0;
  private diaActual = this.obtenerClaveDia();

  private obtenerClaveDia(): string {
    return new Date().toISOString().slice(0, 10); // YYYY-MM-DD
  }

  private resetearContadorSiCambioDia(): void {
    const hoy = this.obtenerClaveDia();
    if (hoy !== this.diaActual) {
      this.diaActual = hoy;
      this.consultasHoy = 0;
    }
  }

  /**
   * Consulta a Gemini sobre una moneda específica justo antes de comprar.
   * - Si no hay API key, si se alcanzó el límite diario o si Gemini falla/tarda,
   *   devuelve { permitir: true } para no bloquear nunca al bot.
   */
  async evaluarMonedaAntesDeComprar(params: {
    simbolo: string;
    scoreScanner: number;
    probabilidadPct: number;
    reglaFormada: string;
    obiPct: number;
  }): Promise<GeminiVetoResult> {
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey) {
      return {
        permitir: true,
        motivo: 'GEMINI_API_KEY no configurada (se omite filtro IA).',
        origen: 'SKIP_SIN_KEY',
      };
    }

    const simbolo = params.simbolo.toUpperCase();
    const ahora = Date.now();
    const enCache = this.cache.get(simbolo);

    if (enCache && ahora - enCache.actualizadoEn <= TTL_CACHE_MONEDA_MS) {
      return {
        ...enCache.result,
        origen: 'CACHE',
      };
    }

    this.resetearContadorSiCambioDia();
    if (this.consultasHoy >= MAX_CONSULTAS_DIA) {
      return {
        permitir: true,
        motivo: `Límite diario de Gemini alcanzado (${this.consultasHoy}/${MAX_CONSULTAS_DIA}). Se continúa por reglas.`,
        origen: 'LIMITE_DIARIO',
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);

    try {
      this.consultasHoy += 1;

      const prompt = [
        `Eres un filtro de riesgo breve para un bot de trading spot en Binance.`,
        `Analiza la moneda ${simbolo} con estos datos técnicos actuales:`,
        `- Score Scanner: ${params.scoreScanner}/100`,
        `- Probabilidad TrendPredictor: ${params.probabilidadPct}%`,
        `- Regla: ${params.reglaFormada}`,
        `- Order Book Imbalance (OBI): ${params.obiPct.toFixed(1)}%`,
        `Responde ÚNICAMENTE en JSON válido con esta estructura exacta (sin markdown):`,
        `{"permitir": true, "sentimiento": "ALCISTA"|"NEUTRAL"|"BAJISTA"|"PELIGRO", "motivo": "máximo 15 palabras"}`,
        `Solo pon "permitir": false si detectas riesgo claro de pump&dump, baja liquidez engañosa o debilidad evidente.`,
      ].join('\n');

      const url = `https://generativelanguage.googleapis.com/v1beta/models/${MODELO_GEMINI}:generateContent?key=${apiKey}`;

      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: controller.signal,
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.2,
            maxOutputTokens: 120,
          },
        }),
      });

      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }

      const data = (await res.json()) as {
        candidates?: Array<{
          content?: { parts?: Array<{ text?: string }> };
        }>;
      };

      const rawText = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim() ?? '';
      if (!rawText) {
        throw new Error('Respuesta vacía de Gemini');
      }

      // Limpiar posibles bloques ```json ... ```
      const jsonClean = rawText.replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
      const parsed = JSON.parse(jsonClean) as {
        permitir?: boolean;
        sentimiento?: 'ALCISTA' | 'NEUTRAL' | 'BAJISTA' | 'PELIGRO';
        motivo?: string;
      };

      const resultado: GeminiVetoResult = {
        permitir: parsed.permitir !== false, // Ante duda, permite operar por reglas
        sentimiento: parsed.sentimiento ?? 'NEUTRAL',
        motivo: parsed.motivo ?? 'Evaluado sin objeciones.',
        origen: 'GEMINI',
      };

      this.cache.set(simbolo, { result: resultado, actualizadoEn: ahora });
      return resultado;
    } catch (err) {
      return {
        permitir: true,
        motivo: `Gemini no respondió (${err instanceof Error ? err.message : 'timeout'}). Se ignora y continúa por reglas.`,
        origen: 'FALLBACK_ERROR',
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

export const geminiCoinAdvisor = new GeminiCoinAdvisor();