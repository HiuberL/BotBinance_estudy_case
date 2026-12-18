import { PrismaClient, EntornoPortafolio } from '@prisma/client';
import { ContextoBot, NivelGridConfig } from '../types';

const prisma = new PrismaClient();

export class GridStrategy {
  /**
   * Calcula escalones equidistantes de compra y venta entre soporte y resistencia.
   * Si no hay soporte/resistencia válidos, usa ±gridRangoPct/2 alrededor del precio actual.
   */
  calcularNiveles(params: {
    precioActual: number;
    capitalDisponible: number;
    niveles: number;
    rangoPct: number;
    soporte?: number;
    resistencia?: number;
  }): NivelGridConfig[] {
    const numNiveles = Math.max(2, Math.min(params.niveles, 10));
    const mitadRango = Math.max(params.rangoPct, 2) / 2 / 100;

    let piso = params.soporte && params.soporte > 0
      ? params.soporte
      : params.precioActual * (1 - mitadRango);
    let techo = params.resistencia && params.resistencia > piso
      ? params.resistencia
      : params.precioActual * (1 + mitadRango);

    // Asegura un mínimo de separación del 2%
    if ((techo - piso) / piso < 0.02) {
      piso = params.precioActual * (1 - mitadRango);
      techo = params.precioActual * (1 + mitadRango);
    }

    const paso = (techo - piso) / numNiveles;
    const montoPorNivel = Math.max(5.5, Number((params.capitalDisponible / numNiveles).toFixed(2)));

    const resultado: NivelGridConfig[] = [];
    for (let i = 0; i < numNiveles; i++) {
      const precioCompra = Number((piso + paso * i).toFixed(6));
      const precioVenta = Number((precioCompra + paso).toFixed(6));
      resultado.push({
        nivel: i + 1,
        precioCompra,
        precioVenta,
        montoUsdt: montoPorNivel,
      });
    }

    return resultado;
  }

  /**
   * Asegura que existan los niveles de Grid en BD para un símbolo/entorno.
   */
  async asegurarNivelesEnBD(params: {
    bot: ContextoBot;
    simbolo: string;
    entorno: EntornoPortafolio;
    precioActual: number;
    capitalParaSimbolo: number;
    soporte?: number;
    resistencia?: number;
  }) {
    const existentes = await prisma.botGridNivel.findMany({
      where: {
        bot_id: params.bot.id,
        simbolo: params.simbolo,
        entorno: params.entorno,
        estado: { in: ['ESPERANDO_COMPRA', 'COMPRADO'] },
      },
      orderBy: { nivel: 'asc' },
    });

    if (existentes.length > 0) return existentes;

    const calculados = this.calcularNiveles({
      precioActual: params.precioActual,
      capitalDisponible: params.capitalParaSimbolo,
      niveles: params.bot.gridNiveles,
      rangoPct: params.bot.gridRangoPct,
      soporte: params.soporte,
      resistencia: params.resistencia,
    });

    await prisma.botGridNivel.createMany({
      data: calculados.map((n) => ({
        bot_id: params.bot.id,
        simbolo: params.simbolo,
        entorno: params.entorno,
        nivel: n.nivel,
        precio_compra: n.precioCompra,
        precio_venta: n.precioVenta,
        monto_usdt: n.montoUsdt,
        cantidad: 0,
        estado: 'ESPERANDO_COMPRA',
      })),
      skipDuplicates: true,
    });

    return prisma.botGridNivel.findMany({
      where: {
        bot_id: params.bot.id,
        simbolo: params.simbolo,
        entorno: params.entorno,
      },
      orderBy: { nivel: 'asc' },
    });
  }
}

export const gridStrategy = new GridStrategy();