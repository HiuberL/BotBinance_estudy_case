import { PrismaClient, ModoTrading } from '@prisma/client';
import Decimal from 'decimal.js';
import { ENV } from '../config/env';
import { OrdenRequest, OrdenResult, SaldoActivo, TradingAdapter } from '../types';
import { binanceOrderClient } from './BinanceOrderClient';

const prisma = new PrismaClient();

export class PaperAdapter implements TradingAdapter {
  readonly modo: ModoTrading = 'PAPER';

  async obtenerSaldo(botId: string, activo: string): Promise<SaldoActivo> {
    const reg = await prisma.botPortafolioVirtual.findUnique({
      where: { bot_id_activo: { bot_id: botId, activo: activo.toUpperCase() } },
    });

    if (!reg) {
      return {
        activo: activo.toUpperCase(),
        disponible: 0,
        costoPromedioEntrada: 0,
        maxPrecioAlcanzado: 0,
      };
    }

    return {
      activo: reg.activo,
      disponible: Number(reg.saldo_disponible),
      costoPromedioEntrada: Number(reg.costo_promedio_entrada),
      maxPrecioAlcanzado: Number(reg.max_precio_alcanzado),
    };
  }

  async obtenerTodosLosSaldos(botId: string): Promise<SaldoActivo[]> {
    const regs = await prisma.botPortafolioVirtual.findMany({ where: { bot_id: botId } });
    return regs.map((r) => ({
      activo: r.activo,
      disponible: Number(r.saldo_disponible),
      costoPromedioEntrada: Number(r.costo_promedio_entrada),
      maxPrecioAlcanzado: Number(r.max_precio_alcanzado),
    }));
  }

  async verificarOrdenPorClientId(
    clientOrderId: string,
    simbolo?: string
  ): Promise<OrdenResult | null> {
    const orden = await prisma.botOrden.findUnique({ where: { client_order_id: clientOrderId } });
    if (orden) {
      return {
        ok: orden.estado === 'EJECUTADA',
        estado: orden.estado,
        precioEjecucion: Number(orden.precio_ejecucion),
        cantidad: Number(orden.cantidad),
        totalUsdt: Number(orden.total_usdt),
        comisionUsdt: Number(orden.comision_usdt),
        pnlRealizado: orden.pnl_realizado ? Number(orden.pnl_realizado) : undefined,
      };
    }

    if (simbolo) {
      const bot = await prisma.botConfig.findFirst({ orderBy: { creado_en: 'asc' } });
      if (bot?.binance_testnet) {
        const remote = await binanceOrderClient.consultarOrdenPorClientId({
          useTestnet: true,
          symbol: simbolo,
          origClientOrderId: clientOrderId,
        });
        if (remote) {
          const cant = new Decimal(remote.executedQty || '0');
          const total = new Decimal(remote.cummulativeQuoteQty || '0');
          const precioExec = cant.gt(0) ? total.div(cant) : new Decimal(0);
          const estadoMapeado = mapearEstadoBinance(remote.status);
          return {
            ok: remote.status === 'FILLED',
            estado: estadoMapeado,
            precioEjecucion: precioExec.toNumber(),
            cantidad: cant.toNumber(),
            totalUsdt: total.toNumber(),
            comisionUsdt: 0,
          };
        }
      }
    }

    return null;
  }



