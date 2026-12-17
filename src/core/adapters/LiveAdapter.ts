import ccxt, { type Exchange } from 'ccxt';
import { PrismaClient, ModoTrading } from '@prisma/client';
import Decimal from 'decimal.js';
import { ENV } from '../config/env';
import { OrdenRequest, OrdenResult, SaldoActivo, TradingAdapter } from '../types';

const prisma = new PrismaClient();

type BalanceEntry = {
  free?: number | string;
  used?: number | string;
  total?: number | string;
};

type BalanceMap = Record<string, BalanceEntry | unknown>;

export class LiveAdapter implements TradingAdapter {
  readonly modo: ModoTrading = 'LIVE';
  private exchangesByMode = new Map<boolean, Exchange>();
  private marketsLoadedByMode = new Map<boolean, number>();
  private balanceCacheByMode = new Map<boolean, { balance: BalanceMap; actualizadoEn: number }>();
  private readonly ttlBalanceMs = 10_000;
  private readonly ttlMarketsMs = 10 * 60 * 1000;
  private readonly margenEjecucionPct = new Decimal('0.0015'); // 0.15%

  private getCredentials(useTestnet: boolean): { apiKey: string; secret: string } {
    if (useTestnet) {
      return {
        apiKey: ENV.BINANCE_API_KEY_TESTNET || ENV.BINANCE_API_KEY,
        secret: ENV.BINANCE_API_SECRET_TESTNET || ENV.BINANCE_API_SECRET,
      };
    }

    return {
      apiKey: ENV.BINANCE_API_KEY,
      secret: ENV.BINANCE_API_SECRET,
    };
  }

  private getExchange(useTestnet: boolean): Exchange {
    const existing = this.exchangesByMode.get(useTestnet);
    if (existing) {
      return existing;
    }

    const { apiKey, secret } = this.getCredentials(useTestnet);

    const exchange = new ccxt.binance({
      apiKey,
      secret,
      enableRateLimit: true,
      options: {
        defaultType: 'spot', // SOLO Spot (sin futuros ni apalancamiento)
      },
    });

    if (useTestnet) {
      exchange.setSandboxMode(true);
    }

    this.exchangesByMode.set(useTestnet, exchange);
    return exchange;
  }

  private async ensureMarketsLoaded(exchange: Exchange, useTestnet: boolean): Promise<void> {
    const ahora = Date.now();
    const loadedAt = this.marketsLoadedByMode.get(useTestnet) ?? 0;
    if (ahora - loadedAt <= this.ttlMarketsMs) {
      return;
    }
    await exchange.loadMarkets();
    this.marketsLoadedByMode.set(useTestnet, Date.now());
  }

  private async getCachedBalance(exchange: Exchange, useTestnet: boolean): Promise<BalanceMap> {
    const ahora = Date.now();
    const cached = this.balanceCacheByMode.get(useTestnet);
    if (cached && ahora - cached.actualizadoEn <= this.ttlBalanceMs) {
      return cached.balance;
    }

    const balance = (await exchange.fetchBalance()) as unknown as BalanceMap;
    this.balanceCacheByMode.set(useTestnet, { balance, actualizadoEn: ahora });
    return balance;
  }

  private invalidarCacheBalance(useTestnet?: boolean): void {
    if (useTestnet === undefined) {
      this.balanceCacheByMode.clear();
      return;
    }
    this.balanceCacheByMode.delete(useTestnet);
  }

  /**
   * Reinicia el exchange con el modo especificado (TESTNET o LIVE)
   */
  reiniciarExchange(modo: 'TESTNET' | 'LIVE'): void {
    const useTestnet = modo === 'TESTNET';
    this.exchangesByMode.clear();
    this.marketsLoadedByMode.clear();
    this.balanceCacheByMode.clear();
  }

  private async resolveUseTestnet(botId?: string): Promise<boolean> {
    if (!botId) {
      return Boolean(ENV.BINANCE_TESTNET_ENABLED);
    }

    const config = await prisma.botConfig.findUnique({
      where: { id: botId },
      select: { binance_testnet: true },
    });

    return config ? Boolean(config.binance_testnet) : Boolean(ENV.BINANCE_TESTNET_ENABLED);
  }

  private toCcxtSymbol(simbolo: string): string {
    const clean = simbolo.toUpperCase();
    if (clean.includes('/')) return clean;
    return clean.replace(/USDT$/, '/USDT');
  }

