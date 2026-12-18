import { PrismaClient, ModoTrading, EntornoPortafolio } from '@prisma/client';
import Decimal from 'decimal.js';
import { ENV } from '../config/env';
import { OrdenRequest, OrdenResult, SaldoActivo, TradingAdapter } from '../types';
import { binanceOrderClient } from './BinanceOrderClient';

const prisma = new PrismaClient();
const POLVO_MINIMO_ACTIVO = new Decimal('1e-8');

export class PaperAdapter implements TradingAdapter {
  readonly modo: ModoTrading = 'PAPER';
  private readonly entornoPaper: EntornoPortafolio = 'PAPER';
  private readonly useTestnet = true;

  async obtenerSaldo(botId: string, activo: string): Promise<SaldoActivo> {
    const sym = activo.toUpperCase();
    const reg = await prisma.botPortafolioVirtual.findUnique({
      where: {
        bot_id_activo_entorno: {
          bot_id: botId,
          activo: sym,
          entorno: this.entornoPaper,
        },
      },
    });

    if (!reg) {
      return {
        activo: sym,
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
    const regs = await prisma.botPortafolioVirtual.findMany({
      where: { bot_id: botId, entorno: this.entornoPaper },
    });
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
      const remote = await binanceOrderClient.consultarOrdenPorClientId({
        useTestnet: this.useTestnet,
        symbol: simbolo,
        origClientOrderId: clientOrderId,
      });
      if (remote) {
        const cant = new Decimal(remote.executedQty || '0');
        const total = new Decimal(remote.cummulativeQuoteQty || '0');
        const precioExec = cant.gt(0) ? total.div(cant) : new Decimal(0);
        return {
          ok: remote.status === 'FILLED',
          estado: mapearEstadoBinance(remote.status),
          precioEjecucion: precioExec.toNumber(),
          cantidad: cant.toNumber(),
          totalUsdt: total.toNumber(),
          comisionUsdt: 0,
        };
      }
    }

    return null;
  }

  async ejecutarOrden(req: OrdenRequest): Promise<OrdenResult> {
    const existente = await this.verificarOrdenPorClientId(req.clientOrderId, req.simbolo);
    if (existente) return existente;

    const bot = await prisma.botConfig.findUnique({ where: { id: req.botId } });
    const comisionPct = new Decimal(
      bot?.comision_simulada_p?.toString() ?? ENV.PAPER_COMISION_PCT ?? '0.1'
    ).div(100);

    const baseAsset = req.simbolo.replace(/USDT$/, '').toUpperCase();
    let precio = new Decimal(req.precioReferencia);

    if (!precio.isFinite() || precio.lte(0)) {
      return {
        ok: false,
        estado: 'ERROR',
        precioEjecucion: 0,
        cantidad: 0,
        totalUsdt: 0,
        comisionUsdt: 0,
        error: 'Precio de referencia inválido para ejecución pre-productiva',
      };
    }

    try {
      let cantidadEjecutada: Decimal;
      let montoOperacionUsdt: Decimal;
      let comisionUsdt: Decimal;

      const saldoAssetRow = await prisma.botPortafolioVirtual.findUnique({
        where: {
          bot_id_activo_entorno: {
            bot_id: req.botId,
            activo: baseAsset,
            entorno: this.entornoPaper,
          },
        },
      });

      if (req.lado === 'BUY') {
        const montoSolicitado = new Decimal(req.montoUsdt ?? 0);
        if (!montoSolicitado.isFinite() || montoSolicitado.lte(0)) {
          throw new Error('Monto USDT inválido para compra en PAPER');
        }

        const orderRes = await binanceOrderClient.enviarOrdenMarket({
          useTestnet: this.useTestnet,
          symbol: req.simbolo,
          side: 'BUY',
          clientOrderId: req.clientOrderId,
          quoteOrderQty: montoSolicitado.toNumber(),
        });

        cantidadEjecutada = new Decimal(orderRes.executedQty || '0');
        montoOperacionUsdt = new Decimal(orderRes.cummulativeQuoteQty || '0');

        if (cantidadEjecutada.gt(0) && montoOperacionUsdt.gt(0)) {
          precio = montoOperacionUsdt.div(cantidadEjecutada);
        } else {
          montoOperacionUsdt = montoSolicitado;
          cantidadEjecutada = montoOperacionUsdt.div(precio);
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
        const cantDisponibleBd = new Decimal(saldoAssetRow?.saldo_disponible.toString() ?? '0');
        const cantSolicitadaVenta = req.cantidad
          ? Decimal.min(new Decimal(req.cantidad), cantDisponibleBd)
          : cantDisponibleBd;

        if (!cantSolicitadaVenta.isFinite() || cantSolicitadaVenta.lte(0)) {
          throw new Error(`No hay saldo disponible de ${baseAsset} para vender`);
        }

        const orderRes = await binanceOrderClient.enviarOrdenMarket({
          useTestnet: this.useTestnet,
          symbol: req.simbolo,
          side: 'SELL',
          clientOrderId: req.clientOrderId,
          quantity: cantSolicitadaVenta.toNumber(),
        });

        const ejecutadaTestnet = new Decimal(orderRes.executedQty || '0');
        const quoteTestnet = new Decimal(orderRes.cummulativeQuoteQty || '0');

        cantidadEjecutada = ejecutadaTestnet.gt(0)
          ? Decimal.min(ejecutadaTestnet, cantSolicitadaVenta)
          : cantSolicitadaVenta;

        if (ejecutadaTestnet.gt(0) && quoteTestnet.gt(0)) {
          precio = quoteTestnet.div(ejecutadaTestnet);
        }

        const bruto = cantidadEjecutada.mul(precio);
        comisionUsdt = quoteTestnet.gt(0)
          ? (
              orderRes.fills?.reduce((acc, f) => {
                if (f.commissionAsset === 'USDT') return acc.plus(f.commission || '0');
                return acc;
              }, new Decimal(0)) ?? bruto.mul(comisionPct)
            )
          : bruto.mul(comisionPct);
        montoOperacionUsdt = bruto;
      }

      if (!cantidadEjecutada.isFinite() || cantidadEjecutada.lte(0) || montoOperacionUsdt.lte(0)) {
        throw new Error('La orden no ejecutó cantidad o monto válido');
      }

      return await prisma.$transaction(async (tx) => {
        const saldoUsdtRow = await tx.botPortafolioVirtual.findUnique({
          where: {
            bot_id_activo_entorno: {
              bot_id: req.botId,
              activo: 'USDT',
              entorno: this.entornoPaper,
            },
          },
        });
        const saldoUsdt = new Decimal(saldoUsdtRow?.saldo_disponible.toString() ?? '0');

        if (req.lado === 'BUY') {
          const costoTotal = montoOperacionUsdt.plus(comisionUsdt);
          if (saldoUsdt.lt(costoTotal)) {
            throw new Error(
              `Saldo virtual insuficiente en USDT ($${saldoUsdt.toFixed(2)} < $${costoTotal.toFixed(2)})`
            );
          }

          await tx.botPortafolioVirtual.upsert({
            where: {
              bot_id_activo_entorno: {
                bot_id: req.botId,
                activo: 'USDT',
                entorno: this.entornoPaper,
              },
            },
            create: {
              bot_id: req.botId,
              activo: 'USDT',
              entorno: this.entornoPaper,
              saldo_disponible: saldoUsdt.minus(costoTotal).toNumber(),
            },
            update: {
              saldo_disponible: saldoUsdt.minus(costoTotal).toNumber(),
            },
          });

          const assetRowTx = await tx.botPortafolioVirtual.findUnique({
            where: {
              bot_id_activo_entorno: {
                bot_id: req.botId,
                activo: baseAsset,
                entorno: this.entornoPaper,
              },
            },
          });

          const cantPrevia = new Decimal(assetRowTx?.saldo_disponible.toString() ?? '0');
          const costoPrevio = new Decimal(assetRowTx?.costo_promedio_entrada.toString() ?? '0');
          const maxPrevio = new Decimal(assetRowTx?.max_precio_alcanzado.toString() ?? '0');
          const nuevaCant = cantPrevia.plus(cantidadEjecutada);
          const nuevoCostoProm =
            nuevaCant.gt(0) && cantPrevia.gt(0)
              ? cantPrevia
                  .mul(costoPrevio)
                  .plus(cantidadEjecutada.mul(precio))
                  .div(nuevaCant)
              : precio;
          const nuevoMaxPrecio = Decimal.max(maxPrevio, precio);

          await tx.botPortafolioVirtual.upsert({
            where: {
              bot_id_activo_entorno: {
                bot_id: req.botId,
                activo: baseAsset,
                entorno: this.entornoPaper,
              },
            },
            create: {
              bot_id: req.botId,
              activo: baseAsset,
              entorno: this.entornoPaper,
              saldo_disponible: nuevaCant.toNumber(),
              costo_promedio_entrada: precio.toNumber(),
              max_precio_alcanzado: nuevoMaxPrecio.toNumber(),
            },
            update: {
              saldo_disponible: nuevaCant.toNumber(),
              costo_promedio_entrada: nuevoCostoProm.toNumber(),
              max_precio_alcanzado: nuevoMaxPrecio.toNumber(),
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
        const assetRowTx = await tx.botPortafolioVirtual.findUnique({
          where: {
            bot_id_activo_entorno: {
              bot_id: req.botId,
              activo: baseAsset,
              entorno: this.entornoPaper,
            },
          },
        });
        const cantDisponible = new Decimal(assetRowTx?.saldo_disponible.toString() ?? '0');
        const costoEntrada = new Decimal(assetRowTx?.costo_promedio_entrada.toString() ?? '0');
        const cantAVender = Decimal.min(cantidadEjecutada, cantDisponible);

        if (cantAVender.lte(0)) {
          throw new Error(`No hay saldo disponible de ${baseAsset} para vender`);
        }

        const totalNeto = montoOperacionUsdt.minus(comisionUsdt);
        const costoBase = cantAVender.mul(costoEntrada);
        const pnlRealizado = totalNeto.minus(costoBase);

        const rawRestante = cantDisponible.minus(cantAVender);
        const nuevaCantAsset = rawRestante.lte(POLVO_MINIMO_ACTIVO) ? new Decimal(0) : rawRestante;

        await tx.botPortafolioVirtual.update({
          where: {
            bot_id_activo_entorno: {
              bot_id: req.botId,
              activo: baseAsset,
              entorno: this.entornoPaper,
            },
          },
          data: {
            saldo_disponible: nuevaCantAsset.toNumber(),
            ...(nuevaCantAsset.lte(0)
              ? { costo_promedio_entrada: 0, max_precio_alcanzado: 0 }
              : {}),
          },
        });

        await tx.botPortafolioVirtual.upsert({
          where: {
            bot_id_activo_entorno: {
              bot_id: req.botId,
              activo: 'USDT',
              entorno: this.entornoPaper,
            },
          },
          create: {
            bot_id: req.botId,
            activo: 'USDT',
            entorno: this.entornoPaper,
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
        error: err instanceof Error ? err.message : 'Error ejecutando orden pre-productiva',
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