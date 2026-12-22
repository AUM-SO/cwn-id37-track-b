/**
 * Unit tests for web/lib/rules.ts, access.ts, report.ts (+ auth helpers).
 * Covers every boundary value of TEST-DATA.md §1–2 in mode 0, and the mode-1 deviations.
 *
 * Run from web/:  node --import ./tests/ts-resolve.mjs --test tests/*.test.ts
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  type Answer,
  type BatchFile,
  type ModelStatus,
  BATCH_MAX,
  CSV_COLUMNS,
  MAX_FILE_BYTES,
  URGENT_BATCH_MAX,
  answerFromRaw,
  checkBatch,
  checkOverride,
  checkQueue,
  codePointLength,
  detectImageType,
  evaluateStatus,
  formatOkRate,
  isRed,
  maskAlertMin,
  okRateTenths,
  overrideReasonOk,
  parseRuleMode,
  queueCap,
  retryAfterSeconds,
  vestIsWarn,
} from '../lib/rules';
import { can, decide, homePath, pageAccess, unitCondition, unitScope, visiblePages } from '../lib/access';
import { bangkokDate, buildReport, reportDateOrToday, toCsv, type ReportItem } from '../lib/report';
import { hashPassword, hashToken, verifyPassword, type SessionUser } from '../lib/auth';

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '..');

/** Same naming as the mock: p<P>_nh<NH>_nm<NM>_nv<NV>[suffix] · anything else = p3_nh0_nm0_nv0. */
function answerOf(filename: string): Answer {
  const m = /^p(\d+)_nh(\d+)_nm(\d+)_nv(\d+)/.exec(filename);
  if (!m) return { P: 3, NH: 0, NM: 0, NV: 0 };
  return { P: Number(m[1]), NH: Number(m[2]), NM: Number(m[3]), NV: Number(m[4]) };
}

// TEST-DATA.md §1 — [test case, file, expected (mode 0)]
const STATUS_CASES: ReadonlyArray<[string, string, ModelStatus]> = [
  ['TC-R1-1', 'p5_nh0_nm0_nv0.jpg', 'OK'],
  ['TC-R1-2', 'p5_nh1_nm0_nv0.jpg', 'ALERT'],
  ['TC-R1-3', 'p5_nh2_nm0_nv0.jpg', 'ALERT'],
  ['TC-R2-1', 'p5_nh0_nm0_nv0_b.jpg', 'OK'],
  ['TC-R2-2', 'p5_nh0_nm1_nv0.jpg', 'WARN'],
  ['TC-R2-3', 'p5_nh0_nm2_nv0.jpg', 'ALERT'],
  ['TC-R2-4', 'p5_nh0_nm3_nv0.jpg', 'ALERT'],
  ['TC-R3-1', 'p4_nh0_nm0_nv1.jpg', 'WARN'],
  ['TC-R3-2', 'p4_nh0_nm0_nv2.jpg', 'WARN'],
  ['TC-R3-3', 'p4_nh0_nm0_nv3.jpg', 'ALERT'],
  ['TC-R4-1', 'p0_nh0_nm0_nv0.jpg', 'INVALID'],
  ['TC-R4-2', 'p1_nh0_nm0_nv0.jpg', 'OK'],
  ['TC-R4-3', 'p2_nh0_nm0_nv0.jpg', 'OK'],
  ['TC-R4-4', 'p15_nh0_nm0_nv0.jpg', 'OK'],
  ['TC-R4-5', 'p16_nh0_nm0_nv0.jpg', 'INVALID'],
  ['TC-R4-6', 'p17_nh0_nm0_nv0.jpg', 'INVALID'],
  ['TC-PRI-1', 'p16_nh1_nm0_nv0.jpg', 'INVALID'],
  ['TC-PRI-2', 'p5_nh0_nm1_nv3.jpg', 'ALERT'],
  ['TC-PRI-3', 'p5_nh0_nm1_nv0.jpg', 'WARN'],
  ['TC-MOCK-1', 'gate.jpg', 'OK'],
  ['TC-G5-1', 'p2_nh0_nm0_nv0_fail2.jpg', 'OK'],
];

/** Mode-1 results that differ from mode 0 (everything else must stay identical). */
const MODE1_DIFF: Readonly<Record<string, ModelStatus>> = {
  'TC-R2-3': 'WARN',
  'TC-R3-2': 'ALERT',
};

