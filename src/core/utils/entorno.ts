import { EntornoPortafolio, ModoTrading } from '@prisma/client';

export function resolverEntorno(config: {
  modo: ModoTrading;
  binance_testnet: boolean;
}): EntornoPortafolio {
  if (config.modo === 'PAPER') return 'PAPER';
  return config.binance_testnet ? 'TESTNET' : 'MAINNET';
}