'use client';

import { useState, useEffect, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import {
  obtenerEstadoDashboard,
  cambiarEstadoBot,
  cambiarModoBot,
  configurarCapitalSimulado,
  forzarEscaneoManual,
  type DashboardData,
  reiniciarWorkerConNuevoModo,
} from '@/actions/bot.actions';

export function useBotDashboard(initialData: DashboardData) {
  const router = useRouter();
  const [data, setData] = useState<DashboardData>(initialData);
  const [escaneando, setEscaneando] = useState(false);
  const [actualizandoEstado, setActualizandoEstado] = useState(false);
  const [cambiandoModo, setCambiandoModo] = useState(false);
  const [ultimoRefresco, setUltimoRefresco] = useState<string>('');

  const [montoSimulado, setMontoSimulado] = useState(
    initialData.bot ? String(initialData.bot.capitalAsignado) : '500'
  );
  const [reiniciarAlAplicar, setReiniciarAlAplicar] = useState(false);
  const [guardandoCapital, setGuardandoCapital] = useState(false);
  const [errorCapital, setErrorCapital] = useState('');

  const cargarDatos = useCallback(async () => {
    try {
      const fresh = await obtenerEstadoDashboard();
      setData(fresh);
      setUltimoRefresco(
        new Date().toLocaleTimeString('es-EC', {
          timeZone: 'America/Guayaquil',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
        })
      );
      router.refresh();
    } catch (err) {
      console.error('[UI Polling] Error refrescando dashboard:', err);
    }
  }, [router]);

  useEffect(() => {
    const timer = setInterval(() => {
      void cargarDatos();
    }, 1000);

    return () => clearInterval(timer);
  }, [cargarDatos]);

  useEffect(() => {
    if (data.bot) {
      setMontoSimulado(String(data.bot.capitalAsignado));
    }
  }, [data.bot?.id, data.bot?.capitalAsignado]);

  const handleToggleBot = async () => {
    if (!data.bot) return;
    setActualizandoEstado(true);
    try {
      const siguiente = data.bot.estado === 'ACTIVO' ? 'PAUSADO' : 'ACTIVO';
      await cambiarEstadoBot(data.bot.id, siguiente);
      await cargarDatos();
    } finally {
      setActualizandoEstado(false);
    }
  };

  const handleCambiarModo = async () => {
    if (!data.bot) return;
    const siguienteModo = data.bot.modo === 'PAPER' ? 'LIVE' : 'PAPER';

    setCambiandoModo(true);
    try {
      await cambiarModoBot(data.bot.id, siguienteModo);
      await cargarDatos();
    } finally {
      setCambiandoModo(false);
    }
  };

  const handleReiniciarWorker = async () => {
    if (!data.bot) return;
    const nuevoModo = data.bot.modo === 'LIVE' ? 'LIVE' : 'TESTNET';
    if (!window.confirm(`¿Reiniciar worker con modo ${nuevoModo}? Esto actualizará los sockets.`)) {
      return;
    }
    try {
      await reiniciarWorkerConNuevoModo(data.bot.id, nuevoModo);
      await cargarDatos();
    } catch (err) {
      console.error('[UI] Error reiniciando worker:', err);
    }
  };

  const handleForzarEscaneo = async () => {
    setEscaneando(true);
    try {
      await forzarEscaneoManual();
      await cargarDatos();
    } finally {
      setEscaneando(false);
    }
  };

  const handleGuardarCapitalSimulado = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!data.bot) return;

    const valor = parseFloat(montoSimulado);
    if (!Number.isFinite(valor) || valor <= 0) {
      setErrorCapital('Ingresa un monto válido mayor a 0.');
      return;
    }

    setErrorCapital('');
    setGuardandoCapital(true);
    try {
      await configurarCapitalSimulado(data.bot.id, valor, reiniciarAlAplicar);
      await cargarDatos();
    } catch (err) {
      setErrorCapital(err instanceof Error ? err.message : 'Error al actualizar el saldo.');
    } finally {
      setGuardandoCapital(false);
    }
  };

  // En modo LIVE usa el saldo real de Mainnet; en PAPER usa el saldo simulado en BD (sobre precios de Testnet)
  const esModoLive = data.bot?.modo === 'LIVE';
  const saldoUsdtBinance = data.saldosBinance.find(
    (b) => b.asset.toUpperCase() === 'USDT'
  )?.free;
  const saldoUsdtDb =
    data.portafolio.find((p) => p.activo.toUpperCase() === 'USDT')?.saldoDisponible ??
    data.bot?.capitalAsignado ??
    0;

  const saldoUsdt =
    esModoLive && saldoUsdtBinance !== undefined ? saldoUsdtBinance : saldoUsdtDb;

  const posicionesAbiertas = data.portafolio.filter(
    (p) => p.activo !== 'USDT' && p.saldoDisponible > 0
  );

  const valorEnCriptos = posicionesAbiertas.reduce(
    (acc, p) => acc + p.valorActualUsd,
    0
  );

  const pnlTotal = data.ordenes.reduce(
    (acc, o) => acc + (o.pnlRealizado ?? 0),
    0
  );

  return {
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
    handleToggleBot,
    handleCambiarModo,
    handleForzarEscaneo,
    handleGuardarCapitalSimulado,
    cargarDatos,
    handleReiniciarWorker
  };
}