const JPEG_HEAD = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]);
const PNG_HEAD = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const GIF_HEAD = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);

function jpgs(n: number, size = 1000): BatchFile[] {
  return Array.from({ length: n }, (_, i) => ({
    name: `gate_${String(i + 1).padStart(2, '0')}.jpg`,
    size,
    head: JPEG_HEAD,
  }));
}

const staff1: SessionUser = { id: 1, username: 'staff1', role: 'staff', unit: 'U1' };
const staff2: SessionUser = { id: 2, username: 'staff2', role: 'staff', unit: 'U2' };
const reviewer1: SessionUser = { id: 3, username: 'reviewer1', role: 'reviewer', unit: null };
const admin1: SessionUser = { id: 4, username: 'admin1', role: 'admin', unit: null };

// ---------------------------------------------------------------------------

describe('R1–R4 + G7 (mode 0)', () => {
  for (const [tc, file, expected] of STATUS_CASES) {
    test(`${tc} ${file} → ${expected}`, () => {
      assert.equal(evaluateStatus(answerOf(file), 0), expected);
    });
  }

  test('R3 compares with integers (NV*100 vs 50*P), not floats', () => {
    assert.equal(vestIsWarn(2, 4, 0), true); // exactly 50 %
    assert.equal(vestIsWarn(3, 6, 0), true); // exactly 50 %
    assert.equal(vestIsWarn(7, 13, 0), false); // 53.8 %
    assert.equal(evaluateStatus({ P: 6, NH: 0, NM: 0, NV: 3 }, 0), 'WARN');
    assert.equal(evaluateStatus({ P: 6, NH: 0, NM: 0, NV: 4 }, 0), 'ALERT');
  });

  test('G7 priority INVALID > ALERT > WARN > OK', () => {
    assert.equal(evaluateStatus({ P: 0, NH: 3, NM: 3, NV: 3 }, 0), 'INVALID');
    assert.equal(evaluateStatus({ P: 5, NH: 1, NM: 1, NV: 1 }, 0), 'ALERT');
    assert.equal(evaluateStatus({ P: 5, NH: 0, NM: 1, NV: 1 }, 0), 'WARN');
  });

  test('malformed answer → INVALID', () => {
    assert.equal(evaluateStatus(null, 0), 'INVALID');
    assert.equal(evaluateStatus({ P: 5, NH: -1, NM: 0, NV: 0 }, 0), 'INVALID');
    assert.equal(evaluateStatus({ P: 5.5, NH: 0, NM: 0, NV: 0 }, 0), 'INVALID');
    assert.equal(evaluateStatus({ P: '5', NH: 0, NM: 0, NV: 0 }, 0), 'INVALID');
  });

  test('answerFromRaw counts only the 4 classes at conf ≥ conf_threshold', () => {
    const raw = {
      conf_threshold: 0.25,
      imgsz: 640,
      boxes: [
        { cls: 'Person', conf: 0.9, xyxy: [0, 0, 1, 1] },
        { cls: 'Person', conf: 0.25, xyxy: [0, 0, 1, 1] },
        { cls: 'Person', conf: 0.2499, xyxy: [0, 0, 1, 1] },
        { cls: 'NO-Hardhat', conf: 0.8123, xyxy: [12, 40, 118, 96] },
        { cls: 'NO-Mask', conf: 0.3, xyxy: [0, 0, 1, 1] },
        { cls: 'NO-Safety Vest', conf: 0.5, xyxy: [0, 0, 1, 1] },
        { cls: 'Hardhat', conf: 0.99, xyxy: [0, 0, 1, 1] },
      ],
    };
    assert.deepEqual(answerFromRaw(raw), { P: 2, NH: 1, NM: 1, NV: 1 });
    assert.equal(answerFromRaw({ boxes: 'x' }), null);
  });
});

