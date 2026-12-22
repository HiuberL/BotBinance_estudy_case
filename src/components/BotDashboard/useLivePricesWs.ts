'use client';

import { useEffect, useState } from 'react';

export function useLivePricesWs(activos: string[], isPaper = true) {
  const [preciosWs, setPreciosWs] = useState<Record<string, number>>({});

  const simbolosKey = Array.from(
    new Set(
      activos
        .map((a) => a.trim().toUpperCase())
        .filter((a) => a && a !== 'USDT')
        .map((a) => `${a}USDT`)
    )
  )
    .sort()
    .join(',');

  useEffect(() => {
    if (!simbolosKey) {
      setPreciosWs({});
      return;
    }

    const streams = simbolosKey
      .split(',')
      .map((s) => `${s.toLowerCase()}@miniTicker`)
      .join('/');

    const wsBase = isPaper
      ? 'wss://stream.testnet.binance.vision'
      : 'wss://data-stream.binance.vision';

    const ws = new WebSocket(`${wsBase}/stream?streams=${streams}`);

    ws.onmessage = (event) => {
      try {
        const parsed = JSON.parse(event.data) as {
          data?: { s?: string; c?: string };
        };
        const sym = parsed.data?.s?.toUpperCase();
        const price = parsed.data?.c ? Number.parseFloat(parsed.data.c) : NaN;
        if (sym && Number.isFinite(price)) {
          const base = sym.replace(/USDT$/, '');
          setPreciosWs((prev) =>
            prev[base] === price ? prev : { ...prev, [base]: price }
          );
        }
      } catch {
        // Ignorar mensajes malformados
      }
    };

    return () => ws.close();
  }, [simbolosKey, isPaper]);

  return preciosWs;
}