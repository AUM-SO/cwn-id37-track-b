/**
 * Unit tests for web/lib/rules.ts, access.ts, report.ts (+ auth helpers).
 * Covers every boundary value of TEST-DATA.md §1–2 with BUG_MODE 0, and the BUG_MODE 1 deviations.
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
  type Lane,
  type ModelStatus,
  BATCH_MAX,
  CSV_COLUMNS,
  MAX_ATTEMPTS,
  RED_BELOW,
  RED_BELOW_TENTHS,
  TEXT_MAX,
  URGENT_BATCH_MAX,
  URGENT_STREAK_MAX,
  attemptFailed,
  checkBatch,
  checkOverride,
  checkQueue,
  codePointLength,
  evaluateMockLine,
  evaluateStatus,
  formatOkRate,
  isRed,
  mockAnswer,
  negAlertMin,
  nextLane,
  nextUrgentStreak,
  okRateTenths,
  overrideReasonOk,
  parseAnswer,
  parseRuleMode,
  queueCap,
  retryAfterSeconds,
  splitText,
  stateAfterFailure,
  stripMockPrefix,
  textLength,
  unsureBelow,
} from '../lib/rules';
import { can, decide, homePath, pageAccess, unitCondition, unitScope, visiblePages } from '../lib/access';
import { bangkokDate, buildReport, csvFilename, reportDateOrToday, toCsv, type ReportItem } from '../lib/report';
import { hashPassword, hashToken, verifyPassword, type SessionUser } from '../lib/auth';

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, '..');

// TEST-DATA.md §1 — [test case, line, expected (BUG_MODE 0)]
const STATUS_CASES: ReadonlyArray<[string, string, ModelStatus]> = [
  ['TC-R1-1', '[[neg:79]] ส่งช้า', 'WARN'],
  ['TC-R1-2', '[[neg:80]] ส่งช้า', 'ALERT'],
  ['TC-R1-3', '[[neg:81]] ส่งช้า', 'ALERT'],
  ['TC-R2-1', '[[q:10]] มีสีดำไหม', 'WARN'],
  ['TC-R2-2', '[[q:99]] มีสีดำไหม', 'WARN'],
  ['TC-R3-1', '[[pos:49]] ใช้ได้', 'WARN'],
  ['TC-R3-2', '[[pos:50]] ใช้ได้', 'OK'],
  ['TC-R3-3', '[[pos:51]] ใช้ได้', 'OK'],
  ['TC-R3-4', '[[neu:49]] ใช้ได้', 'WARN'],
  ['TC-R3-5', '[[neu:50]] ใช้ได้', 'OK'],
  ['TC-R3-6', '[[neu:51]] ใช้ได้', 'OK'],
  ['TC-R4-1', 'ดี', 'INVALID'],
  ['TC-R4-2', 'ดีๆ', 'OK'],
  ['TC-R4-3', 'ดีนะ', 'OK'],
  ['TC-R4-4', '[[xx:90]] ส่งช้า', 'INVALID'],
  ['TC-PRI-1', '[[neg:95]] แย', 'INVALID'],
  ['TC-MOCK-1', 'สินค้าถึงแล้ว', 'OK'],
  ['TC-G5-1', '[[neu:90]] fail2 ลองซ้ำ', 'OK'],
];

/** BUG_MODE=1 results that differ (BUGS-SECRET: R1 line 80, R3 line 50); everything else identical. */
const MODE1_DIFF: Readonly<Record<string, ModelStatus>> = {
  'TC-R1-2': 'WARN',
  'TC-R3-2': 'WARN',
  'TC-R3-5': 'WARN',
};

const lines = (n: number, text = 'สินค้าถึงแล้ว') => Array.from({ length: n }, (_, i) => `${text} ${i + 1}`).join('\n');

const staff1: SessionUser = { id: 1, username: 'staff1', role: 'staff', unit: 'U1' };
const staff2: SessionUser = { id: 2, username: 'staff2', role: 'staff', unit: 'U2' };
const reviewer1: SessionUser = { id: 3, username: 'reviewer1', role: 'reviewer', unit: null };
const admin1: SessionUser = { id: 4, username: 'admin1', role: 'admin', unit: null };

// ---------------------------------------------------------------------------