describe('G1–G3 batch checks', () => {
  test('TC-G1-1…4: 29 accept · 30 accept · 31 reject · 0 reject', () => {
    assert.equal(checkBatch(jpgs(29), false).ok, true);
    assert.equal(checkBatch(jpgs(30), false).ok, true);
    const r31 = checkBatch(jpgs(31), false);
    assert.equal(r31.ok, false);
    assert.equal(!r31.ok && r31.status, 400);
    assert.equal(checkBatch([], false).ok, false);
    assert.equal(BATCH_MAX, 30);
  });

  test('TC-G2-1…4: 5,242,879 accept · 5,242,880 accept · 5,242,881 reject batch · .gif rejects batch', () => {
    assert.equal(MAX_FILE_BYTES, 5_242_880);
    const one = (size: number) => [...jpgs(2), { name: 'big.jpg', size, head: JPEG_HEAD }];
    assert.equal(checkBatch(one(5_242_879), false).ok, true);
    assert.equal(checkBatch(one(5_242_880), false).ok, true);
    const over = checkBatch(one(5_242_881), false);
    assert.equal(over.ok, false);
    assert.equal(!over.ok && over.file, 'big.jpg');
    const gif = checkBatch([...jpgs(3), { name: 'gate.gif', size: 100, head: GIF_HEAD }], false);
    assert.equal(gif.ok, false);
    // GIF bytes renamed to .jpg are still rejected (magic bytes)
    assert.equal(checkBatch([{ name: 'gate.jpg', size: 100, head: GIF_HEAD }], false).ok, false);
    assert.equal(checkBatch([{ name: 'gate.PNG', size: 100, head: PNG_HEAD }], false).ok, true);
  });

  test('detectImageType', () => {
    assert.equal(detectImageType(JPEG_HEAD), 'jpeg');
    assert.equal(detectImageType(PNG_HEAD), 'png');
    assert.equal(detectImageType(GIF_HEAD), null);
    assert.equal(detectImageType(new Uint8Array()), null);
  });

  test('TC-G3-1…3: urgent 4 accept · 5 accept · 6 reject', () => {
    assert.equal(URGENT_BATCH_MAX, 5);
    assert.equal(checkBatch(jpgs(4), true).ok, true);
    assert.equal(checkBatch(jpgs(5), true).ok, true);
    const r6 = checkBatch(jpgs(6), true);
    assert.equal(r6.ok, false);
    assert.equal(!r6.ok && r6.code, 'URGENT_TOO_LARGE');
    assert.equal(checkBatch(jpgs(6), false).ok, true); // limit is for urgent only
  });
});

describe('G6 queue capacity (mode 0)', () => {
  test('TC-G6-1…4: P=170 + 29 · 30 accept · 31 → 429 Retry-After 60 · urgent accepted', () => {
    assert.deepEqual(checkQueue(170, 29, false, 0), { ok: true });
    assert.deepEqual(checkQueue(170, 30, false, 0), { ok: true });
    const r = checkQueue(170, 31, false, 0);
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.status, 429);
    assert.equal(!r.ok && r.retryAfter, 60);
    assert.deepEqual(checkQueue(201, 1, true, 0), { ok: true });
    assert.deepEqual(checkQueue(10_000, 5, true, 0), { ok: true });
  });

  test('Retry-After = max(60, ceil((P+n-200)/8)*60)', () => {
    assert.equal(retryAfterSeconds(200, 1, 0), 60);
    assert.equal(retryAfterSeconds(200, 8, 0), 60);
    assert.equal(retryAfterSeconds(200, 9, 0), 120);
    assert.equal(retryAfterSeconds(200, 30, 0), 240);
    assert.equal(retryAfterSeconds(190, 30, 0), 180); // over 20 → 3 min
  });
});

describe('G8 override reason', () => {
  test('TC-G8-1…3: 9 reject · 10 accept · 11 accept · padded 9 reject', () => {
    assert.equal(overrideReasonOk('shadow ab'), false);
    assert.equal(overrideReasonOk('shadow abc'), true);
    assert.equal(overrideReasonOk('shadow abcd'), true);
    assert.equal(overrideReasonOk('  shadow ab  '), false);
    assert.equal(codePointLength('  shadow ab  '), 9);
  });

  test('counts Unicode code points, not UTF-16 units', () => {
    assert.equal(codePointLength('😀'.repeat(9)), 9); // 18 UTF-16 units
    assert.equal(overrideReasonOk('😀'.repeat(9)), false);
    assert.equal(overrideReasonOk('😀'.repeat(10)), true);
    assert.equal(codePointLength('ผิดพลาด'), 7);
  });

  test('checkOverride validates status and returns the trimmed reason', () => {
    assert.deepEqual(checkOverride('OK', '  shadow abc  '), { ok: true, status: 'OK', reason: 'shadow abc' });
    assert.equal(checkOverride('ERROR', 'shadow abcd').ok, false);
    assert.equal(checkOverride('ok', 'shadow abcd').ok, false);
    assert.equal(checkOverride('WARN', 'short').ok, false);
    assert.equal(checkOverride('WARN', 12345678901).ok, false);
  });
});

