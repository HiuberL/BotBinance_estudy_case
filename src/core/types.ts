import {
  ModoTrading,
  EstadoBot,
  LadoOrden,
  EstadoOrden,
  EstrategiaBot,
} from '@prisma/client';

export type Timeframe = '1m' | '5m' | '15m' | '1h' | '4h' | '1d';

export type RegimenMercado =
  | 'TENDENCIA_ALCISTA'
  | 'LATERAL'
  | 'VOLATIL_BAJISTA'
  | 'DESCONOCIDO';

export interface VelaOHLCV {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  closeTime: number;
}

export interface SnapshotMercado {
  simbolo: string;
  baseAsset: string;
  precioActual: number;
  bidPrice: number;
  askPrice: number;
  spreadPct: number;
  volumen24hUsd: number;
  cambio24hPct: number;
  marketCapUsd: number | null;
  timestamp: number;
}

export interface ResultadoScanner {
  simbolo: string;
  precioActual: number;
  marketCapUsd: number | null;
  volumen24hUsd: number;
  spreadPct: number;
  cambio24hPct?: number | null;
  rsi14: number | null;
  ema50: number | null;
  ema200: number | null;
  rvol: number | null;
  score: number;
  estado: 'CANDIDATA' | 'OBSERVANDO' | 'DESCARTADA';
  motivo: string;
}

export interface OrdenRequest {
  botId: string;
  clientOrderId: string; // Único para evitar duplicados tras apagón
  simbolo: string;
  lado: LadoOrden;
  cantidad?: number; // Para ventas (SELL)
  montoUsdt?: number; // Para compras (BUY)
  precioReferencia: number;
  motivoSenal: string;
}

export interface OrdenResult {
  ok: boolean;
  estado: EstadoOrden;
  exchangeOrderId?: string;
  precioEjecucion: number;
  cantidad: number;
  totalUsdt: number;
  comisionUsdt: number;
  pnlRealizado?: number;
  error?: string;
}

export interface SaldoActivo {
  activo: string;
  disponible: number;
  costoPromedioEntrada?: number;
  maxPrecioAlcanzado?: number;
}

export interface TradingAdapter {
  readonly modo: ModoTrading;
  obtenerSaldo(botId: string, activo: string): Promise<SaldoActivo>;
  obtenerTodosLosSaldos(botId: string): Promise<SaldoActivo[]>;
  ejecutarOrden(req: OrdenRequest): Promise<OrdenResult>;
  verificarOrdenPorClientId(
    clientOrderId: string,
    simbolo: string
  ): Promise<OrdenResult | null>;
}

export interface NivelGridConfig {
  nivel: number;
  precioCompra: number;
  precioVenta: number;
  montoUsdt: number;
}

export interface DecisionEstrategia {
  regimen: RegimenMercado;
  estrategiaElegida: Exclude<EstrategiaBot, 'AUTO'>;
  motivo: string;
  soporte?: number;
  resistencia?: number;
}

export interface ContextoBot {
  id: string;
  nombre: string;
  modo: ModoTrading;
  estado: EstadoBot;
  estrategia: EstrategiaBot;
  capitalAsignado: number;
  maxPosiciones: number;
  maxPerdidaDiariaPct: number;
  circuitBreakerPct: number;
  comisionSimuladaPct: number;
  timeframe: Timeframe;
  scoreMinimo: number;
  gridNiveles: number;
  gridRangoPct: number;
  dcaCaidaPct: number;
  dcaMaxOrdenes: number;
  ultimoHeartbeat: Date | null;
  ultimaVelaEvaluada: Date | null;
}