import ccxt, { type Exchange } from 'ccxt';
import { PrismaClient, ModoTrading, EntornoPortafolio } from '@prisma/client';
import Decimal from 'decimal.js';
import { ENV } from '../config/env';
import { OrdenRequest, OrdenResult, SaldoActivo, TradingAdapter } from '../types';

const prisma = new PrismaClient();
const POLVO_MINIMO_ACTIVO = new Decimal('1e-8');

type BalanceEntry = {
  free?: number | string;
  used?: number | string;
  total?: number | string;
};

type BalanceMap = Record<string, BalanceEntry | unknown>;

export class LiveAdapter implements TradingAdapter {
  readonly modo: ModoTrading = 'LIVE';
  private exchange: Exchange | null = null;
  private marketsLoadedAt = 0;
  private balanceCache: { balance: BalanceMap; actualizadoEn: number } | null = null;
  private readonly ttlBalanceMs = 10_000;
  private readonly ttlMarketsMs = 10 * 60 * 1000;
  private readonly margenEjecucionPct = new Decimal('0.0015');
  private readonly entornoMainnet: EntornoPortafolio = 'MAINNET';

  private getCredentials(): { apiKey: string; secret: string } {
    return {
      apiKey: ENV.BINANCE_API_KEY,
      secret: ENV.BINANCE_API_SECRET,
    };
  }

  private getExchange(): Exchange {
    if (this.exchange) return this.exchange;

    const { apiKey, secret } = this.getCredentials();
    this.exchange = new ccxt.binance({
      apiKey,
      secret,
      enableRateLimit: true,
      options: { defaultType: 'spot' },
    });

    return this.exchange;
  }

  private async ensureMarketsLoaded(exchange: Exchange): Promise<void> {
    const ahora = Date.now();
    if (ahora - this.marketsLoadedAt <= this.ttlMarketsMs) return;
    await exchange.loadMarkets();
    this.marketsLoadedAt = Date.now();
  }

  private async getCachedBalance(exchange: Exchange): Promise<BalanceMap> {
    const ahora = Date.now();
    if (this.balanceCache && ahora - this.balanceCache.actualizadoEn <= this.ttlBalanceMs) {
      return this.balanceCache.balance;
    }
    const balance = (await exchange.fetchBalance()) as unknown as BalanceMap;
    this.balanceCache = { balance, actualizadoEn: ahora };
    return balance;
  }

  private invalidarCacheBalance(): void {
    this.balanceCache = null;
  }

  reiniciarExchange(_modo?: 'TESTNET' | 'LIVE'): void {
    this.exchange = null;
    this.marketsLoadedAt = 0;
    this.balanceCache = null;
  }

  private toCcxtSymbol(simbolo: string): string {
    const clean = simbolo.toUpperCase();
    if (clean.includes('/')) return clean;
    return clean.replace(/USDT$/, '/USDT');
  }

  async obtenerSaldo(botId: string, activo: string): Promise<SaldoActivo> {
    const exchange = this.getExchange();
    const balance = await this.getCachedBalance(exchange);
    const sym = activo.toUpperCase();
    const entry = balance[sym] as BalanceEntry | undefined;
    const disponible = Number(entry?.free ?? 0);

    const reg = await prisma.botPortafolioVirtual.findUnique({
      where: {
        bot_id_activo_entorno: {
          bot_id: botId,
          activo: sym,
          entorno: this.entornoMainnet,
        },
      },
    });

    return {
      activo: sym,
      disponible: Number.isFinite(disponible) ? disponible : 0,
      costoPromedioEntrada: Number(reg?.costo_promedio_entrada ?? 0),
      maxPrecioAlcanzado: Number(reg?.max_precio_alcanzado ?? 0),
    };
  }

