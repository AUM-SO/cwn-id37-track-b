'use client';
import { useState } from 'react';

export default function SubmitForm() {
  const [err, setErr] = useState('');
  const [ok, setOk] = useState('');
  const [busy, setBusy] = useState(false);
  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setErr(''); setOk(''); setBusy(true);
    try {
      const fd = new FormData(e.currentTarget);
      const files = (e.currentTarget.elements.namedItem('files') as HTMLInputElement).files;
      fd.delete('files');
      for (const f of Array.from(files ?? [])) fd.append('files', f, f.name);
      fd.set('urgent', (e.currentTarget.elements.namedItem('urgent') as HTMLInputElement).checked ? '1' : '0');
      const r = await fetch('/api/batches', { method: 'POST', body: fd });
      const j = await r.json().catch(() => ({}));
      if (r.status === 201) { setOk(`ส่งแล้ว ${j.count ?? ''} รายการ`); window.location.href = '/results'; }
      else setErr(j.message ?? `ส่งไม่สำเร็จ (${r.status})`);
    } catch (x) {
      setErr('ส่งไม่สำเร็จ: ' + String(x));
    } finally { setBusy(false); }
  }
  return (
    <form className="sg-form" onSubmit={onSubmit}>
      <label htmlFor="files">เลือกภาพ (JPEG/PNG, 1–30 ไฟล์)</label>
      <input id="files" name="files" type="file" multiple accept=".jpg,.jpeg,.png" data-testid="submit-files" />
      <label><input name="urgent" type="checkbox" data-testid="submit-urgent" /> ด่วน (ไม่เกิน 5 ไฟล์)</label>
      <div className="sg-error" role="alert" data-testid="submit-error">{err}</div>
      <div className="sg-meta" data-testid="submit-ok">{ok}</div>
      <button className="btn" type="submit" disabled={busy} data-testid="submit-send">ส่ง</button>
    </form>
  );
}
