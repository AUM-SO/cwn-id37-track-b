'use client';
import { useState } from 'react';

// ส่งข้อความลูกค้า 1 บรรทัด = 1 ข้อความ (FR-02) · ตรวจ G1 G2 G3 G6 ที่ /api/batches
export default function SubmitForm() {
  const [err, setErr] = useState('');
  const [ok, setOk] = useState('');
  const [busy, setBusy] = useState(false);
  async function onSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setErr(''); setOk(''); setBusy(true);
    try {
      const form = e.currentTarget;
      const text = (form.elements.namedItem('text') as HTMLTextAreaElement).value;
      const urgent = (form.elements.namedItem('urgent') as HTMLInputElement).checked;
      const r = await fetch('/api/batches', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, urgent }),
      });
      const j = await r.json().catch(() => ({}));
      if (r.status === 201) { setOk(`ส่งแล้ว ${j.count ?? ''} ข้อความ`); window.location.href = '/results'; }
      else setErr(j.message ?? `ส่งไม่สำเร็จ (${r.status})`);
    } catch (x) {
      setErr('ส่งไม่สำเร็จ: ' + String(x));
    } finally { setBusy(false); }
  }
  return (
    <form className="sg-form" onSubmit={onSubmit}>
      <label htmlFor="text">ข้อความลูกค้า บรรทัดละ 1 ข้อความ (1–30 บรรทัด · บรรทัดละ 1–500 ตัวอักษร)</label>
      <textarea id="text" name="text" rows={12} data-testid="submit-text"
        style={{ width: '100%', boxSizing: 'border-box', font: 'inherit', padding: 6 }} />
      <label><input name="urgent" type="checkbox" data-testid="submit-urgent" /> ด่วน (ไม่เกิน 5 ข้อความ)</label>
      <div className="sg-error" role="alert" data-testid="submit-error">{err}</div>
      <div className="sg-meta" data-testid="submit-ok">{ok}</div>
      <button className="btn" type="submit" disabled={busy} data-testid="submit-send">ส่ง</button>
    </form>
  );
}