describe('mock prefix and L', () => {
  test('prefix [[label:conf]] + one space is not counted in L', () => {
    assert.deepEqual(mockAnswer('[[neg:85]] ส่งของช้ามาก'), { label: 'neg', conf_pct: 85 });
    assert.equal(stripMockPrefix('[[neg:85]] ส่งของช้ามาก'), 'ส่งของช้ามาก');
    assert.equal(stripMockPrefix('[[neg:85]]ส่งช้า'), 'ส่งช้า'); // space is optional
    assert.equal(textLength('[[neg:95]] แย'), 2);
    assert.equal(textLength('  ดีๆ  '), 3);
    assert.equal(textLength('ดี'), 2);
    assert.equal(textLength('ดีนะ'), 4);
    assert.equal(textLength('😀😀😀'), 3); // code points, not UTF-16 units
  });

  test('no prefix → neu 90 · malformed prefix is ordinary text', () => {
    assert.deepEqual(mockAnswer('สินค้าถึงแล้ว'), { label: 'neu', conf_pct: 90 });
    assert.deepEqual(mockAnswer('[[neg:1234]] x'), { label: 'neu', conf_pct: 90 }); // > 3 digits
    assert.equal(textLength('[[neg:1234]] x'), 14);
    assert.deepEqual(mockAnswer('[[NEG :85]] x'), { label: 'neg', conf_pct: 85 });
    assert.deepEqual(mockAnswer('[[q:999]] x'), { label: 'q', conf_pct: 100 });
    assert.deepEqual(mockAnswer('[[:50]] x'), { label: '', conf_pct: 50 });
  });

  test('splitText: \\n or \\r\\n · one final newline ignored · empty textbox → []', () => {
    assert.deepEqual(splitText(''), []);
    assert.deepEqual(splitText('a\nb'), ['a', 'b']);
    assert.deepEqual(splitText('a\r\nb\r\n'), ['a', 'b']);
    assert.deepEqual(splitText('a\nb\n'), ['a', 'b']);
    assert.deepEqual(splitText('a\n\nb'), ['a', '', 'b']);
    assert.deepEqual(splitText('a\n\n'), ['a', '']);
  });
});

describe('R1–R4 + G7 (BUG_MODE 0)', () => {
  for (const [tc, line, expected] of STATUS_CASES) {
    test(`${tc} ${line} → ${expected}`, () => {
      assert.equal(evaluateMockLine(line, 0), expected);
      assert.equal(evaluateStatus(mockAnswer(line), textLength(line), 0), expected);
    });
  }

  test('evaluateStatus(answer, L) directly', () => {
    assert.equal(negAlertMin(0), 80);
    assert.equal(unsureBelow(0), 50);
    assert.equal(evaluateStatus({ label: 'neg', conf_pct: 79 }, 3, 0), 'WARN');
    assert.equal(evaluateStatus({ label: 'neg', conf_pct: 80 }, 3, 0), 'ALERT');
    assert.equal(evaluateStatus({ label: 'q', conf_pct: 0 }, 3, 0), 'WARN');
    assert.equal(evaluateStatus({ label: 'q', conf_pct: 100 }, 3, 0), 'WARN');
    assert.equal(evaluateStatus({ label: 'pos', conf_pct: 100 }, 500, 0), 'OK');
    assert.equal(evaluateStatus({ label: 'neu', conf_pct: 0 }, 3, 0), 'WARN');
    assert.equal(evaluateStatus({ label: 'pos', conf_pct: 99 }, 2, 0), 'INVALID');
    assert.equal(evaluateStatus({ label: 'NEG', conf_pct: 99 }, 10, 0), 'INVALID'); // labels are stored lower-cased
  });

  test('G7 priority INVALID > ALERT > WARN > OK', () => {
    assert.equal(evaluateStatus({ label: 'neg', conf_pct: 95 }, 2, 0), 'INVALID');
    assert.equal(evaluateStatus({ label: 'xx', conf_pct: 90 }, 4, 0), 'INVALID');
    assert.equal(evaluateStatus({ label: 'neg', conf_pct: 95 }, 3, 0), 'ALERT');
  });

  test('malformed answer → INVALID', () => {
    assert.equal(evaluateStatus(null, 5, 0), 'INVALID');
    assert.equal(evaluateStatus({ label: 'pos', conf_pct: 101 }, 5, 0), 'INVALID');
    assert.equal(evaluateStatus({ label: 'pos', conf_pct: -1 }, 5, 0), 'INVALID');
    assert.equal(evaluateStatus({ label: 'pos', conf_pct: 50.5 }, 5, 0), 'INVALID');
    assert.equal(evaluateStatus({ label: 1, conf_pct: 50 }, 5, 0), 'INVALID');
    assert.equal(parseAnswer({ label: 'neu', conf_pct: 41 })?.conf_pct, 41);
  });
});