describe('G9 / G10 ok rate and red', () => {
  test('TC-G9-1…3: 9/10 → 90.0 not red · 8/9 → 88.9 red · denominator 0 → NA', () => {
    assert.equal(formatOkRate(9, 0, 1), '90.0');
    assert.equal(isRed(9, 0, 1), false);
    assert.equal(formatOkRate(8, 0, 1), '88.9');
    assert.equal(isRed(8, 0, 1), true);
    assert.equal(formatOkRate(0, 0, 0), 'NA');
    assert.equal(okRateTenths(0, 0, 0), null);
    assert.equal(isRed(0, 0, 0), false);
  });

  test('G10 boundary 89.9 red · 90.0 not · 90.1 not', () => {
    assert.equal(formatOkRate(899, 101, 0), '89.9');
    assert.equal(isRed(899, 101, 0), true);
    assert.equal(formatOkRate(900, 100, 0), '90.0');
    assert.equal(isRed(900, 100, 0), false);
    assert.equal(formatOkRate(901, 99, 0), '90.1');
    assert.equal(isRed(901, 99, 0), false);
  });

  test('G9 rounds half up (not banker’s / float error)', () => {
    assert.equal(formatOkRate(1, 15, 0), '6.3'); // 6.25
    assert.equal(formatOkRate(3, 13, 0), '18.8'); // 18.75
    assert.equal(formatOkRate(1, 7, 0), '12.5');
    assert.equal(formatOkRate(1, 2, 0), '33.3');
    assert.equal(formatOkRate(2, 1, 0), '66.7');
    assert.equal(formatOkRate(5, 0, 0), '100.0');
    assert.equal(formatOkRate(0, 3, 0), '0.0');
  });
});

describe('G11 CSV / report aggregation', () => {
  const date = '2026-12-21';

  test('report lines follow post-override status and ignore INVALID/ERROR in the rate', () => {
    const items: ReportItem[] = [
      ...Array.from({ length: 9 }, () => ({ unit: 'U1', status: 'OK' })),
      { unit: 'U1', status: 'ALERT' },
      { unit: 'U1', status: 'INVALID' },
      { unit: 'U1', status: 'ERROR' },
      { unit: 'U1', status: 'pending' },
      { unit: 'U2', status: 'INVALID' },
    ];
    const lines = buildReport(date, items, ['U1', 'U2', 'U3']);
    assert.deepEqual(
      lines.map((l) => [l.unit, l.total, l.ok, l.warn, l.alert, l.invalid, l.error, l.okRate, l.red]),
      [
        ['U1', 12, 9, 0, 1, 1, 1, '90.0', false],
        ['U2', 1, 0, 0, 0, 1, 0, 'NA', false],
        ['U3', 0, 0, 0, 0, 0, 0, 'NA', false],
      ],
    );
  });

  test('TC-G11-1: CSV header and numbers match report rows', () => {
    const lines = buildReport(date, [
      ...Array.from({ length: 8 }, () => ({ unit: 'U1', status: 'OK' })),
      { unit: 'U1', status: 'ALERT' },
    ]);
    const csv = toCsv(lines);
    const [header, row, end] = csv.split('\n');
    assert.equal(header, 'date,unit,total,ok,warn,alert,invalid,error,ok_rate');
    assert.equal(header, CSV_COLUMNS.join(','));
    assert.equal(row, '2026-12-21,U1,9,8,0,1,0,0,88.9');
    assert.equal(end, '');
    assert.equal(lines[0].red, true);
  });

  test('day is the Asia/Bangkok calendar day', () => {
    assert.equal(bangkokDate(new Date('2026-12-21T16:59:59Z')), '2026-12-21');
    assert.equal(bangkokDate(new Date('2026-12-21T17:00:00Z')), '2026-12-22');
    assert.equal(reportDateOrToday('2026-02-30', new Date('2026-12-21T17:00:00Z')), '2026-12-22');
    assert.equal(reportDateOrToday('2026-12-01'), '2026-12-01');
    assert.equal(reportDateOrToday("2026-12-01'; DROP TABLE items"), bangkokDate());
  });
});