  async obtenerTodosLosSaldos(botId: string): Promise<SaldoActivo[]> {
    const exchange = this.getExchange();
    const balance = await this.getCachedBalance(exchange);

    const activosLocales = await prisma.botPortafolioVirtual.findMany({
      where: { bot_id: botId, entorno: this.entornoMainnet },
    });

    const resultado: SaldoActivo[] = [];

    const usdtEntry = balance['USDT'] as BalanceEntry | undefined;
    const usdtFree = Number(usdtEntry?.free ?? 0);
    if (Number.isFinite(usdtFree) && usdtFree > 0) {
      resultado.push({
        activo: 'USDT',
        disponible: usdtFree,
        costoPromedioEntrada: 0,
        maxPrecioAlcanzado: 0,
      });
    }

    for (const local of activosLocales) {
      const sym = local.activo.toUpperCase();
      if (sym === 'USDT') continue;

      const saldoLocal = Number(local.saldo_disponible ?? 0);
      if (saldoLocal <= 0) continue;

      const info = balance[sym] as BalanceEntry | undefined;
      const freeExchange = Number(info?.free ?? 0);
      if (!Number.isFinite(freeExchange) || freeExchange <= 0) continue;

      const disponibleEfectivo = Math.min(freeExchange, saldoLocal);
      if (disponibleEfectivo <= 0) continue;

      resultado.push({
        activo: sym,
        disponible: disponibleEfectivo,
        costoPromedioEntrada: Number(local.costo_promedio_entrada ?? 0),
        maxPrecioAlcanzado: Number(local.max_precio_alcanzado ?? 0),
      });
    }

    return resultado;
  }