describe('G1–G3 batch checks', () => {
  test('TC-G1-1…4: 29 accept · 30 accept · 31 reject · empty textbox reject', () => {
    assert.equal(BATCH_MAX, 30);
    assert.equal(checkBatch(lines(29), false).ok, true);
    const r30 = checkBatch(lines(30) + '\n', false); // final newline is not an item
    assert.equal(r30.ok, true);
    assert.equal(r30.ok && r30.lines.length, 30);
    const r31 = checkBatch(lines(31), false);
    assert.equal(r31.ok, false);
    assert.equal(!r31.ok && r31.status, 400);
    assert.equal(!r31.ok && r31.code, 'BATCH_TOO_LARGE');
    const empty = checkBatch('', false);
    assert.equal(!empty.ok && empty.code, 'BATCH_EMPTY');
  });

  test('TC-G2-1…5: ก×499 accept · ×500 accept · ×501 reject batch · blank line in middle reject · prefix + 500 accept', () => {
    assert.equal(TEXT_MAX, 500);
    const k = (n: number) => 'ก'.repeat(n);
    assert.equal(checkBatch(`สวัสดี\n${k(499)}`, false).ok, true);
    assert.equal(checkBatch(`สวัสดี\n${k(500)}`, false).ok, true);
    const r501 = checkBatch(`สวัสดี\n${k(501)}\nดีมาก`, false);
    assert.equal(r501.ok, false);
    assert.equal(!r501.ok && r501.code, 'TEXT_TOO_LONG');
    assert.equal(!r501.ok && r501.line, 2);
    const blank = checkBatch('ดีมาก\n\nส่งช้า', false);
    assert.equal(!blank.ok && blank.code, 'TEXT_EMPTY');
    assert.equal(!blank.ok && blank.line, 2);
    assert.equal(checkBatch('ดีมาก\r\n   \r\nส่งช้า', false).ok, false); // whitespace-only = L 0
    assert.equal(checkBatch('[[neg:80]] ', false).ok, false); // prefix only = L 0
    assert.equal(checkBatch(`[[neg:85]] ${k(500)}`, false).ok, true);
    assert.equal(checkBatch(`[[neg:85]] ${k(501)}`, false).ok, false);
    assert.equal(checkBatch(['ดีมาก', k(500)], false).ok, true); // already split lines
  });

  test('TC-G3-1…3: urgent 4 accept · 5 accept · 6 reject', () => {
    assert.equal(URGENT_BATCH_MAX, 5);
    assert.equal(checkBatch(lines(4), true).ok, true);
    assert.equal(checkBatch(lines(5), true).ok, true);
    const r6 = checkBatch(lines(6), true);
    assert.equal(r6.ok, false);
    assert.equal(!r6.ok && r6.code, 'URGENT_TOO_LARGE');
    assert.equal(checkBatch(lines(6), false).ok, true); // limit is for urgent only
  });
});

describe('G4 urgent streak', () => {
  test('streak 3 → urgent next · 4 → normal next · no normal waiting → urgent unlimited', () => {
    assert.equal(URGENT_STREAK_MAX, 4);
    assert.equal(nextLane(3, true, true), 'urgent');
    assert.equal(nextLane(4, true, true), 'normal');
    assert.equal(nextLane(4, true, false), 'urgent');
    assert.equal(nextLane(9, true, false), 'urgent');
    assert.equal(nextLane(0, false, true), 'normal');
    assert.equal(nextLane(0, false, false), null);
    assert.equal(nextUrgentStreak(3, 'urgent'), 4);
    assert.equal(nextUrgentStreak(4, 'normal'), 0);
  });

  test('TC-G4-1: normal 10 then urgent 5 + 5 → no run > 4 while normal waits, all urgent before normal #3', () => {
    let urgent = 10;
    let normal = 10;
    let streak = 0;
    const seq: Lane[] = [];
    for (;;) {
      const lane = nextLane(streak, urgent > 0, normal > 0);
      if (!lane) break;
      seq.push(lane);
      if (lane === 'urgent') urgent--;
      else normal--;
      streak = nextUrgentStreak(streak, lane);
    }
    assert.equal(seq.slice(0, 12).join(','), 'urgent,urgent,urgent,urgent,normal,urgent,urgent,urgent,urgent,normal,urgent,urgent');
    const thirdNormal = seq.map((l, i) => [l, i] as const).filter(([l]) => l === 'normal')[2][1];
    assert.ok(seq.lastIndexOf('urgent') < thirdNormal);
  });
});

