// build-stamp (FR-12): STUDENT_TAG · AI_MODE · commit สั้น · เวลา UTC · โหมด GPU เพิ่ม instance id (VAST_INSTANCE_ID)
export const metadata = { title: 'VoiceOfCustomer', icons: { icon: '/logo.svg' } };

const COMMIT = (process.env.GIT_COMMIT || process.env.BUILD_COMMIT || 'nogit').slice(0, 7);
export const dynamic = 'force-dynamic'; // the build-stamp shows the server's UTC time of each request

export default function RootLayout({ children }: { children: React.ReactNode }) {
  const mode = process.env.AI_MODE || 'mock';
  const now = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const gpu = mode === 'gpu' ? ` · ${process.env.VAST_INSTANCE_ID || 'no-instance'}` : '';
  return (
    <html lang="th">
      <body>
        {children}
        <footer data-testid="build-stamp" style={{ fontSize: 12, color: '#52606d', padding: 8 }}>
          {process.env.STUDENT_TAG} · {mode} · {COMMIT} · {now}{gpu}
        </footer>
      </body>
    </html>
  );
}
