export function testApiAllowed(req: Request): Response | null {
  if (process.env.ENABLE_TEST_API !== '1') return new Response('Not Found', { status: 404 });
  if (req.headers.get('x-test-key') !== (process.env.TEST_KEY ?? 'hw-test-key')) {
    return Response.json({ error: 'FORBIDDEN', message: 'X-Test-Key ไม่ถูกต้อง' }, { status: 403 });
  }
  return null;
}