  async obtenerSaldo(botId: string, activo: string): Promise<SaldoActivo> {
    const useTestnet = await this.resolveUseTestnet(botId);
    const exchange = this.getExchange(useTestnet);
    const balance = await this.getCachedBalance(exchange, useTestnet);
    const sym = activo.toUpperCase();
    const entry = balance[sym] as BalanceEntry | undefined;
    const disponible = Number(entry?.free ?? 0);

    const reg = await prisma.botPortafolioVirtual.findUnique({
      where: { bot_id_activo: { bot_id: botId, activo: sym } },
    });

    return {
      activo: sym,
      disponible,
      costoPromedioEntrada: Number(reg?.costo_promedio_entrada ?? 0),
      maxPrecioAlcanzado: Number(reg?.max_precio_alcanzado ?? 0),
    };
  }

  async obtenerTodosLosSaldos(botId: string): Promise<SaldoActivo[]> {
    const useTestnet = await this.resolveUseTestnet(botId);
    const exchange = this.getExchange(useTestnet);
    const balance = await this.getCachedBalance(exchange, useTestnet);
    const activosLocales = await prisma.botPortafolioVirtual.findMany({
      where: { bot_id: botId },
    });
    const mapaLocal = new Map(activosLocales.map((a) => [a.activo, a]));

    const resultado: SaldoActivo[] = [];
    for (const [activo, info] of Object.entries(balance)) {
      if (
        typeof info === 'object' &&
        info !== null &&
        'free' in info &&
        Number((info as BalanceEntry).free) > 0
      ) {
        const local = mapaLocal.get(activo);
        resultado.push({
          activo,
          disponible: Number((info as BalanceEntry).free),
          costoPromedioEntrada: Number(local?.costo_promedio_entrada ?? 0),
          maxPrecioAlcanzado: Number(local?.max_precio_alcanzado ?? 0),
        });
      }
    }

    return resultado;
  }

  async verificarOrdenPorClientId(
    clientOrderId: string,
    simbolo: string
  ): Promise<OrdenResult | null> {
    const ordenLocal = await prisma.botOrden.findUnique({
      where: { client_order_id: clientOrderId },
      select: { bot_id: true },
    });
    const useTestnet = await this.resolveUseTestnet(ordenLocal?.bot_id);
    const exchange = this.getExchange(useTestnet);
    const ccxtSymbol = this.toCcxtSymbol(simbolo);

    try {
      await this.ensureMarketsLoaded(exchange, useTestnet);
      const orden = await exchange.fetchOrder(undefined as unknown as string, ccxtSymbol, {
        origClientOrderId: clientOrderId,
      });

      const filled = Number(orden.filled ?? 0);
      const price = Number(orden.average ?? orden.price ?? 0);
      const cost = Number(orden.cost ?? filled * price);
      const fee = Number(orden.fee?.cost ?? 0);

      return {
        ok: orden.status === 'closed',
        estado:
          orden.status === 'closed'
            ? 'EJECUTADA'
            : orden.status === 'canceled'
            ? 'CANCELADA'
            : 'ENVIANDO',
        exchangeOrderId: String(orden.id),
        precioEjecucion: price,
        cantidad: filled,
        totalUsdt: cost,
        comisionUsdt: fee,
      };
    } catch {
      return null;
    }
  }

