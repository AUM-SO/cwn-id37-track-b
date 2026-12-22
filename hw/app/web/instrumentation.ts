export async function register() {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  const { boot } = await import('./lib/boot');
  await boot();
  const { startDispatcher } = await import('./dispatcher');
  startDispatcher();
}
