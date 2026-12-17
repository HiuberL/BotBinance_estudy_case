import { PrismaClient } from '@prisma/client';

const prisma = new PrismaClient();

export type ProcesoLog = 'SCANNER' | 'EXECUTOR' | 'RISK' | 'RECOVERY' | 'SISTEMA';
export type NivelLog = 'INFO' | 'WARN' | 'ERROR' | 'SUCCESS';

export async function registrarLog(
  botId: string,
  proceso: ProcesoLog,
  nivel: NivelLog,
  mensaje: string
) {
  console.log(`[${proceso}][${nivel}] ${mensaje}`);
  try {
    await prisma.botLog.create({
      data: {
        bot_id: botId,
        proceso,
        nivel,
        mensaje,
      },
    });
  } catch {
    // Nunca detener el bot si falla el guardado del log
  }
}