  async ejecutarOrden(req: OrdenRequest): Promise<OrdenResult> {
    const useTestnet = await this.resolveUseTestnet(req.botId);
    const { apiKey, secret } = this.getCredentials(useTestnet);

    if (!apiKey || !secret) {
      return {
        ok: false,
        estado: 'ERROR',
        precioEjecucion: 0,
        cantidad: 0,
        totalUsdt: 0,
        comisionUsdt: 0,
        error: useTestnet
          ? 'Faltan BINANCE_API_KEY_TESTNET / BINANCE_API_SECRET_TESTNET en el archivo .env'
          : 'Faltan BINANCE_API_KEY / BINANCE_API_SECRET en el archivo .env',
      };
    }

    // 1. Verificar si ya existe para evitar duplicados (Crash Recovery)
    const existente = await this.verificarOrdenPorClientId(req.clientOrderId, req.simbolo);
    if (existente && existente.estado !== 'ERROR') return existente;

    const exchange = this.getExchange(useTestnet);
    const ccxtSymbol = this.toCcxtSymbol(req.simbolo);
    const baseAsset = req.simbolo.replace(/USDT$/, '').toUpperCase();

    // 2. Registrar intención en BD en estado ENVIANDO antes de llamar a Binance
    const registroBD = await prisma.botOrden.upsert({
      where: { client_order_id: req.clientOrderId },
      update: {},
      create: {
        bot_id: req.botId,
        client_order_id: req.clientOrderId,
        simbolo: req.simbolo,
        modo: 'LIVE',
        lado: req.lado,
        estado: 'ENVIANDO',
        precio_ejecucion: req.precioReferencia,
        cantidad: req.cantidad ?? 0,
        total_usdt: req.montoUsdt ?? 0,
        comision_usdt: 0,
        motivo_senal: req.motivoSenal,
      },
    });

    try {
      await this.ensureMarketsLoaded(exchange, useTestnet);
      const market = exchange.market(ccxtSymbol);

      const precioRef = new Decimal(req.precioReferencia);
      // Margen de 0.15% aplicado como colchón de precio/slippage para cálculo de tamaño de orden
      const factorMargen =
        req.lado === 'BUY'
          ? new Decimal(1).plus(this.margenEjecucionPct)
          : new Decimal(1).minus(this.margenEjecucionPct);
      const precioConMargen = precioRef.mul(factorMargen).toNumber();

      const cantidadRaw =
        req.lado === 'BUY'
          ? new Decimal(req.montoUsdt ?? 0).div(precioConMargen).toNumber()
          : Number(req.cantidad ?? 0);
      const cantidadAjustada = Number(exchange.amountToPrecision(ccxtSymbol, cantidadRaw));

      if (cantidadAjustada <= 0) {
        throw new Error(`Cantidad inválida para ${market.symbol}`);
      }

      // Ejecución MARKET para evitar órdenes limit colgadas si el precio se mueve rápido
      const order = await exchange.createOrder(
        ccxtSymbol,
        'market',
        req.lado.toLowerCase() as 'buy' | 'sell',
        cantidadAjustada,
        undefined,
        { newClientOrderId: req.clientOrderId }
      );

      this.invalidarCacheBalance(useTestnet);

      const precioExec = Number(order.average ?? order.price ?? precioConMargen);
      const cantExec = Number(order.filled ?? cantidadAjustada);
      const totalUsdt = Number(order.cost ?? precioExec * cantExec);
      const comision = Number(order.fee?.cost ?? totalUsdt * 0.001);

      let pnlRealizado: number | undefined;
      if (req.lado === 'BUY') {
        await prisma.botPortafolioVirtual.upsert({
          where: { bot_id_activo: { bot_id: req.botId, activo: baseAsset } },
          create: {
            bot_id: req.botId,
            activo: baseAsset,
            saldo_disponible: cantExec,
            costo_promedio_entrada: precioExec,
            max_precio_alcanzado: precioExec,
          },
          update: {
            saldo_disponible: cantExec,
            costo_promedio_entrada: precioExec,
            max_precio_alcanzado: precioExec,
          },
        });
      } else {
        const prev = await prisma.botPortafolioVirtual.findUnique({
          where: { bot_id_activo: { bot_id: req.botId, activo: baseAsset } },
        });
        const costoBase = Number(prev?.costo_promedio_entrada ?? 0) * cantExec;
        pnlRealizado = Number((totalUsdt - comision - costoBase).toFixed(2));

        const saldoPrevio = new Decimal(prev?.saldo_disponible ?? cantExec);
        const restante = Decimal.max(0, saldoPrevio.minus(cantExec)).toNumber();

        if (prev) {
          await prisma.botPortafolioVirtual.update({
            where: { bot_id_activo: { bot_id: req.botId, activo: baseAsset } },
            data: {
              saldo_disponible: restante,
              ...(restante <= 0
                ? { costo_promedio_entrada: 0, max_precio_alcanzado: 0 }
                : {}),
            },
          });
        }
      }

      await prisma.botOrden.update({
        where: { id: registroBD.id },
        data: {
          exchange_order_id: String(order.id),
          estado: order.status === 'closed' || order.status === 'filled' ? 'EJECUTADA' : 'ENVIANDO',
          precio_ejecucion: precioExec,
          cantidad: cantExec,
          total_usdt: totalUsdt,
          comision_usdt: comision,
          ...(pnlRealizado !== undefined ? { pnl_realizado: pnlRealizado } : {}),
        },
      });

      return {
        ok: true,
        estado: order.status === 'closed' || order.status === 'filled' ? 'EJECUTADA' : 'ENVIANDO',
        exchangeOrderId: String(order.id),
        precioEjecucion: precioExec,
        cantidad: cantExec,
        totalUsdt,
        comisionUsdt: comision,
        pnlRealizado,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Error ejecutando orden en Binance';
      await prisma.botOrden.update({
        where: { id: registroBD.id },
        data: { estado: 'ERROR', motivo_senal: `${req.motivoSenal} | ERR: ${msg}` },
      });

      return {
        ok: false,
        estado: 'ERROR',
        precioEjecucion: req.precioReferencia,
        cantidad: 0,
        totalUsdt: 0,
        comisionUsdt: 0,
        error: msg,
      };
    }
  }
}

export const liveAdapter = new LiveAdapter();