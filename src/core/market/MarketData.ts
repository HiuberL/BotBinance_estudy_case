import { ENV } from '../config/env';
import { SnapshotMercado, Timeframe, VelaOHLCV } from '../types';

const BINANCE_VISION_URL = ENV.BINANCE_VISION_API_URL;
const BINANCE_WS_URL = ENV.BINANCE_WS_URL;
const BINANCE_TESTNET_WS_URL = ENV.BINANCE_TESTNET_WS_URL;

// Respaldo si falla la consulta dinámica a Binance
export const UNIVERSO_BASE_USDT = [
  'BTCUSDT',
  'ETHUSDT',
  'SOLUSDT',
  'BNBUSDT',
  'XRPUSDT',
  'ADAUSDT',
  'DOGEUSDT',
  'AVAXUSDT',
  'DOTUSDT',
  'LINKUSDT',
  'LTCUSDT',
  'TRXUSDT',
  'TONUSDT',
  'SUIUSDT',
  'NEARUSDT',
  'ZECUSDT',
  'ARBUSDT',
  'OPUSDT',
  'ATOMUSDT',
  'FILUSDT',
  'UNIUSDT',
  'AAVEUSDT',
];

interface BinanceTicker24hr {
  symbol: string;
  lastPrice: string;
  bidPrice: string;
  askPrice: string;
  quoteVolume: string;
  priceChangePercent: string;
}

interface PrecioCacheEntry {
  precio: number;
  actualizadoEn: number;
}

interface SnapshotsCacheEntry {
  data: SnapshotMercado[];
  actualizadoEn: number;
}

interface VelasCacheEntry {
  data: VelaOHLCV[];
  actualizadoEn: number;
}

export class MarketDataService {
  private preciosStream = new Map<string, PrecioCacheEntry>();
  private preciosRestCache = new Map<string, PrecioCacheEntry>();
  private snapshotsCache = new Map<string, SnapshotsCacheEntry>();
  private velasCache = new Map<string, VelasCacheEntry>();
  private topParesCache: { data: string[]; actualizadoEn: number } | null = null;
  private restEnfriadoHasta = 0;

  private simbolosSuscritos = new Set<string>();
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private closedByUser = false;
  private useTestnetStream = Boolean(ENV.BINANCE_TESTNET_ENABLED);

  private getStreamBaseUrl(useTestnet: boolean): string {
    return useTestnet ? BINANCE_TESTNET_WS_URL : BINANCE_WS_URL;
  }

  private getRestBaseUrl(useTestnet: boolean): string {
    return (useTestnet ? ENV.BINANCE_TESTNET_API_URL : BINANCE_VISION_URL).replace(/\/+$/, '');
  }

  /**
   * Reinicia el stream con el modo especificado (TESTNET o LIVE)
   */
  reiniciarStream(modo: 'TESTNET' | 'LIVE'): void {
    this.useTestnetStream = modo === 'TESTNET';
    this.conectarStream();
  }

  private registrarEnfriamientoRest(res?: Response): void {
    const retryAfterHeader = res?.headers.get('retry-after');
    const retryAfterSeg = retryAfterHeader ? Number.parseInt(retryAfterHeader, 10) : NaN;
    const esperaMs =
      Number.isFinite(retryAfterSeg) && retryAfterSeg > 0
        ? Math.min(retryAfterSeg * 1000, 120_000)
        : 30_000;
    this.restEnfriadoHasta = Math.max(this.restEnfriadoHasta, Date.now() + esperaMs);
  }

  private estaRestEnfriado(): boolean {
    return Date.now() < this.restEnfriadoHasta;
  }

  /**
   * Suscribe símbolos al stream WebSocket de precios en tiempo real
   * (soporta tanto ambiente real como Testnet).
   */
  suscribirPrecios(simbolos: string[], useTestnet = this.useTestnetStream): void {
    const limpios = simbolos
      .map((s) => s.trim().toUpperCase())
      .filter((s) => s.length > 0);

    if (limpios.length === 0) return;

    const cambioModo = useTestnet !== this.useTestnetStream;
    this.useTestnetStream = useTestnet;

    let huboNuevo = false;
    for (const sym of limpios) {
      if (!this.simbolosSuscritos.has(sym)) {
        this.simbolosSuscritos.add(sym);
        huboNuevo = true;
      }
    }

    if (huboNuevo || cambioModo || !this.ws || this.ws.readyState === WebSocket.CLOSED) {
      this.conectarStream();
    }
  }

