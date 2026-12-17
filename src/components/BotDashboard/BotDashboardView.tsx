'use client';

import type { DashboardData } from '@/actions/bot.actions';
import { useBotDashboard } from './useBotDashboard';
import { BotConfigPanel } from './BotConfigPanel';
import styles from '@/styles/botDashboard.module.css';

interface Props {
  initialData: DashboardData;
}

export function BotDashboardView({ initialData }: Props) {
  const {
    data,
    saldoUsdt,
    posicionesAbiertas,
    valorEnCriptos,
    pnlTotal,
    escaneando,
    actualizandoEstado,
    cambiandoModo,
    ultimoRefresco,
    montoSimulado,
    setMontoSimulado,
    reiniciarAlAplicar,
    setReiniciarAlAplicar,
    guardandoCapital,
    errorCapital,
    cargarDatos,
    handleToggleBot,
    handleForzarEscaneo,
    handleCambiarModo,
    handleGuardarCapitalSimulado,
  } = useBotDashboard(initialData);

  const bot = data.bot;

  if (!bot) {
    return (
      <div className={styles.container}>
        <div className={styles.card}>
          <h2>Worker aún no inicializado</h2>
          <p className={styles.subtitle}>
            Ejecuta <code>npx tsx src/worker.ts</code> para crear el bot inicial y comenzar a escanear el mercado.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.container}>
      <header className={styles.header}>
        <div>
          <h1 className={styles.title}>{bot.nombre}</h1>
          <p className={styles.subtitle}>
            Modo: <strong>{bot.modo}</strong> · Red:{' '}
            <strong>{bot.binanceTestnet ? 'TESTNET' : 'MAINNET (LIVE)'}</strong> · Estado:{' '}
            <strong>{bot.estado}</strong> · Último Heartbeat:{' '}
            <span suppressHydrationWarning>
              {bot.ultimoHeartbeat
                ? new Date(bot.ultimoHeartbeat).toLocaleTimeString('es-EC', {
                    timeZone: 'America/Guayaquil',
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                  })
                : 'Pendiente'}
            </span>
            {ultimoRefresco && ` · UI: ${ultimoRefresco}`}
          </p>
        </div>

        <div className={styles.actions}>
          <button
            type="button"
            onClick={handleForzarEscaneo}
            disabled={escaneando}
            className={styles.btnSecondary}
          >
            {escaneando ? 'Escaneando...' : 'Escanear Ahora'}
          </button>

          <button
            type="button"
            onClick={handleCambiarModo}
            disabled={cambiandoModo}
            className={bot.modo === 'LIVE' ? styles.btnModeLive : styles.btnModePaper}
          >
            {cambiandoModo
              ? 'Cambiando...'
              : bot.modo === 'PAPER'
              ? 'Cambiar a LIVE'
              : 'Volver a PAPER'}
          </button>

          <button
            type="button"
            onClick={handleToggleBot}
            disabled={actualizandoEstado}
            className={bot.estado === 'ACTIVO' ? styles.btnDanger : styles.btnPrimary}
          >
            {bot.estado === 'ACTIVO' ? 'Pausar Bot' : 'Activar Bot'}
          </button>
        </div>
      </header>

      <section className={styles.kpiGrid}>
        <div className={styles.card}>
          <p className={styles.kpiLabel}>
            {bot.modo === 'LIVE'
              ? `Total en Spot (${bot.binanceTestnet ? 'Testnet' : 'Live'})`
              : 'Capital Asignado'}
          </p>
          <p className={styles.kpiValue}>
            $
            {bot.modo === 'LIVE'
              ? data.totalSpotUsd.toFixed(2)
              : bot.capitalAsignado.toFixed(2)}
          </p>
        </div>

        <div className={styles.card}>
          <p className={styles.kpiLabel}>Saldo Disponible (USDT)</p>
          <p className={styles.kpiValue}>${saldoUsdt.toFixed(2)}</p>
        </div>

        <div className={styles.card}>
          <p className={styles.kpiLabel}>PnL Realizado</p>
          <p className={`${styles.kpiValue} ${pnlTotal >= 0 ? styles.positive : styles.negative}`}>
            {pnlTotal >= 0 ? '+' : ''}${pnlTotal.toFixed(2)}
          </p>
        </div>

        <div className={styles.card}>
          <p className={styles.kpiLabel}>Score Mínimo Compra</p>
          <p className={styles.kpiValue}>{bot.scoreMinimo} / 100</p>
        </div>
      </section>

      {bot.modo === 'PAPER' && (
        <form onSubmit={handleGuardarCapitalSimulado} className={styles.paperConfigBox}>
          <div className={styles.paperConfigInfo}>
            <p className={styles.kpiLabel}>Configurar Dinero Ficticio (Simulador PAPER)</p>
            <p className={styles.subtitle}>
              Define cuánto capital virtual (USDT) quieres usar para probar el bot con precios reales.
            </p>
          </div>

          <div className={styles.paperConfigControls}>
            <input
              type="number"
              min="0.01"
              step="any"
              value={montoSimulado}
              onChange={(e) => setMontoSimulado(e.target.value)}
              placeholder="Ej. 15"
              className={styles.inputMoney}
            />

            <label className={styles.checkboxLabel}>
              <input
                type="checkbox"
                checked={reiniciarAlAplicar}
                onChange={(e) => setReiniciarAlAplicar(e.target.checked)}
              />
              Reiniciar historial y posiciones
            </label>

            <button
              type="submit"
              disabled={guardandoCapital}
              className={styles.btnPrimary}
            >
              {guardandoCapital ? 'Guardando...' : 'Aplicar Capital'}
            </button>
          </div>

          {errorCapital && <p className={styles.negative}>{errorCapital}</p>}
        </form>
      )}

      <BotConfigPanel bot={bot} onGuardado={cargarDatos} />

      <div className={styles.mainGrid}>
        <div>
          {bot.modo === 'LIVE' && (() => {
            // Filtrar solo las monedas que tu bot realmente ha operado o tiene en BD
            const activosDelBot = new Set<string>([
              ...posicionesAbiertas.map((p) => p.activo.toUpperCase()),
              ...data.ordenes.map((o) => o.simbolo.replace(/USDT$/i, '').toUpperCase()),
              ...data.historialOrdenesBinance.map((h) => h.symbol.replace(/USDT$/i, '').toUpperCase()),
            ]);

            const saldosRealesBinance = data.saldosBinance.filter(
              (b) => b.asset !== 'USDT' && b.total > 0 && activosDelBot.has(b.asset.toUpperCase())
            );

            return (
              <>
                {/* 1. DIRECTO DE BINANCE (TESTNET O LIVE) — SOLO MONEDAS DEL BOT */}
                <h2 className={styles.sectionTitle}>
                  Posiciones Reales en Binance ({bot.binanceTestnet ? 'Spot Testnet' : 'Cuenta Live'}) —{' '}
                  {saldosRealesBinance.length}
                </h2>
                <div className={styles.tableWrapper}>
                  <table className={styles.table}>
                    <thead>
                      <tr>
                        <th>Activo</th>
                        <th>Disponible (Free)</th>
                        <th>Bloqueado (Locked)</th>
                        <th>Total Real</th>
                        <th>Origen</th>
                      </tr>
                    </thead>
                    <tbody>
                      {saldosRealesBinance.length === 0 ? (
                        <tr>
                          <td colSpan={5}>
                            No hay monedas operadas por el bot con saldo en{' '}
                            {bot.binanceTestnet ? 'Spot Testnet' : 'Binance Live'}.
                          </td>
                        </tr>
                      ) : (
                        saldosRealesBinance.map((b) => (
                          <tr key={b.asset}>
                            <td><strong>{b.asset}</strong></td>
                            <td>{b.free.toFixed(6)}</td>
                            <td>{b.locked.toFixed(6)}</td>
                            <td><strong>{b.total.toFixed(6)}</strong></td>
                            <td><strong>BINANCE {bot.binanceTestnet ? 'TESTNET' : 'LIVE'}</strong></td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>

                {/* 2. DESDE TU BASE DE DATOS LOCAL */}
                <h2 className={styles.sectionTitle}>
                  Posiciones en Base de Datos / Por Vender — {posicionesAbiertas.length} · Valor en Cripto: $
                  {valorEnCriptos.toFixed(2)}
                </h2>
                <div className={styles.tableWrapper}>
                  <table className={styles.table}>
                    <thead>
                      <tr>
                        <th>Par</th>
                        <th>Cantidad</th>
                        <th>Precio Entrada</th>
                        <th>Precio Actual</th>
                        <th>Valor USD</th>
                        <th>PnL Actual</th>
                        <th>Origen</th>
                      </tr>
                    </thead>
                    <tbody>
                      {posicionesAbiertas.length === 0 ? (
                        <tr>
                          <td colSpan={7}>
                            No hay posiciones por vender registradas en la base de datos.
                          </td>
                        </tr>
                      ) : (
                        posicionesAbiertas.map((pos) => (
                          <tr key={pos.activo}>
                            <td><strong>{pos.activo}USDT</strong></td>
                            <td>{pos.saldoDisponible.toFixed(6)}</td>
                            <td>${pos.costoPromedio.toFixed(4)}</td>
                            <td>
                              {pos.precioActual !== null ? `$${pos.precioActual.toFixed(4)}` : '-'}
                            </td>
                            <td><strong>${pos.valorActualUsd.toFixed(2)}</strong></td>
                            <td className={pos.pnlNoRealizado >= 0 ? styles.positive : styles.negative}>
                              {pos.pnlNoRealizado >= 0 ? '+' : ''}${pos.pnlNoRealizado.toFixed(2)} (
                              {pos.pnlPorcentaje >= 0 ? '+' : ''}
                              {pos.pnlPorcentaje}%)
                            </td>
                            <td><strong>BASE DE DATOS</strong></td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </>
            );
          })()}

          {bot.modo !== 'LIVE' && (
            <>
              <h2 className={styles.sectionTitle}>
                Mis Monedas / Posiciones Abiertas ({posicionesAbiertas.length}) · Valor en Cripto: $
                {valorEnCriptos.toFixed(2)}
              </h2>
              <div className={styles.tableWrapper}>
                <table className={styles.table}>
                  <thead>
                    <tr>
                      <th>Moneda</th>
                      <th>Unidades</th>
                      <th>Costo Prom.</th>
                      <th>Precio Actual</th>
                      <th>Valor USD</th>
                      <th>PnL No Realizado</th>
                    </tr>
                  </thead>
                  <tbody>
                    {posicionesAbiertas.length === 0 ? (
                      <tr>
                        <td colSpan={6}>
                          Sin monedas compradas aún. El bot está esperando una señal en USDT.
                        </td>
                      </tr>
                    ) : (
                      posicionesAbiertas.map((pos) => (
                        <tr key={pos.activo}>
                          <td><strong>{pos.activo}</strong></td>
                          <td>{pos.saldoDisponible.toFixed(6)}</td>
                          <td>${pos.costoPromedio.toFixed(4)}</td>
                          <td>
                            {pos.precioActual !== null ? `$${pos.precioActual.toFixed(4)}` : '-'}
                          </td>
                          <td><strong>${pos.valorActualUsd.toFixed(2)}</strong></td>
                          <td className={pos.pnlNoRealizado >= 0 ? styles.positive : styles.negative}>
                            {pos.pnlNoRealizado >= 0 ? '+' : ''}${pos.pnlNoRealizado.toFixed(2)} (
                            {pos.pnlPorcentaje >= 0 ? '+' : ''}
                            {pos.pnlPorcentaje}%)
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </>
          )}

          <h2 className={styles.sectionTitle}>Watchlist del Scanner (Proceso 1 — Binance Dinámico)</h2>
          <div className={styles.tableWrapper}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Par</th>
                  <th>Precio</th>
                  <th>Cambio 24h</th>
                  <th>RSI 14</th>
                  <th>RVOL</th>
                  <th>Score</th>
                  <th>Estado</th>
                  <th>Motivo</th>
                </tr>
              </thead>
              <tbody>
                {data.watchlist.map((w) => {
                  const esBreakout = w.motivo?.includes('BREAKOUT:');
                  return (
                    <tr key={w.id}>
                      <td>
                        <strong>{w.simbolo}</strong>
                        {esBreakout && <span className={styles.badgeBreakout}>BREAKOUT</span>}
                      </td>
                      <td>${w.precioActual.toFixed(4)}</td>
                      <td
                        className={
                          (w.cambio24hPct ?? 0) >= 0 ? styles.positive : styles.negative
                        }
                      >
                        {w.cambio24hPct !== null
                          ? `${w.cambio24hPct >= 0 ? '+' : ''}${w.cambio24hPct.toFixed(2)}%`
                          : '-'}
                      </td>
                      <td>{w.rsi14 ?? '-'}</td>
                      <td>{w.rvol ? `${w.rvol}x` : '-'}</td>
                      <td><strong>{w.score}</strong></td>
                      <td>
                        <span
                          className={
                            w.estado === 'CANDIDATA'
                              ? styles.badgeCandidata
                              : w.estado === 'OBSERVANDO'
                              ? styles.badgeObservando
                              : styles.badgeDescartada
                          }
                        >
                          {w.estado}
                        </span>
                      </td>
                      <td>{w.motivo}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <h2 className={styles.sectionTitle}>Historial de Órdenes (Proceso 2)</h2>
          <div className={styles.tableWrapper}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Fecha</th>
                  <th>Par</th>
                  <th>Lado</th>
                  <th>Precio</th>
                  <th>Total USDT</th>
                  <th>Comisión</th>
                  <th>PnL</th>
                  <th>Motivo</th>
                </tr>
              </thead>
              <tbody>
                {data.ordenes.length === 0 ? (
                  <tr>
                    <td colSpan={8}>Sin órdenes ejecutadas todavía.</td>
                  </tr>
                ) : (
                  data.ordenes.map((o) => (
                    <tr key={o.id}>
                      <td suppressHydrationWarning>
                        {new Date(o.creadoEn).toLocaleString('es-EC', {
                          timeZone: 'America/Guayaquil',
                        })}
                      </td>
                      <td><strong>{o.simbolo}</strong></td>
                      <td className={o.lado === 'BUY' ? styles.positive : styles.negative}>
                        {o.lado}
                      </td>
                      <td>${o.precioEjecucion.toFixed(4)}</td>
                      <td>${o.totalUsdt.toFixed(2)}</td>
                      <td>${o.comisionUsdt.toFixed(4)}</td>
                      <td className={(o.pnlRealizado ?? 0) >= 0 ? styles.positive : styles.negative}>
                        {o.pnlRealizado !== null ? `$${o.pnlRealizado.toFixed(2)}` : '-'}
                      </td>
                      <td>{o.motivoSenal}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {/* 3. HISTORIAL REAL DE ÓRDENES EJECUTADAS EN BINANCE */}
          <h2 className={styles.sectionTitle}>
            Historial Real en Binance ({bot.binanceTestnet ? 'Spot Testnet' : 'Cuenta Live'}) —{' '}
            {data.historialOrdenesBinance.length}
          </h2>
          <div className={styles.tableWrapper}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Par</th>
                  <th>Order ID</th>
                  <th>Client Order ID</th>
                  <th>Ejecutado</th>
                  <th>Total USDT</th>
                  <th>Estado</th>
                </tr>
              </thead>
              <tbody>
                {data.historialOrdenesBinance.length === 0 ? (
                  <tr>
                    <td colSpan={6}>
                      Sin historial consultado en Binance todavía.
                    </td>
                  </tr>
                ) : (
                  data.historialOrdenesBinance.map((ord) => (
                    <tr key={`${ord.symbol}-${ord.orderId}`}>
                      <td><strong>{ord.symbol}</strong></td>
                      <td>{ord.orderId}</td>
                      <td>{ord.clientOrderId}</td>
                      <td>{Number(ord.executedQty).toFixed(6)}</td>
                      <td>${Number(ord.cummulativeQuoteQty).toFixed(2)}</td>
                      <td><strong>{ord.status}</strong></td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>

        <aside>
          <h2 className={styles.sectionTitle}>Logs en Vivo</h2>
          <div className={styles.logsPanel}>
            {data.logs.length === 0 ? (
              <span className={styles.subtitle}>Esperando actividad del worker...</span>
            ) : (
              data.logs.map((log) => (
                <div key={log.id} className={styles.logItem}>
                  <span className={styles.logTime} suppressHydrationWarning>
                    {new Date(log.creadoEn).toLocaleTimeString('es-EC', {
                      timeZone: 'America/Guayaquil',
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                    })}
                  </span>
                  <strong
                    className={
                      log.nivel === 'SUCCESS'
                        ? styles.logSUCCESS
                        : log.nivel === 'WARN'
                        ? styles.logWARN
                        : log.nivel === 'ERROR'
                        ? styles.logERROR
                        : styles.logINFO
                    }
                  >
                    [{log.proceso}]
                  </strong>{' '}
                  <span>{log.mensaje}</span>
                </div>
              ))
            )}
          </div>
        </aside>
      </div>
    </div>
  );
}