describe('G5 attempts', () => {
  test('TC-G5-1/2: fail → QUEUED until the 3rd failure → ERROR', () => {
    assert.equal(MAX_ATTEMPTS, 3);
    assert.equal(stateAfterFailure(1), 'QUEUED');
    assert.equal(stateAfterFailure(2), 'QUEUED');
    assert.equal(stateAfterFailure(3), 'ERROR');
    assert.equal(attemptFailed(500, 100, null), true);
    assert.equal(attemptFailed(200, 60_001, { label: 'neu', conf_pct: 90 }), true);
    assert.equal(attemptFailed(200, 60_000, { label: 'neu', conf_pct: 90 }), false);
    assert.equal(attemptFailed(200, 100, null), true); // answer could not be parsed
    assert.equal(attemptFailed(null, 100, { label: 'neu', conf_pct: 90 }), true); // network error
  });
});

describe('G6 queue capacity (BUG_MODE 0)', () => {
  test('TC-G6-1…4: P=170 + 29 · 30 accept · 31 → 429 Retry-After 60 · urgent accepted', () => {
    assert.equal(queueCap(0), 200);
    assert.deepEqual(checkQueue(170, 29, false, 0), { ok: true });
    assert.deepEqual(checkQueue(199, 1, false, 0), { ok: true });
    const r = checkQueue(200, 1, false, 0);
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.status, 429);
    assert.equal(!r.ok && r.retryAfter, 60);
    assert.match(!r.ok ? r.message : '', /1 นาที/);
    assert.deepEqual(checkQueue(201, 1, true, 0), { ok: true });
    assert.deepEqual(checkQueue(10_000, 5, true, 0), { ok: true });
  });

  test('Retry-After = max(60, ceil((P+n-200)/8)*60)', () => {
    assert.equal(retryAfterSeconds(200, 1, 0), 60);
    assert.equal(retryAfterSeconds(200, 8, 0), 60);
    assert.equal(retryAfterSeconds(200, 9, 0), 120);
    assert.equal(retryAfterSeconds(200, 30, 0), 240);
    assert.equal(retryAfterSeconds(190, 30, 0), 180);
  });
});

describe('G8 override reason', () => {
  test('TC-G8-1…4: 9 reject · 10 accept · 11 accept · padded 9 reject', () => {
    assert.equal(overrideReasonOk('sarcasm 1'), false);
    assert.equal(overrideReasonOk('sarcasm 12'), true);
    assert.equal(overrideReasonOk('sarcasm 123'), true);
    assert.equal(overrideReasonOk('  sarcasm 1  '), false);
    assert.equal(codePointLength('  sarcasm 1  '), 9);
  });

  test('counts Unicode code points, not UTF-16 units', () => {
    assert.equal(codePointLength('😀'.repeat(9)), 9);
    assert.equal(overrideReasonOk('😀'.repeat(9)), false);
    assert.equal(overrideReasonOk('😀'.repeat(10)), true);
    assert.equal(codePointLength('ประชดประชัน'), 11);
  });

  test('checkOverride validates status and returns the trimmed reason', () => {
    assert.deepEqual(checkOverride('OK', '  sarcasm 12  '), { ok: true, status: 'OK', reason: 'sarcasm 12' });
    assert.equal(checkOverride('ERROR', 'sarcasm 123').ok, false);
    assert.equal(checkOverride('ok', 'sarcasm 123').ok, false);
    assert.equal(checkOverride('WARN', 'short').ok, false);
    assert.equal(checkOverride('WARN', 12345678901).ok, false);
  });
});

