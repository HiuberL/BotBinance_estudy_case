import crypto from 'crypto';
import { ENV } from '../config/env';

export interface BinanceBalanceItem {
  asset: string;
  free: number;
  locked: number;
  total: number;
}

export interface BinanceFill {
  price: string;
  qty: string;
  commission: string;
  commissionAsset: string;
}

export interface BinanceOrderResponse {
  symbol: string;
  orderId: number;
  clientOrderId: string;
  status: string;
  executedQty: string;
  cummulativeQuoteQty: string;
  fills?: BinanceFill[];
}

interface SymbolFilter {
  filterType: string;
  stepSize?: string;
  minQty?: string;
  minNotional?: string;
}

export interface BinanceOpenOrderItem {
  symbol: string;
  orderId: number;
  clientOrderId: string;
  side: string;
  type: string;
  status: string;
  price: string;
  origQty: string;
  executedQty: string;
  time: number;
}

interface CacheEntry<T> {
  data: T;
  actualizadoEn: number;
}

export class BinanceOrderClient {
  private exchangeInfoCache: {
    baseUrl: string;
    loadedAt: number;
    symbols: Map<string, { stepSize: number; minQty: number; minNotional: number }>;
  } | null = null;

  private cuentaCache = new Map<string, CacheEntry<BinanceBalanceItem[]>>();
  private openOrdersCache = new Map<string, CacheEntry<BinanceOrderResponse[]>>();
  private allOrdersCache = new Map<string, CacheEntry<BinanceOrderResponse[]>>();

  private readonly ttlCuentaMs = 15_000;
  private readonly ttlOpenOrdersMs = 20_000;
  private readonly ttlAllOrdersMs = 30_000;

  private getCredentials(useTestnet: boolean): {
    baseUrl: string;
    apiKey: string;
    apiSecret: string;
  } {
    if (useTestnet) {
      return {
        baseUrl: ENV.BINANCE_TESTNET_API_URL || 'https://testnet.binance.vision',
        apiKey: ENV.BINANCE_API_KEY_TESTNET || ENV.BINANCE_API_KEY || '',
        apiSecret: ENV.BINANCE_API_SECRET_TESTNET || ENV.BINANCE_API_SECRET || '',
      };
    }

    return {
      baseUrl: ENV.BINANCE_LIVE_API_URL || 'https://api.binance.com',
      apiKey: ENV.BINANCE_API_KEY || '',
      apiSecret: ENV.BINANCE_API_SECRET || '',
    };
  }

  private signQuery(queryString: string, secret: string): string {
    return crypto.createHmac('sha256', secret).update(queryString).digest('hex');
  }

  private floorToStep(value: number, step: number): number {
    if (!step || step <= 0) return Number(value.toFixed(8));
    const precision = Math.max(0, Math.round(-Math.log10(step)));
    const floored = Math.floor(value / step) * step;
    return Number(floored.toFixed(precision));
  }

  private async getSymbolRules(
    baseUrl: string,
    symbol: string
  ): Promise<{ stepSize: number; minQty: number; minNotional: number } | null> {
    const now = Date.now();
    if (
      !this.exchangeInfoCache ||
      this.exchangeInfoCache.baseUrl !== baseUrl ||
      now - this.exchangeInfoCache.loadedAt > 10 * 60 * 1000
    ) {
      const res = await fetch(`${baseUrl}/api/v3/exchangeInfo`, { cache: 'no-store' });
      if (!res.ok) return null;

      const json = (await res.json()) as {
        symbols: { symbol: string; filters: SymbolFilter[] }[];
      };

      const map = new Map<string, { stepSize: number; minQty: number; minNotional: number }>();
      for (const s of json.symbols) {
        const lot = s.filters.find((f) => f.filterType === 'LOT_SIZE');
        const notional = s.filters.find(
          (f) => f.filterType === 'NOTIONAL' || f.filterType === 'MIN_NOTIONAL'
        );
        map.set(s.symbol, {
          stepSize: lot?.stepSize ? parseFloat(lot.stepSize) : 0.00001,
          minQty: lot?.minQty ? parseFloat(lot.minQty) : 0,
          minNotional: notional?.minNotional ? parseFloat(notional.minNotional) : 5,
        });
      }

      this.exchangeInfoCache = { baseUrl, loadedAt: now, symbols: map };
    }

    return this.exchangeInfoCache.symbols.get(symbol) ?? null;
  }

