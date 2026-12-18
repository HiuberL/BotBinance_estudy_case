'use client';

import { useState } from 'react';
import { actualizarConfigBot, type DashboardData } from '@/actions/bot.actions';
import styles from '@/styles/botDashboard.module.css';

interface Props {
  bot: NonNullable<DashboardData['bot']>;
  onGuardado: () => Promise<void> | void;
}

export function BotConfigPanel({ bot, onGuardado }: Props) {
  const [abierto, setAbierto] = useState(true);
  const [guardando, setGuardando] = useState(false);
  const [mensaje, setMensaje] = useState('');
  const [error, setError] = useState('');

  const [form, setForm] = useState({
    estrategia: bot.estrategia,
    gridNiveles: String(bot.gridNiveles),
    gridRangoPct: String(bot.gridRangoPct),
    dcaCaidaPct: String(bot.dcaCaidaPct),
    dcaMaxOrdenes: String(bot.dcaMaxOrdenes),
    scannerIntervalMs: String(bot.scannerIntervalMs),
    workerHeartbeatMs: String(bot.workerHeartbeatMs),
    marketCapTtlMs: String(bot.marketCapTtlMs),
    timeframe: bot.timeframe,
    scoreMinimo: String(bot.scoreMinimo),
    takeProfitPct: String(bot.takeProfitPct),
    stopLossPct: String(bot.stopLossPct),
    minMarketCapUsd: String(bot.minMarketCapUsd),
    minVolumen24hUsd: String(bot.minVolumen24hUsd),
    maxSpreadPct: String(bot.maxSpreadPct),
    maxCaida24hPct: String(bot.maxCaida24hPct),
    maxPosiciones: String(bot.maxPosiciones),
    comisionSimuladaPct: String(bot.comisionSimuladaPct),
    maxPerdidaDiariaPct: String(bot.maxPerdidaDiariaPct),
    circuitBreakerPct: String(bot.circuitBreakerPct),
    pisoVentaPct: String(bot.pisoVentaPct),
  });

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setGuardando(true);
    setMensaje('');
    setError('');

    try {
      await actualizarConfigBot(bot.id, {
        estrategia: form.estrategia,
        gridNiveles: Number(form.gridNiveles),
        gridRangoPct: Number(form.gridRangoPct),
        dcaCaidaPct: Number(form.dcaCaidaPct),
        dcaMaxOrdenes: Number(form.dcaMaxOrdenes),
        scannerIntervalMs: Number(form.scannerIntervalMs),
        workerHeartbeatMs: Number(form.workerHeartbeatMs),
        marketCapTtlMs: Number(form.marketCapTtlMs),
        timeframe: form.timeframe,
        scoreMinimo: Number(form.scoreMinimo),
        takeProfitPct: Number(form.takeProfitPct),
        stopLossPct: Number(form.stopLossPct),
        minMarketCapUsd: Number(form.minMarketCapUsd),
        minVolumen24hUsd: Number(form.minVolumen24hUsd),
        maxSpreadPct: Number(form.maxSpreadPct),
        maxCaida24hPct: Number(form.maxCaida24hPct),
        maxPosiciones: Number(form.maxPosiciones),
        comisionSimuladaPct: Number(form.comisionSimuladaPct),
        maxPerdidaDiariaPct: Number(form.maxPerdidaDiariaPct),
        circuitBreakerPct: Number(form.circuitBreakerPct),
        pisoVentaPct: Number(form.pisoVentaPct),
        binanceTestnet: bot.modo === 'PAPER',
      });
      setMensaje('Configuración guardada en base de datos.');
      await onGuardado();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Error al guardar configuración.');
    } finally {
      setGuardando(false);
    }
  };

  return (
    <section className={styles.paperConfigBox}>
      <div className={styles.header} style={{ marginBottom: abierto ? '1rem' : 0 }}>
        <div>
          <p className={styles.kpiLabel}>CONFIGURACIÓN COMPLETA DEL BOT (BASE DE DATOS)</p>
          <p className={styles.configLabel}>
            Edita todos los parámetros de Estrategia (AUTO / GRID / DCA / BREAKOUT), Scanner, Executor, Take Profit/Stop Loss e intervalos en vivo sin tocar el .env.
          </p>
        </div>

        <button
          type="button"
          onClick={() => setAbierto((v) => !v)}
          className={styles.btnSecondary}
        >
          {abierto ? 'Ocultar' : 'Mostrar'}
        </button>
      </div>

      {abierto && (
        <form onSubmit={handleSubmit} className={styles.configFormStack}>
          <div className={styles.configGrid}>
            <label className={styles.configLabel}>
              Estrategia
              <select
                value={form.estrategia}
                onChange={(e) =>
                  setForm({
                    ...form,
                    estrategia: e.target.value as typeof form.estrategia,
                  })
                }
                className={styles.configInput}
              >
                <option value="AUTO">AUTO (Inteligente)</option>
                <option value="GRID">GRID (Rangos / Lateral)</option>
                <option value="DCA">DCA (Escalonado)</option>
                <option value="BREAKOUT">BREAKOUT (Tendencia)</option>
              </select>
            </label>

            <label className={styles.configLabel}>
              Grid Niveles (2–10)
              <input
                type="number"
                min="2"
                max="10"
                step="1"
                value={form.gridNiveles}
                onChange={(e) => setForm({ ...form, gridNiveles: e.target.value })}
                className={styles.configInput}
              />
            </label>

            <label className={styles.configLabel}>
              Grid Rango (%)
              <input
                type="number"
                min="1"
                step="0.5"
                value={form.gridRangoPct}
                onChange={(e) => setForm({ ...form, gridRangoPct: e.target.value })}
                className={styles.configInput}
              />
            </label>

            <label className={styles.configLabel}>
              DCA Caída (%)
              <input
                type="number"
                max="-0.5"
                step="0.5"
                value={form.dcaCaidaPct}
                onChange={(e) => setForm({ ...form, dcaCaidaPct: e.target.value })}
                className={styles.configInput}
              />
            </label>

            <label className={styles.configLabel}>
              DCA Máx. Órdenes (1–5)
              <input
                type="number"
                min="1"
                max="5"
                step="1"
                value={form.dcaMaxOrdenes}
                onChange={(e) => setForm({ ...form, dcaMaxOrdenes: e.target.value })}
                className={styles.configInput}
              />
            </label>

            <label className={styles.configLabel}>
              Scanner Interval (ms)
              <input
                type="number"
                min="5000"
                step="1000"
                value={form.scannerIntervalMs}
                onChange={(e) => setForm({ ...form, scannerIntervalMs: e.target.value })}
                className={styles.configInput}
              />
            </label>

            <label className={styles.configLabel}>
              Heartbeat (ms)
              <input
                type="number"
                min="5000"
                step="1000"
                value={form.workerHeartbeatMs}
                onChange={(e) => setForm({ ...form, workerHeartbeatMs: e.target.value })}
                className={styles.configInput}
              />
            </label>

            <label className={styles.configLabel}>
              MarketCap TTL (ms)
              <input
                type="number"
                min="10000"
                step="1000"
                value={form.marketCapTtlMs}
                onChange={(e) => setForm({ ...form, marketCapTtlMs: e.target.value })}
                className={styles.configInput}
              />
            </label>

            <label className={styles.configLabel}>
              Timeframe
              <select
                value={form.timeframe}
                onChange={(e) => setForm({ ...form, timeframe: e.target.value })}
                className={styles.configInput}
              >
                <option value="1m">1m</option>
                <option value="5m">5m</option>
                <option value="15m">15m</option>
                <option value="1h">1h</option>
                <option value="4h">4h</option>
                <option value="1d">1d</option>
              </select>
            </label>

            <label className={styles.configLabel}>
              Score mín.
              <input
                type="number"
                min="1"
                max="100"
                value={form.scoreMinimo}
                onChange={(e) => setForm({ ...form, scoreMinimo: e.target.value })}
                className={styles.configInput}
              />
            </label>

            <label className={styles.configLabel}>
              Take Profit (%)
              <input
                type="number"
                step="0.1"
                min="0.1"
                value={form.takeProfitPct}
                onChange={(e) => setForm({ ...form, takeProfitPct: e.target.value })}
                className={styles.configInput}
              />
            </label>

            <label className={styles.configLabel}>
              Stop Loss (%)
              <input
                type="number"
                step="0.1"
                max="-0.1"
                value={form.stopLossPct}
                onChange={(e) => setForm({ ...form, stopLossPct: e.target.value })}
                className={styles.configInput}
              />
            </label>

            <label className={styles.configLabel}>
              Mín. MarketCap ($)
              <input
                type="number"
                min="0"
                value={form.minMarketCapUsd}
                onChange={(e) => setForm({ ...form, minMarketCapUsd: e.target.value })}
                className={styles.configInput}
              />
            </label>

            <label className={styles.configLabel}>
              Mín. Volumen 24h ($)
              <input
                type="number"
                min="0"
                value={form.minVolumen24hUsd}
                onChange={(e) => setForm({ ...form, minVolumen24hUsd: e.target.value })}
                className={styles.configInput}
              />
            </label>

            <label className={styles.configLabel}>
              Máx. Spread %
              <input
                type="number"
                step="0.01"
                min="0"
                value={form.maxSpreadPct}
                onChange={(e) => setForm({ ...form, maxSpreadPct: e.target.value })}
                className={styles.configInput}
              />
            </label>

            <label className={styles.configLabel}>
              Máx. Caída 24h %
              <input
                type="number"
                step="0.1"
                value={form.maxCaida24hPct}
                onChange={(e) => setForm({ ...form, maxCaida24hPct: e.target.value })}
                className={styles.configInput}
              />
            </label>

            <label className={styles.configLabel}>
              Máx. posiciones
              <input
                type="number"
                min="1"
                value={form.maxPosiciones}
                onChange={(e) => setForm({ ...form, maxPosiciones: e.target.value })}
                className={styles.configInput}
              />
            </label>

            <label className={styles.configLabel}>
              Comisión %
              <input
                type="number"
                step="0.01"
                min="0"
                value={form.comisionSimuladaPct}
                onChange={(e) => setForm({ ...form, comisionSimuladaPct: e.target.value })}
                className={styles.configInput}
              />
            </label>

            <label className={styles.configLabel}>
              Pérdida diaria %
              <input
                type="number"
                step="0.1"
                min="0"
                value={form.maxPerdidaDiariaPct}
                onChange={(e) => setForm({ ...form, maxPerdidaDiariaPct: e.target.value })}
                className={styles.configInput}
              />
            </label>

            <label className={styles.configLabel}>
              Circuit Breaker %
              <input
                type="number"
                step="0.1"
                value={form.circuitBreakerPct}
                onChange={(e) => setForm({ ...form, circuitBreakerPct: e.target.value })}
                className={styles.configInput}
              />
            </label>

            <label className={`${styles.configField} ${styles.configLabel}`}>
              No vender si pérdida &lt; (%)
              <input
                type="number"
                step="0.5"
                max="-0.1"
                value={form.pisoVentaPct}
                onChange={(e) => setForm({ ...form, pisoVentaPct: e.target.value })}
                className={styles.configInput}
              />
            </label>
          </div>

          <div className={styles.configFooter}>
            <button type="submit" disabled={guardando} className={styles.btnPrimary}>
              {guardando ? 'Guardando...' : 'Guardar Toda la Configuración'}
            </button>
            {mensaje && <span className={styles.positive}>{mensaje}</span>}
            {error && <span className={styles.negative}>{error}</span>}
          </div>
        </form>
      )}
    </section>
  );
}