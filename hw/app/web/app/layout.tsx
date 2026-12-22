const COMMIT = process.env.BUILD_COMMIT || 'nogit';
const BUILT = process.env.BUILD_TIME || new Date().toISOString();

export default function RootLayout({ children }: { children: React.ReactNode }) {
  const gpu = process.env.AI_MODE === 'gpu' ? ` · ${process.env.GPU_INSTANCE_ID ?? ''}` : '';
  return (
    <html lang="th">
      <body>
        {children}
        <footer data-testid="build-stamp" style={{ fontSize: 12, color: '#52606d', padding: 8 }}>
          {process.env.STUDENT_TAG} · {process.env.AI_MODE} · {COMMIT} · {BUILT}{gpu}
        </footer>
      </body>
    </html>
  );
}