  /**
   * Obtiene los balances reales de Binance Spot (Testnet o Live).
   * - useTestnet = true  -> https://testnet.binance.vision (BINANCE_API_KEY_TESTNET)
   * - useTestnet = false -> https://api.binance.com (BINANCE_API_KEY)
   */
  async obtenerCuentaBinance(useTestnet: boolean): Promise<BinanceBalanceItem[]> {
    const { baseUrl, apiKey, apiSecret } = this.getCredentials(useTestnet);
    if (!apiKey || !apiSecret) {
      return [];
    }

    const cacheKey = `${useTestnet ? 'TESTNET' : 'LIVE'}:${baseUrl}`;
    const ahora = Date.now();
    const cached = this.cuentaCache.get(cacheKey);
    if (cached && ahora - cached.actualizadoEn <= this.ttlCuentaMs) {
      return cached.data;
    }

    const queryParams = new URLSearchParams({
      timestamp: String(ahora),
      recvWindow: '5000',
    });

    const queryString = queryParams.toString();
    const signature = this.signQuery(queryString, apiSecret);
    const url = `${baseUrl}/api/v3/account?${queryString}&signature=${signature}`;

    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'X-MBX-APIKEY': apiKey,
      },
      cache: 'no-store',
    });

    if (!res.ok) {
      const text = await res.text();
      if (cached) {
        return cached.data;
      }
      throw new Error(`Binance Account Error (${res.status}): ${text}`);
    }

    const data = (await res.json()) as {
      balances: { asset: string; free: string; locked: string }[];
    };

    const balances = data.balances
      .map((b) => {
        const free = parseFloat(b.free);
        const locked = parseFloat(b.locked);
        return {
          asset: b.asset,
          free,
          locked,
          total: free + locked,
        };
      })
      .filter((b) => b.total > 0);

    this.cuentaCache.set(cacheKey, { data: balances, actualizadoEn: ahora });
    return balances;
  }

  async enviarOrdenMarket(params: {
    useTestnet: boolean;
    symbol: string;
    side: 'BUY' | 'SELL';
    clientOrderId: string;
    quantity?: number;
    quoteOrderQty?: number;
  }): Promise<BinanceOrderResponse> {
    const { baseUrl, apiKey, apiSecret } = this.getCredentials(params.useTestnet);
    if (!apiKey || !apiSecret) {
      throw new Error(
        `Faltan API Key / Secret en .env para ${params.useTestnet ? 'TESTNET' : 'LIVE'}.`
      );
    }

    const rules = await this.getSymbolRules(baseUrl, params.symbol);
    if (!rules) {
      throw new Error(`El par ${params.symbol} no está disponible en ${baseUrl}.`);
    }

    const safeClientOrderId = params.clientOrderId
      .replace(/[^a-zA-Z0-9-_]/g, '')
      .slice(0, 36);

    const queryParams = new URLSearchParams({
      symbol: params.symbol,
      side: params.side,
      type: 'MARKET',
      newClientOrderId: safeClientOrderId,
      timestamp: String(Date.now()),
      recvWindow: '5000',
    });

    if (params.side === 'BUY') {
      const minimoSeguro = Number((rules.minNotional * 1.3).toFixed(2)); // Ej: $5 * 1.3 = $6.50
      const quoteAmt = Math.max(Number((params.quoteOrderQty ?? 0).toFixed(2)), minimoSeguro);
      queryParams.set('quoteOrderQty', String(quoteAmt));
    } else {
      const rawQty = params.quantity ?? 0;
      const qtyAjustada = this.floorToStep(rawQty, rules.stepSize);
      if (qtyAjustada <= 0 || qtyAjustada < rules.minQty) {
        throw new Error(
          `Cantidad ${qtyAjustada} inválida o menor al mínimo (${rules.minQty}) para ${params.symbol}.`
        );
      }

      // Validar que la venta cumpla el minNotional usando el precio actual
      const tickerRes = await fetch(`${baseUrl}/api/v3/ticker/price?symbol=${params.symbol}`, {
        cache: 'no-store',
      });
      if (tickerRes.ok) {
        const tickerData = (await tickerRes.json()) as { price?: string };
        const precioActual = tickerData.price ? parseFloat(tickerData.price) : 0;
        const notionalVenta = qtyAjustada * precioActual;
        if (precioActual > 0 && notionalVenta < rules.minNotional) {
          throw new Error(
            `Venta de ${qtyAjustada} ${params.symbol} ($${notionalVenta.toFixed(2)}) menor al mínimo nocional de Binance ($${rules.minNotional}).`
          );
        }
      }

      queryParams.set('quantity', String(qtyAjustada));
    }

    const queryString = queryParams.toString();
    const signature = this.signQuery(queryString, apiSecret);
    const url = `${baseUrl}/api/v3/order?${queryString}&signature=${signature}`;

    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'X-MBX-APIKEY': apiKey,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      cache: 'no-store',
    });

    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Binance Order Error (${res.status}): ${text}`);
    }

    // Invalidar cachés de lectura tras ejecutar una orden
    this.cuentaCache.clear();
    this.openOrdersCache.clear();
    this.allOrdersCache.clear();

    return JSON.parse(text) as BinanceOrderResponse;
  }

  async consultarOrdenPorClientId(params: {
    useTestnet: boolean;
    symbol: string;
    origClientOrderId: string;
  }): Promise<BinanceOrderResponse | null> {
    const { baseUrl, apiKey, apiSecret } = this.getCredentials(params.useTestnet);
    if (!apiKey || !apiSecret) return null;

    const queryParams = new URLSearchParams({
      symbol: params.symbol,
      origClientOrderId: params.origClientOrderId,
      timestamp: String(Date.now()),
      recvWindow: '5000',
    });

    const queryString = queryParams.toString();
    const signature = this.signQuery(queryString, apiSecret);
    const res = await fetch(`${baseUrl}/api/v3/order?${queryString}&signature=${signature}`, {
      headers: { 'X-MBX-APIKEY': apiKey },
      cache: 'no-store',
    });

    if (!res.ok) return null;
    return (await res.json()) as BinanceOrderResponse;
  }

  async obtenerOrdenesAbiertas(
    useTestnet: boolean,
    symbol?: string
  ): Promise<BinanceOrderResponse[]> {
    const { baseUrl, apiKey, apiSecret } = this.getCredentials(useTestnet);
    if (!apiKey || !apiSecret) return [];

    const symClean = symbol ? symbol.trim().toUpperCase() : '';
    const cacheKey = `${useTestnet ? 'TESTNET' : 'LIVE'}:${symClean || 'ALL'}`;
    const ahora = Date.now();
    const cached = this.openOrdersCache.get(cacheKey);
    if (cached && ahora - cached.actualizadoEn <= this.ttlOpenOrdersMs) {
      return cached.data;
    }

    const queryParams = new URLSearchParams({
      timestamp: String(ahora),
      recvWindow: '5000',
    });

    if (symClean) {
      queryParams.set('symbol', symClean);
    }

    const queryString = queryParams.toString();
    const signature = this.signQuery(queryString, apiSecret);
    const url = `${baseUrl}/api/v3/openOrders?${queryString}&signature=${signature}`;

    const res = await fetch(url, {
      method: 'GET',
      headers: { 'X-MBX-APIKEY': apiKey },
      cache: 'no-store',
    });

    if (!res.ok) {
      const text = await res.text();
      if (cached) {
        return cached.data;
      }
      throw new Error(`Binance OpenOrders Error (${res.status}): ${text}`);
    }

    const data = (await res.json()) as BinanceOrderResponse[];
    this.openOrdersCache.set(cacheKey, { data, actualizadoEn: ahora });
    return data;
  }

  async obtenerHistorialOrdenes(
    useTestnet: boolean,
    symbol: string
  ): Promise<BinanceOrderResponse[]> {
    const { baseUrl, apiKey, apiSecret } = this.getCredentials(useTestnet);
    if (!apiKey || !apiSecret) return [];

    const symClean = symbol.trim().toUpperCase();
    const cacheKey = `${useTestnet ? 'TESTNET' : 'LIVE'}:${symClean}`;
    const ahora = Date.now();
    const cached = this.allOrdersCache.get(cacheKey);
    if (cached && ahora - cached.actualizadoEn <= this.ttlAllOrdersMs) {
      return cached.data;
    }

    const queryParams = new URLSearchParams({
      symbol: symClean,
      timestamp: String(ahora),
      recvWindow: '5000',
    });

    const queryString = queryParams.toString();
    const signature = this.signQuery(queryString, apiSecret);
    const url = `${baseUrl}/api/v3/allOrders?${queryString}&signature=${signature}`;

    const res = await fetch(url, {
      method: 'GET',
      headers: { 'X-MBX-APIKEY': apiKey },
      cache: 'no-store',
    });

    if (!res.ok) {
      const text = await res.text();
      if (cached) {
        return cached.data;
      }
      throw new Error(`Binance AllOrders Error (${res.status}): ${text}`);
    }

    const data = (await res.json()) as BinanceOrderResponse[];
    this.allOrdersCache.set(cacheKey, { data, actualizadoEn: ahora });
    return data;
  }
}

export const binanceOrderClient = new BinanceOrderClient();