  async ejecutarOrden(req: OrdenRequest): Promise<OrdenResult> {
    // Evitar duplicados si la orden ya existe por client_order_id (Crash Recovery)
    const existente = await this.verificarOrdenPorClientId(req.clientOrderId, req.simbolo);
    if (existente) return existente;

    const bot = await prisma.botConfig.findUnique({ where: { id: req.botId } });
    const useTestnet = Boolean(bot?.binance_testnet);
    const comisionPct = new Decimal(
      bot?.comision_simulada_p?.toString() ?? ENV.PAPER_COMISION_PCT ?? '0.1'
    ).div(100);

    const baseAsset = req.simbolo.replace(/USDT$/, '').toUpperCase();
    let precio = new Decimal(req.precioReferencia);

    if (precio.lte(0) && !useTestnet) {
      return {
        ok: false,
        estado: 'ERROR',
        precioEjecucion: 0,
        cantidad: 0,
        totalUsdt: 0,
        comisionUsdt: 0,
        error: 'Precio de referencia inválido',
      };
    }

    try {
      let cantidadEjecutada: Decimal;
      let montoOperacionUsdt: Decimal;
      let comisionUsdt: Decimal;

      if (useTestnet) {
        const saldoAssetRow = await prisma.botPortafolioVirtual.findUnique({
          where: { bot_id_activo: { bot_id: req.botId, activo: baseAsset } },
        });
        const cantDisponibleBd = new Decimal(saldoAssetRow?.saldo_disponible.toString() ?? '0');
        const cantSolicitadaVenta = req.cantidad
          ? Decimal.min(new Decimal(req.cantidad), cantDisponibleBd)
          : cantDisponibleBd;

        const orderRes = await binanceOrderClient.enviarOrdenMarket({
          useTestnet: true,
          symbol: req.simbolo,
          side: req.lado,
          clientOrderId: req.clientOrderId,
          quantity: req.lado === 'SELL' ? cantSolicitadaVenta.toNumber() : undefined,
          quoteOrderQty: req.lado === 'BUY' ? req.montoUsdt : undefined,
        });

        cantidadEjecutada = new Decimal(orderRes.executedQty || '0');
        montoOperacionUsdt = new Decimal(orderRes.cummulativeQuoteQty || '0');

        if (cantidadEjecutada.gt(0) && montoOperacionUsdt.gt(0)) {
          precio = montoOperacionUsdt.div(cantidadEjecutada);
        }

        const comisionFillsUsdt =
          orderRes.fills?.reduce((acc, f) => {
            if (f.commissionAsset === 'USDT') return acc.plus(f.commission || '0');
            return acc;
          }, new Decimal(0)) ?? new Decimal(0);

        comisionUsdt = comisionFillsUsdt.gt(0)
          ? comisionFillsUsdt
          : montoOperacionUsdt.mul(comisionPct);
      } else {
        if (req.lado === 'BUY') {
          montoOperacionUsdt = new Decimal(req.montoUsdt ?? 0);
          comisionUsdt = montoOperacionUsdt.mul(comisionPct);
          const montoNeto = montoOperacionUsdt.minus(comisionUsdt);
          cantidadEjecutada = montoNeto.div(precio);
        } else {
          const saldoAssetRow = await prisma.botPortafolioVirtual.findUnique({
            where: { bot_id_activo: { bot_id: req.botId, activo: baseAsset } },
          });
          const cantDisponible = new Decimal(saldoAssetRow?.saldo_disponible.toString() ?? '0');
          cantidadEjecutada = req.cantidad
            ? Decimal.min(new Decimal(req.cantidad), cantDisponible)
            : cantDisponible;

          const bruto = cantidadEjecutada.mul(precio);
          comisionUsdt = bruto.mul(comisionPct);
          montoOperacionUsdt = bruto.minus(comisionUsdt);
        }
      }

      if (cantidadEjecutada.lte(0) || montoOperacionUsdt.lte(0)) {
        throw new Error('La orden no ejecutó cantidad o monto válido');
      }

      return await prisma.$transaction(async (tx) => {
        const saldoUsdtRow = await tx.botPortafolioVirtual.findUnique({
          where: { bot_id_activo: { bot_id: req.botId, activo: 'USDT' } },
        });
        const saldoUsdt = new Decimal(saldoUsdtRow?.saldo_disponible.toString() ?? '0');

        if (req.lado === 'BUY') {
          const costoTotal = useTestnet
            ? montoOperacionUsdt.plus(comisionUsdt)
            : montoOperacionUsdt;

          if (saldoUsdt.lt(costoTotal)) {
            throw new Error(`Saldo virtual insuficiente en USDT ($${saldoUsdt.toFixed(2)})`);
          }

          // Descontar USDT
          await tx.botPortafolioVirtual.update({
            where: { bot_id_activo: { bot_id: req.botId, activo: 'USDT' } },
            data: { saldo_disponible: saldoUsdt.minus(costoTotal).toNumber() },
          });

          // Acreditar cripto con costo promedio ponderado
          const saldoAssetRow = await tx.botPortafolioVirtual.findUnique({
            where: { bot_id_activo: { bot_id: req.botId, activo: baseAsset } },
          });

          const cantPrevia = new Decimal(saldoAssetRow?.saldo_disponible.toString() ?? '0');
          const costoPrevio = new Decimal(saldoAssetRow?.costo_promedio_entrada.toString() ?? '0');
          const nuevaCant = cantPrevia.plus(cantidadEjecutada);
          const nuevoCostoProm = nuevaCant.gt(0)
            ? cantPrevia.mul(costoPrevio).plus(cantidadEjecutada.mul(precio)).div(nuevaCant)
            : precio;

          await tx.botPortafolioVirtual.upsert({
            where: { bot_id_activo: { bot_id: req.botId, activo: baseAsset } },
            create: {
              bot_id: req.botId,
              activo: baseAsset,
              saldo_disponible: nuevaCant.toNumber(),
              costo_promedio_entrada: precio.toNumber(),
              max_precio_alcanzado: precio.toNumber(),
            },
            update: {
              saldo_disponible: nuevaCant.toNumber(),
              costo_promedio_entrada: nuevoCostoProm.toNumber(),
              max_precio_alcanzado: Decimal.max(
                saldoAssetRow?.max_precio_alcanzado.toString() ?? '0',
                precio
              ).toNumber(),
            },
          });

          await tx.botOrden.create({
            data: {
              bot_id: req.botId,
              client_order_id: req.clientOrderId,
              simbolo: req.simbolo,
              modo: 'PAPER',
              lado: 'BUY',
              estado: 'EJECUTADA',
              precio_ejecucion: precio.toNumber(),
              cantidad: cantidadEjecutada.toNumber(),
              total_usdt: montoOperacionUsdt.toNumber(),
              comision_usdt: comisionUsdt.toNumber(),
              motivo_senal: req.motivoSenal,
            },
          });

          return {
            ok: true,
            estado: 'EJECUTADA',
            precioEjecucion: precio.toNumber(),
            cantidad: cantidadEjecutada.toNumber(),
            totalUsdt: montoOperacionUsdt.toNumber(),
            comisionUsdt: comisionUsdt.toNumber(),
          };
        }

        // LADO SELL
        const saldoAssetRow = await tx.botPortafolioVirtual.findUnique({
          where: { bot_id_activo: { bot_id: req.botId, activo: baseAsset } },
        });
        const cantDisponible = new Decimal(saldoAssetRow?.saldo_disponible.toString() ?? '0');
        const costoEntrada = new Decimal(saldoAssetRow?.costo_promedio_entrada.toString() ?? '0');
        const cantAVender = Decimal.min(cantidadEjecutada, cantDisponible);

        if (cantAVender.lte(0)) {
          throw new Error(`No hay saldo disponible de ${baseAsset} para vender`);
        }

        const totalNeto = useTestnet
          ? montoOperacionUsdt.minus(comisionUsdt)
          : montoOperacionUsdt;
        const costoBase = cantAVender.mul(costoEntrada);
        const pnlRealizado = totalNeto.minus(costoBase);

        const nuevaCantAsset = cantDisponible.minus(cantAVender);

        await tx.botPortafolioVirtual.update({
          where: { bot_id_activo: { bot_id: req.botId, activo: baseAsset } },
          data: {
            saldo_disponible: nuevaCantAsset.toNumber(),
            ...(nuevaCantAsset.lte(0)
              ? { costo_promedio_entrada: 0, max_precio_alcanzado: 0 }
              : {}),
          },
        });

        await tx.botPortafolioVirtual.upsert({
          where: { bot_id_activo: { bot_id: req.botId, activo: 'USDT' } },
          create: {
            bot_id: req.botId,
            activo: 'USDT',
            saldo_disponible: saldoUsdt.plus(totalNeto).toNumber(),
          },
          update: {
            saldo_disponible: saldoUsdt.plus(totalNeto).toNumber(),
          },
        });

        await tx.botOrden.create({
          data: {
            bot_id: req.botId,
            client_order_id: req.clientOrderId,
            simbolo: req.simbolo,
            modo: 'PAPER',
            lado: 'SELL',
            estado: 'EJECUTADA',
            precio_ejecucion: precio.toNumber(),
            cantidad: cantAVender.toNumber(),
            total_usdt: totalNeto.toNumber(),
            comision_usdt: comisionUsdt.toNumber(),
            pnl_realizado: pnlRealizado.toNumber(),
            motivo_senal: req.motivoSenal,
          },
        });

        return {
          ok: true,
          estado: 'EJECUTADA',
          precioEjecucion: precio.toNumber(),
          cantidad: cantAVender.toNumber(),
          totalUsdt: totalNeto.toNumber(),
          comisionUsdt: comisionUsdt.toNumber(),
          pnlRealizado: pnlRealizado.toNumber(),
        };
      });
    } catch (err) {
      return {
        ok: false,
        estado: 'ERROR',
        precioEjecucion: precio.toNumber(),
        cantidad: 0,
        totalUsdt: 0,
        comisionUsdt: 0,
        error: err instanceof Error ? err.message : 'Error ejecutando orden simulada',
      };
    }
  }

}
  function mapearEstadoBinance(status: string): 'EJECUTADA' | 'CANCELADA' | 'ERROR' | 'ENVIANDO' {
    switch (status) {
      case 'FILLED':
        return 'EJECUTADA';
      case 'CANCELED':
      case 'EXPIRED':
      case 'REJECTED':
        return 'CANCELADA';
      case 'PARTIALLY_FILLED':
      case 'NEW':
        return 'ENVIANDO';
      default:
        return 'ERROR';
    }
  }
export const paperAdapter = new PaperAdapter();