  async verificarOrdenPorClientId(
    clientOrderId: string,
    simbolo: string
  ): Promise<OrdenResult | null> {
    const exchange = this.getExchange();
    const ccxtSymbol = this.toCcxtSymbol(simbolo);

    try {
      await this.ensureMarketsLoaded(exchange);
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
    const { apiKey, secret } = this.getCredentials();

    if (!apiKey || !secret) {
      return {
        ok: false,
        estado: 'ERROR',
        precioEjecucion: 0,
        cantidad: 0,
        totalUsdt: 0,
        comisionUsdt: 0,
        error: 'Faltan BINANCE_API_KEY / BINANCE_API_SECRET en el archivo .env',
      };
    }

    const existente = await this.verificarOrdenPorClientId(req.clientOrderId, req.simbolo);
    if (existente && existente.estado !== 'ERROR') return existente;

    const exchange = this.getExchange();
    const ccxtSymbol = this.toCcxtSymbol(req.simbolo);
    const baseAsset = req.simbolo.replace(/USDT$/, '').toUpperCase();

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
      await this.ensureMarketsLoaded(exchange);
      const market = exchange.market(ccxtSymbol);

      const precioRef = new Decimal(req.precioReferencia);
      if (!precioRef.isFinite() || precioRef.lte(0)) {
        throw new Error(`Precio de referencia inválido para ${market.symbol}`);
      }

      const factorMargen =
        req.lado === 'BUY'
          ? new Decimal(1).plus(this.margenEjecucionPct)
          : new Decimal(1).minus(this.margenEjecucionPct);
      const precioConMargen = precioRef.mul(factorMargen);

      let cantidadBaseParaAjustar = Number(req.cantidad ?? 0);
      if (req.lado === 'BUY') {
        cantidadBaseParaAjustar = new Decimal(req.montoUsdt ?? 0).div(precioConMargen).toNumber();
      } else {
        const balance = await this.getCachedBalance(exchange);
        const freeActual = Number((balance[baseAsset] as BalanceEntry | undefined)?.free ?? 0);
        if (Number.isFinite(freeActual) && freeActual > 0) {
          cantidadBaseParaAjustar = Math.min(cantidadBaseParaAjustar, freeActual);
        }
      }

      const cantidadAjustada = Number(
        exchange.amountToPrecision(ccxtSymbol, cantidadBaseParaAjustar)
      );

      if (!Number.isFinite(cantidadAjustada) || cantidadAjustada <= 0) {
        throw new Error(`Cantidad inválida para ${market.symbol}`);
      }

      const minAmount = Number(market.limits?.amount?.min ?? 0);
      if (minAmount > 0 && cantidadAjustada < minAmount) {
        throw new Error(
          `Cantidad ${cantidadAjustada} menor al mínimo permitido (${minAmount}) en ${market.symbol}`
        );
      }

      const minCost = Number(market.limits?.cost?.min ?? 0);
      const nocionalEstimado = new Decimal(cantidadAjustada).mul(precioRef).toNumber();
      if (minCost > 0 && nocionalEstimado < minCost) {
        throw new Error(
          `Monto estimado $${nocionalEstimado.toFixed(2)} menor al mínimo nocional ($${minCost}) en ${market.symbol}`
        );
      }

      const order = await exchange.createOrder(
        ccxtSymbol,
        'market',
        req.lado.toLowerCase() as 'buy' | 'sell',
        cantidadAjustada,
        undefined,
        { newClientOrderId: req.clientOrderId }
      );

      this.invalidarCacheBalance();

      const precioExec = Number(order.average ?? order.price ?? precioConMargen.toNumber());
      const cantExec = Number(order.filled ?? cantidadAjustada);
      const totalUsdt = Number(order.cost ?? precioExec * cantExec);
      const comision = Number(order.fee?.cost ?? totalUsdt * 0.001);

      let pnlRealizado: number | undefined;
      if (req.lado === 'BUY') {
        const prev = await prisma.botPortafolioVirtual.findUnique({
          where: {
            bot_id_activo_entorno: {
              bot_id: req.botId,
              activo: baseAsset,
              entorno: this.entornoMainnet,
            },
          },
        });

        const saldoPrevio = new Decimal(prev?.saldo_disponible ?? 0);
        const costoPrevio = new Decimal(prev?.costo_promedio_entrada ?? 0);
        const maxPrevio = new Decimal(prev?.max_precio_alcanzado ?? 0);
        const cantNueva = new Decimal(cantExec);
        const precioNuevo = new Decimal(precioExec);

        const nuevoSaldoTotal = saldoPrevio.plus(cantNueva);
        const nuevoCostoPromedio =
          nuevoSaldoTotal.gt(0) && saldoPrevio.gt(0)
            ? saldoPrevio
                .mul(costoPrevio)
                .plus(cantNueva.mul(precioNuevo))
                .div(nuevoSaldoTotal)
                .toNumber()
            : precioExec;
        const nuevoMaxPrecio = Decimal.max(maxPrevio, precioNuevo).toNumber();

        await prisma.botPortafolioVirtual.upsert({
          where: {
            bot_id_activo_entorno: {
              bot_id: req.botId,
              activo: baseAsset,
              entorno: this.entornoMainnet,
            },
          },
          create: {
            bot_id: req.botId,
            activo: baseAsset,
            entorno: this.entornoMainnet,
            saldo_disponible: cantExec,
            costo_promedio_entrada: precioExec,
            max_precio_alcanzado: precioExec,
          },
          update: {
            saldo_disponible: nuevoSaldoTotal.toNumber(),
            costo_promedio_entrada: nuevoCostoPromedio,
            max_precio_alcanzado: nuevoMaxPrecio,
          },
        });
      } else {
        const prev = await prisma.botPortafolioVirtual.findUnique({
          where: {
            bot_id_activo_entorno: {
              bot_id: req.botId,
              activo: baseAsset,
              entorno: this.entornoMainnet,
            },
          },
        });
        const costoBase = Number(prev?.costo_promedio_entrada ?? 0) * cantExec;
        pnlRealizado = Number((totalUsdt - comision - costoBase).toFixed(2));

        const saldoPrevio = new Decimal(prev?.saldo_disponible ?? cantExec);
        const rawRestante = Decimal.max(0, saldoPrevio.minus(cantExec));
        const restante = rawRestante.lte(POLVO_MINIMO_ACTIVO) ? 0 : rawRestante.toNumber();

        if (prev) {
          await prisma.botPortafolioVirtual.update({
            where: {
              bot_id_activo_entorno: {
                bot_id: req.botId,
                activo: baseAsset,
                entorno: this.entornoMainnet,
              },
            },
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