describe('G9 / G10 ok rate and red (line 60.0)', () => {
  test('TC-G9: 2/3 → 66.7 · 3/5 → 60.0 · denominator 0 → NA', () => {
    assert.equal(formatOkRate(2, 1, 0), '66.7');
    assert.equal(formatOkRate(3, 0, 2), '60.0');
    assert.equal(formatOkRate(0, 0, 0), 'NA');
    assert.equal(okRateTenths(0, 0, 0), null);
    assert.equal(isRed(0, 0, 0), false);
  });

  test('TC-G9-1…4 / G10: 163/272 → 59.9 red · 3+2 → 60.0 not · 4+3 → 57.1 red · 5+3 → 62.5 not', () => {
    assert.equal(RED_BELOW, 60.0);
    assert.equal(RED_BELOW_TENTHS, 600);
    assert.equal(formatOkRate(163, 0, 109), '59.9');
    assert.equal(isRed(163, 0, 109), true);
    assert.equal(formatOkRate(3, 0, 2), '60.0');
    assert.equal(isRed(3, 0, 2), false);
    assert.equal(formatOkRate(4, 0, 3), '57.1');
    assert.equal(isRed(4, 0, 3), true);
    assert.equal(formatOkRate(5, 0, 3), '62.5');
    assert.equal(isRed(5, 0, 3), false);
    assert.equal(formatOkRate(601, 399, 0), '60.1');
    assert.equal(isRed(601, 399, 0), false);
    // 59.96 displays as 60.0 → not red (colour follows the displayed value)
    assert.equal(formatOkRate(1499, 1001, 0), '60.0');
    assert.equal(isRed(1499, 1001, 0), false);
  });

  test('G9 rounds half up (not banker’s / float error)', () => {
    assert.equal(formatOkRate(1, 15, 0), '6.3');
    assert.equal(formatOkRate(3, 13, 0), '18.8');
    assert.equal(formatOkRate(1, 7, 0), '12.5');
    assert.equal(formatOkRate(1, 2, 0), '33.3');
    assert.equal(formatOkRate(5, 0, 0), '100.0');
    assert.equal(formatOkRate(0, 3, 0), '0.0');
  });
});