  private conectarStream(): void {
    if (this.closedByUser || this.simbolosSuscritos.size === 0) return;

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.close();
      } catch {
        // Ignorar cierre previo
      }
      this.ws = null;
    }

    const streams = Array.from(this.simbolosSuscritos)
      .map((sym) => `${sym.toLowerCase()}@miniTicker`)
      .join('/');

    const baseUrl = this.getStreamBaseUrl(this.useTestnetStream).replace(/\/ws\/?$/, '');
    const url = `${baseUrl}/stream?streams=${streams}`;

    const socket = new WebSocket(url);
    this.ws = socket;

    socket.onmessage = (event) => {
      try {
        const raw = typeof event.data === 'string' ? event.data : String(event.data);
        const parsed = JSON.parse(raw) as {
          data?: { s?: string; c?: string };
          s?: string;
          c?: string;
        };
        const payload = parsed.data ?? parsed;
        const symbol = payload.s?.toUpperCase();
        const closePrice = payload.c ? Number.parseFloat(payload.c) : NaN;

        if (symbol && Number.isFinite(closePrice)) {
          this.preciosStream.set(symbol, {
            precio: closePrice,
            actualizadoEn: Date.now(),
          });
        }
      } catch {
        // Ignorar mensajes no JSON
      }
    };

    socket.onclose = () => {
      this.ws = null;
      if (!this.closedByUser) {
        this.reconnectTimer = setTimeout(() => this.conectarStream(), 3000);
      }
    };

    socket.onerror = () => {
      try {
        socket.close();
      } catch {
        // Ignorar
      }
    };
  }

  /**
   * Obtiene el precio actual priorizando el stream en memoria;
   * si aún no hay dato fresco (< 15s), usa caché REST o consulta el endpoint REST correspondiente.
   */
  async obtenerPrecioActual(
    simbolo: string,
    options?: { useTestnet?: boolean; ttlMs?: number }
  ): Promise<number> {
    const cleanSymbol = simbolo.trim().toUpperCase();
    const ttlMs = options?.ttlMs ?? 20_000;
    const useTestnet = options?.useTestnet ?? this.useTestnetStream;

    this.suscribirPrecios([cleanSymbol], useTestnet);

    const ahora = Date.now();
    const desdeStream = this.preciosStream.get(cleanSymbol);
    if (desdeStream && ahora - desdeStream.actualizadoEn <= 15_000) {
      return desdeStream.precio;
    }

    const desdeCacheRest = this.preciosRestCache.get(cleanSymbol);
    if (desdeCacheRest && ahora - desdeCacheRest.actualizadoEn <= ttlMs) {
      return desdeCacheRest.precio;
    }

    if (this.estaRestEnfriado()) {
      if (desdeCacheRest) return desdeCacheRest.precio;
      if (desdeStream) return desdeStream.precio;
    }

    const baseUrl = this.getRestBaseUrl(useTestnet);
    try {
      const res = await fetch(`${baseUrl}/api/v3/ticker/price?symbol=${cleanSymbol}`, {
        cache: 'no-store',
      });

      if (!res.ok) {
        if (res.status === 429 || res.status === 418) {
          this.registrarEnfriamientoRest(res);
        }
        if (desdeCacheRest) return desdeCacheRest.precio;
        if (desdeStream) return desdeStream.precio;
        throw new Error(`Error consultando precio de ${cleanSymbol} en Binance: HTTP ${res.status}`);
      }

      const data = (await res.json()) as { price: string };
      const precio = parseFloat(data.price);
      if (Number.isFinite(precio)) {
        this.preciosRestCache.set(cleanSymbol, { precio, actualizadoEn: ahora });
      }
      return precio;
    } catch (err) {
      if (desdeCacheRest) return desdeCacheRest.precio;
      if (desdeStream) return desdeStream.precio;
      throw err;
    }
  }

  /**
   * Obtiene velas históricas OHLCV desde Binance con caché corta para reducir weight
   */
  async obtenerVelas(
    simbolo: string,
    interval: Timeframe = '1h',
    limit = 220,
    options?: { useTestnet?: boolean; ttlMs?: number }
  ): Promise<VelaOHLCV[]> {
    const cleanSymbol = simbolo.trim().toUpperCase();
    const useTestnet = options?.useTestnet ?? this.useTestnetStream;
    const ttlMs = options?.ttlMs ?? 60_000;
    const cacheKey = `${useTestnet ? 'TESTNET' : 'VISION'}:${cleanSymbol}:${interval}:${limit}`;
    const ahora = Date.now();

    const cached = this.velasCache.get(cacheKey);
    if (cached && ahora - cached.actualizadoEn <= ttlMs) {
      return cached.data;
    }

    if (this.estaRestEnfriado() && cached) {
      return cached.data;
    }

    const baseUrl = this.getRestBaseUrl(useTestnet);
    const url = `${baseUrl}/api/v3/klines?symbol=${cleanSymbol}&interval=${interval}&limit=${limit}`;

    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) {
      if (res.status === 429 || res.status === 418) {
        this.registrarEnfriamientoRest(res);
      }
      if (cached) {
        return cached.data;
      }
      throw new Error(`Error consultando velas de ${cleanSymbol} en Binance: HTTP ${res.status}`);
    }

    const raw = (await res.json()) as (string | number)[][];

    const velas = raw.map((k) => ({
      openTime: Number(k[0]),
      open: parseFloat(String(k[1])),
      high: parseFloat(String(k[2])),
      low: parseFloat(String(k[3])),
      close: parseFloat(String(k[4])),
      volume: parseFloat(String(k[5])),
      closeTime: Number(k[6]),
    }));

    this.velasCache.set(cacheKey, { data: velas, actualizadoEn: ahora });
    return velas;
  }

  /**
   * Trae dinámicamente los pares USDT con mayor subida y volumen en Binance
   * (sin depender de una lista quemada), con caché para evitar llamadas repetidas.
   */
  async obtenerTopParesDinamicos(limite = 25, ttlMs = 120_000): Promise<string[]> {
    const ahora = Date.now();
    if (this.topParesCache && ahora - this.topParesCache.actualizadoEn <= ttlMs) {
      return this.topParesCache.data.slice(0, limite);
    }

    if (this.estaRestEnfriado()) {
      return this.topParesCache ? this.topParesCache.data.slice(0, limite) : UNIVERSO_BASE_USDT;
    }

    try {
      const res = await fetch(`${BINANCE_VISION_URL}/api/v3/ticker/24hr`, {
        cache: 'no-store',
      });
      if (!res.ok) {
        if (res.status === 429 || res.status === 418) {
          this.registrarEnfriamientoRest(res);
        }
        return this.topParesCache ? this.topParesCache.data.slice(0, limite) : UNIVERSO_BASE_USDT;
      }

      const all = (await res.json()) as BinanceTicker24hr[];

      const pares = all
        .filter(
          (t) =>
            t.symbol.endsWith('USDT') &&
            !t.symbol.endsWith('UPUSDT') &&
            !t.symbol.endsWith('DOWNUSDT') &&
            !['USDCUSDT', 'FDUSDUSDT', 'TUSDUSDT', 'USDPUSDT', 'DAIUSDT'].includes(t.symbol) &&
            parseFloat(t.quoteVolume) > 5_000_000
        )
        .sort((a, b) => parseFloat(b.priceChangePercent) - parseFloat(a.priceChangePercent))
        .slice(0, limite)
        .map((t) => t.symbol);

      this.topParesCache = { data: pares, actualizadoEn: ahora };
      return pares;
    } catch {
      return this.topParesCache ? this.topParesCache.data.slice(0, limite) : UNIVERSO_BASE_USDT;
    }
  }

  /**
   * Obtiene snapshot completo en vivo (precio, spread, volumen 24h y cambio 24h)
   * soportando Testnet o visión/mercado según corresponda y con caché corta.
   */
  async obtenerSnapshotsMercado(
    simbolos: string[] = UNIVERSO_BASE_USDT,
    options?: { useTestnet?: boolean; ttlMs?: number }
  ): Promise<SnapshotMercado[]> {
    const useTestnet = options?.useTestnet ?? this.useTestnetStream;
    const ttlMs = options?.ttlMs ?? 30_000;
    const unicos = Array.from(new Set(simbolos.map((s) => s.trim().toUpperCase())));
    const cacheKey = `${useTestnet ? 'TESTNET' : 'VISION'}:${unicos.slice().sort().join(',')}`;
    const ahora = Date.now();

    const cached = this.snapshotsCache.get(cacheKey);
    if (cached && ahora - cached.actualizadoEn <= ttlMs) {
      return cached.data;
    }

    if (this.estaRestEnfriado() && cached) {
      return cached.data;
    }

    const baseUrl = this.getRestBaseUrl(useTestnet);
    const simbolosQuery = encodeURIComponent(JSON.stringify(unicos));

    const tickerRes = await fetch(
      `${baseUrl}/api/v3/ticker/24hr?symbols=${simbolosQuery}`,
      { cache: 'no-store' }
    );

    if (!tickerRes.ok) {
      if (tickerRes.status === 429 || tickerRes.status === 418) {
        this.registrarEnfriamientoRest(tickerRes);
      }
      if (cached) {
        return cached.data;
      }
      throw new Error(`Error consultando tickers 24h en Binance: HTTP ${tickerRes.status}`);
    }

    const tickers = (await tickerRes.json()) as BinanceTicker24hr[];

    const snapshots = tickers.map((t) => {
      const baseAsset = t.symbol.replace(/USDT$/, '');
      const bidPrice = parseFloat(t.bidPrice);
      const askPrice = parseFloat(t.askPrice);
      const spreadPct = askPrice > 0 ? ((askPrice - bidPrice) / askPrice) * 100 : 0;

      return {
        simbolo: t.symbol,
        baseAsset,
        precioActual: parseFloat(t.lastPrice),
        bidPrice,
        askPrice,
        spreadPct: Number(spreadPct.toFixed(4)),
        volumen24hUsd: parseFloat(t.quoteVolume),
        cambio24hPct: parseFloat(t.priceChangePercent),
        marketCapUsd: null,
        timestamp: ahora,
      };
    });

    this.snapshotsCache.set(cacheKey, { data: snapshots, actualizadoEn: ahora });
    return snapshots;
  }

  cerrarStream(): void {
    this.closedByUser = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}

export const marketData = new MarketDataService();