describe('G12 access', () => {
  test('TC-G12-1: staff2 does not see U1', () => {
    assert.equal(unitScope(staff2), 'U2');
    assert.equal(decide(staff2, 'results.view', 'U1').ok, false);
    assert.deepEqual(decide(staff2, 'results.view', 'U1'), { ok: false, status: 404 });
    assert.equal(can(staff1, 'results.view', 'U1'), true);
    const params: unknown[] = [];
    assert.equal(unitCondition(staff2, 'u.site_code', params), ' AND u.site_code = $1');
    assert.deepEqual(params, ['U2']);
    assert.equal(unitCondition(reviewer1, 'u.site_code', []), '');
  });

  test('TC-G12-2: admin1 cannot submit', () => {
    assert.deepEqual(decide(admin1, 'batch.submit'), { ok: false, status: 403 });
    assert.equal(pageAccess(admin1, '/submit'), 'forbidden');
    assert.equal(can(reviewer1, 'batch.submit'), false);
    assert.equal(can(staff1, 'batch.submit'), true);
  });

  test('TC-G12-3: staff1 cannot open /telemetry', () => {
    assert.equal(pageAccess(staff1, '/telemetry'), 'forbidden');
    assert.equal(pageAccess(null, '/telemetry'), 'login');
    assert.equal(pageAccess(admin1, '/telemetry'), 'allow');
  });

  test('reviewer: all units, override, report · admin: telemetry only', () => {
    assert.equal(can(reviewer1, 'results.view', 'U1'), true);
    assert.equal(can(reviewer1, 'results.view', 'U2'), true);
    assert.equal(can(reviewer1, 'item.override', 'U2'), true);
    assert.equal(can(reviewer1, 'report.view'), true);
    assert.equal(can(reviewer1, 'report.export'), true);
    assert.equal(can(staff1, 'item.override', 'U1'), false);
    assert.equal(can(staff1, 'report.view'), false);
    assert.deepEqual(visiblePages(admin1), ['/telemetry']);
    assert.deepEqual(visiblePages(staff1), ['/submit', '/results']);
    assert.deepEqual(visiblePages(reviewer1), ['/results', '/report']);
    assert.deepEqual(decide(null, 'results.view'), { ok: false, status: 401 });
    assert.equal(pageAccess(null, '/login'), 'allow');
    assert.equal(pageAccess(null, '/results?x=1'), 'login');
    assert.equal(homePath('staff'), '/submit');
    assert.equal(homePath('reviewer'), '/results');
    assert.equal(homePath('admin'), '/telemetry');
  });
});

