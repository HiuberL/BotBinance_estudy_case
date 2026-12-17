import { Suspense } from 'react';
import { connection } from 'next/server';
import { obtenerEstadoDashboard } from '@/actions/bot.actions';
import { BotDashboardView } from '@/components/BotDashboard/BotDashboardView';

async function ContenidoDashboard() {
  await connection();
  const initialData = await obtenerEstadoDashboard();
  return <BotDashboardView initialData={initialData} />;
}

export default function HomePage() {
  return (
    <Suspense fallback={<div style={{ padding: '2rem', color: '#a1a1aa' }}>Cargando panel del bot...</div>}>
      <ContenidoDashboard />
    </Suspense>
  );
}