describe('G11 CSV / report aggregation', () => {
  const date = '2026-12-21';

  test('report lines follow post-override status and ignore INVALID/ERROR in the rate', () => {
    const items: ReportItem[] = [
      ...Array.from({ length: 3 }, () => ({ unit: 'U1', status: 'OK' })),
      { unit: 'U1', status: 'ALERT' },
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
        ['U1', 7, 3, 0, 2, 1, 1, '60.0', false],
        ['U2', 1, 0, 0, 0, 1, 0, 'NA', false],
        ['U3', 0, 0, 0, 0, 0, 0, 'NA', false],
      ],
    );
  });

  test('TC-G11-1: CSV header and numbers match report rows', () => {
    const lines = buildReport(date, [
      ...Array.from({ length: 4 }, () => ({ unit: 'U1', status: 'OK' })),
      ...Array.from({ length: 3 }, () => ({ unit: 'U1', status: 'ALERT' })),
    ]);
    const csv = toCsv(lines);
    const [header, row, end] = csv.split('\n');
    assert.equal(header, 'date,unit,total,ok,warn,alert,invalid,error,ok_rate');
    assert.equal(header, CSV_COLUMNS.join(','));
    assert.equal(row, '2026-12-21,U1,7,4,0,3,0,0,57.1');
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
// BUG_MODE 1: exactly three rules differ at one boundary each; all other boundaries unchanged.
// ---------------------------------------------------------------------------

describe('BUG_MODE 1', () => {
  test('parseRuleMode', () => {
    assert.equal(parseRuleMode('1'), 1);
    assert.equal(parseRuleMode(' 1 '), 1);
    assert.equal(parseRuleMode('0'), 0);
    assert.equal(parseRuleMode(undefined), 0);
    assert.equal(parseRuleMode('true'), 0);
  });

  for (const [tc, line, expected0] of STATUS_CASES) {
    const expected1 = MODE1_DIFF[tc] ?? expected0;
    test(`${tc} ${line} → ${expected1}`, () => {
      assert.equal(evaluateMockLine(line, 1), expected1);
    });
  }

  test('R1 line 80: 79 WARN · 80 WARN · 81 ALERT', () => {
    assert.equal(negAlertMin(1), 81);
    assert.equal(evaluateStatus({ label: 'neg', conf_pct: 79 }, 4, 1), 'WARN');
    assert.equal(evaluateStatus({ label: 'neg', conf_pct: 80 }, 4, 1), 'WARN');
    assert.equal(evaluateStatus({ label: 'neg', conf_pct: 81 }, 4, 1), 'ALERT');
  });

  test('R3 line 50: 49 WARN · 50 WARN · 51 OK (pos and neu)', () => {
    assert.equal(unsureBelow(1), 51);
    for (const label of ['pos', 'neu']) {
      assert.equal(evaluateStatus({ label, conf_pct: 49 }, 4, 1), 'WARN');
      assert.equal(evaluateStatus({ label, conf_pct: 50 }, 4, 1), 'WARN');
      assert.equal(evaluateStatus({ label, conf_pct: 51 }, 4, 1), 'OK');
    }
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

  test('other rules unchanged (R2, R4, G1–G5, G8–G10)', () => {
    assert.equal(evaluateStatus({ label: 'q', conf_pct: 10 }, 4, 1), 'WARN');
    assert.equal(evaluateStatus({ label: 'pos', conf_pct: 90 }, 2, 1), 'INVALID');
    assert.equal(evaluateStatus({ label: 'pos', conf_pct: 90 }, 3, 1), 'OK');
    assert.equal(retryAfterSeconds(200, 9, 1), 120); // formula unchanged, only the cap
    assert.equal(checkBatch(lines(30), false).ok, true);
    assert.equal(checkBatch(lines(31), false).ok, false);
    assert.equal(checkBatch(lines(5), true).ok, true);
    assert.equal(checkBatch(lines(6), true).ok, false);
    assert.equal(checkBatch('ก'.repeat(500), false).ok, true);
    assert.equal(nextLane(4, true, true), 'normal');
    assert.equal(stateAfterFailure(3), 'ERROR');
    assert.equal(overrideReasonOk('sarcasm 12'), true);
    assert.equal(isRed(3, 0, 2), false);
  });

  test('BUG_MODE env is read by rules.ts (child processes with BUG_MODE=0/1)', () => {
    const hook = pathToFileURL(path.join(here, 'ts-resolve.mjs')).href;
    const rules = pathToFileURL(path.join(webRoot, 'lib', 'rules.ts')).href;
    const code =
      `const r = await import(${JSON.stringify(rules)});` +
      `console.log(JSON.stringify([r.MODE, r.NEG_ALERT_MIN, r.UNSURE_BELOW, r.QUEUE_CAP,` +
      ` r.evaluateMockLine('[[neg:80]] ส่งช้า'), r.evaluateMockLine('[[pos:50]] ใช้ได้'),` +
      ` r.checkQueue(170,30,false).ok]))`;
    const run = (bug: string) =>
      JSON.parse(
        execFileSync(process.execPath, ['--import', hook, '--input-type=module', '-e', code], {
          env: { ...process.env, BUG_MODE: bug },
          encoding: 'utf8',
        }),
      );
    assert.deepEqual(run('0'), [0, 80, 50, 200, 'ALERT', 'OK', true]);
    assert.deepEqual(run('1'), [1, 81, 51, 199, 'WARN', 'WARN', false]);
  });
});

describe('single source / leftovers', () => {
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

  test('files of this block carry no words of the previous system', () => {
    const appRoot = path.resolve(webRoot, '..');
    const mine = [
      'web/lib/rules.ts', 'web/lib/answer.ts', 'web/lib/prompt.ts', 'web/lib/report.ts', 'web/lib/access.ts',
      'web/tests/rules.test.ts', 'web/tests/answer.test.ts', 'web/tests/prompt.test.ts',
      'ai/common/prompt.py', 'ai/common/answer.py', 'ai/common/nonce.py', 'ai/common/answer_cases.json',
      'ai/common/test_answer.py',
    ];
    const banned = ['site' + 'gate', 'ไซ' + 'ต์', 'hw-' + '37a', 'qc' + '99yz', '/v1/' + 'detect'];
    const hits: string[] = [];
    for (const rel of mine) {
      const text = readFileSync(path.join(appRoot, rel), 'utf8').toLowerCase();
      for (const w of banned) if (text.includes(w)) hits.push(`${rel}: ${w}`);
    }
    assert.deepEqual(hits, []);
    assert.equal(csvFilename('2026-12-22'), 'voc-report-2026-12-22.csv');
  });
});