describe('auth helpers', () => {
  test('scrypt hash round trip', () => {
    const h = hashPassword('Hw-test-pass');
    assert.match(h, /^scrypt\$16384\$8\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    assert.equal(verifyPassword('Hw-test-pass', h), true);
    assert.equal(verifyPassword('hw-test-pass', h), false);
    assert.equal(verifyPassword('Hw-test-pass', null), false);
    assert.equal(verifyPassword('Hw-test-pass', 'Hw-test-pass'), false);
    assert.equal(verifyPassword('Hw-test-pass', 'scrypt$x$y$z$a$b'), false);
  });

  test('session token hash is sha256 hex', () => {
    assert.match(hashToken('abc'), /^[0-9a-f]{64}$/);
    assert.equal(hashToken('abc'), hashToken('abc'));
  });
});

// ---------------------------------------------------------------------------
// Mode 1: exactly three rules differ at one boundary each; all other boundaries unchanged.
// ---------------------------------------------------------------------------

describe('mode 1', () => {
  test('parseRuleMode', () => {
    assert.equal(parseRuleMode('1'), 1);
    assert.equal(parseRuleMode(' 1 '), 1);
    assert.equal(parseRuleMode('0'), 0);
    assert.equal(parseRuleMode(undefined), 0);
    assert.equal(parseRuleMode('true'), 0);
  });

  for (const [tc, file, expected0] of STATUS_CASES) {
    const expected1 = MODE1_DIFF[tc] ?? expected0;
    test(`${tc} ${file} → ${expected1}`, () => {
      assert.equal(evaluateStatus(answerOf(file), 1), expected1);
    });
  }

  test('R2 line NM=2: nm1 WARN · nm2 WARN · nm3 ALERT', () => {
    assert.equal(maskAlertMin(1), 3);
    assert.equal(maskAlertMin(0), 2);
    assert.equal(evaluateStatus({ P: 5, NH: 0, NM: 1, NV: 0 }, 1), 'WARN');
    assert.equal(evaluateStatus({ P: 5, NH: 0, NM: 2, NV: 0 }, 1), 'WARN');
    assert.equal(evaluateStatus({ P: 5, NH: 0, NM: 3, NV: 0 }, 1), 'ALERT');
  });

  test('R3 line 50%: 25% WARN · 50% ALERT · 75% ALERT', () => {
    assert.equal(vestIsWarn(1, 4, 1), true);
    assert.equal(vestIsWarn(2, 4, 1), false);
    assert.equal(vestIsWarn(3, 4, 1), false);
  });

  test('G6 line 200: 199 accept · 200 → 429 · 201 → 429 · urgent accepted', () => {
    assert.equal(queueCap(1), 199);
    assert.deepEqual(checkQueue(170, 29, false, 1), { ok: true });
    const r200 = checkQueue(170, 30, false, 1);
    assert.equal(r200.ok, false);
    assert.equal(!r200.ok && r200.retryAfter, 60);
    assert.equal(checkQueue(170, 31, false, 1).ok, false);
    assert.deepEqual(checkQueue(170, 31, true, 1), { ok: true });
  });

  test('other rules unchanged in mode 1 (G1–G3, G8–G10)', () => {
    // G1–G3 and G8–G10 take no mode argument: one code path in both modes.
    assert.equal(retryAfterSeconds(200, 9, 1), 120); // formula itself unchanged, only the cap
    assert.equal(checkBatch(jpgs(30), false).ok, true);
    assert.equal(checkBatch(jpgs(31), false).ok, false);
    assert.equal(checkBatch(jpgs(5), true).ok, true);
    assert.equal(checkBatch(jpgs(6), true).ok, false);
    assert.equal(overrideReasonOk('shadow abc'), true);
    assert.equal(formatOkRate(9, 0, 1), '90.0');
  });

  test('BUG_MODE env is read by rules.ts (child processes with BUG_MODE=0/1)', () => {
    const hook = pathToFileURL(path.join(here, 'ts-resolve.mjs')).href;
    const rules = pathToFileURL(path.join(webRoot, 'lib', 'rules.ts')).href;
    const code =
      `const r = await import(${JSON.stringify(rules)});` +
      `console.log(JSON.stringify([r.MODE, r.MASK_ALERT_MIN, r.QUEUE_CAP,` +
      ` r.evaluateStatus({P:5,NH:0,NM:2,NV:0}), r.evaluateStatus({P:4,NH:0,NM:0,NV:2}),` +
      ` r.checkQueue(170,30,false).ok]))`;
    const run = (bug: string) =>
      JSON.parse(
        execFileSync(process.execPath, ['--import', hook, '--input-type=module', '-e', code], {
          env: { ...process.env, BUG_MODE: bug },
          encoding: 'utf8',
        }),
      );
    assert.deepEqual(run('0'), [0, 2, 200, 'ALERT', 'WARN', true]);
    assert.deepEqual(run('1'), [1, 3, 199, 'WARN', 'ALERT', false]);
  });
});

describe('single source', () => {
  function files(dir: string): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === '.next' || name === 'tests') continue;
      const p = path.join(dir, name);
      if (statSync(p).isDirectory()) out.push(...files(p));
      else if (/\.(ts|tsx|mjs|js)$/.test(name)) out.push(p);
    }
    return out;
  }

  test('BUG_MODE is read only in lib/rules.ts', () => {
    const offenders = files(webRoot)
      .filter((f) => path.relative(webRoot, f) !== path.join('lib', 'rules.ts'))
      .filter((f) => /BUG_MODE/.test(readFileSync(f, 'utf8')))
      .map((f) => path.relative(webRoot, f));
    assert.deepEqual(offenders, []);
  });
});
