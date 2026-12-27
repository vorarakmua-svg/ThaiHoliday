import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseCabinetNotes, parseMyhoraHtml } from '../src/sources/myhora-html.js';

const fixture = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8');

const parsed = {
  2567: parseMyhoraHtml(fixture('myhora-2567.html'), 2567),
  2568: parseMyhoraHtml(fixture('myhora-2568.html'), 2568),
  2569: parseMyhoraHtml(fixture('myhora-2569.html'), 2569),
  2570: parseMyhoraHtml(fixture('myhora-2570.html'), 2570),
};

const on = (year: keyof typeof parsed, date: string) =>
  parsed[year].records.find((record) => record.date === date);

describe('MyHora calendar rows', () => {
  it('reads the ราชการ column, not the ธนาคาร one', () => {
    // วันแรงงาน is a holiday for banks and the private sector but a working day for
    // government offices. Google's feed gets this wrong; the ราชการ column gets it right.
    expect(on(2569, '2026-05-01')?.is_day_off).toBe(false);
    expect(on(2569, '2026-05-04')?.is_day_off).toBe(true);
  });

  it('includes วันเข้าพรรษา, which Google’s feed omits entirely', () => {
    const khaoPhansa = on(2569, '2026-07-30');
    expect(khaoPhansa?.name_th).toBe('วันเข้าพรรษา');
    expect(khaoPhansa?.is_day_off).toBe(true);
  });

  it('keeps weekend observances as non-days-off', () => {
    // 31 พ.ค. 2569 is a Sunday, so the day off is the substitution on 1 มิ.ย. instead.
    expect(on(2569, '2026-05-31')?.is_day_off).toBe(false);
    expect(on(2569, '2026-06-01')?.is_day_off).toBe(true);
  });

  it('pairs each substitution with the weekend observance it compensates', () => {
    expect(on(2569, '2026-06-01')?.substitutes_for).toEqual({
      date: '2026-05-31',
      name_th: 'วันวิสาขบูชา',
    });
    expect(on(2569, '2026-12-07')?.substitutes_for).toEqual({
      date: '2026-12-05',
      name_th: 'วันพ่อ',
    });
  });

  it('does not let วันแรงงาน steal a substitution pairing', () => {
    // Regression: วันแรงงาน is a non-day-off on a weekday, so it must never enter the
    // queue of observances awaiting compensation.
    for (const record of parsed[2569].records) {
      expect(record.substitutes_for?.name_th).not.toBe('วันแรงงาน');
    }
  });

  it('skips bank-only rows that carry no label', () => {
    // 3 พ.ค. 2570 is a bank substitution with an empty name cell.
    expect(on(2570, '2027-05-03')).toBeUndefined();
  });

  it('recognises every holiday name in every fixture year', () => {
    for (const [year, result] of Object.entries(parsed)) {
      const unrecognised = result.warnings.filter((w) => w.startsWith('Unrecognised'));
      expect(unrecognised, `${year} had unrecognised names`).toEqual([]);
    }
  });
});

describe('มติ ครม. notes', () => {
  it('attaches the resolution to a special holiday the table already lists', () => {
    const newYearExtra = on(2569, '2026-01-02');
    expect(newYearExtra?.type).toBe('special_cabinet');
    expect(newYearExtra?.cabinet_resolution?.date).toBe('2024-11-12');
    expect(newYearExtra?.cabinet_resolution?.text).toContain('2 ม.ค. 69');
  });

  it('recovers a special holiday the calendar table is missing', () => {
    // The 19 พ.ค. 2569 resolution grants 16 ต.ค. 2569, but MyHora's table has no row
    // for that date. Reading only the table would silently drop a real day off.
    const october = on(2569, '2026-10-16');
    expect(october?.type).toBe('special_cabinet');
    expect(october?.is_day_off).toBe(true);
    expect(october?.cabinet_resolution?.date).toBe('2026-05-19');
    expect(parsed[2569].warnings.some((w) => w.includes('2026-10-16'))).toBe(true);
  });

  it('ignores work-from-home days listed alongside a granted holiday', () => {
    // The same resolution lists WFH on 12, 14-15 ต.ค. Those are not days off.
    for (const date of ['2026-10-12', '2026-10-14', '2026-10-15']) {
      expect(on(2569, date)).toBeUndefined();
    }
  });

  it('reads both dates from one resolution, despite a malformed abbreviation', () => {
    // The 2568 note reads "คือ 2 มิ.ย. 2568 และ  11 ส.ค .2568" — note the stray space.
    expect(on(2568, '2025-06-02')?.type).toBe('special_cabinet');
    expect(on(2568, '2025-08-11')?.type).toBe('special_cabinet');
  });

  it('separates two resolutions packed into a single line', () => {
    const kinds = parsed[2567].actions.map((a) => `${a.kind}:${a.resolution.date}`);
    expect(kinds).toEqual(['move:2023-10-25', 'add:2023-10-25', 'add:2024-02-13']);
  });

  it('applies a เลื่อน by removing the date the holiday moved away from', () => {
    // "เลื่อนวันหยุดชดเชยวันสิ้นปี 2566 จาก 2 ม.ค. 2567 เป็น 29 ธ.ค. 2566"
    expect(on(2567, '2024-01-02')).toBeUndefined();
    expect(parsed[2567].warnings.some((w) => w.includes('2024-01-02'))).toBe(true);
  });

  it('warns rather than guessing when a note cannot be parsed', () => {
    const { actions, warnings } = parseCabinetNotes([
      'มติ ครม. 1 ม.ค. 2569 ทำอะไรบางอย่างที่ไม่รู้จัก',
    ]);
    expect(actions).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  it('ignores remark lines that are not cabinet resolutions', () => {
    expect(parseCabinetNotes(['ปฏิทินจันทรคติไทย พ.ศ.2570 ข้างต้น'])).toEqual({
      actions: [],
      warnings: [],
    });
  });

  it('reports a cancellation even when the same clause also grants a day', () => {
    // Regression: the cancellation was only reported when nothing else in the clause
    // parsed, so a grant alongside it made it vanish without a word.
    const { actions, warnings } = parseCabinetNotes([
      'มติ ครม. 1 ก.ค. 2569 ยกเลิกวันหยุดราชการ 10 ก.ค. 2569 และเพิ่มวันหยุดราชการเป็นกรณีพิเศษ คือ 17 ก.ค. 2569',
    ]);
    expect(actions.map((a) => [a.kind, a.dates])).toEqual([['add', ['2026-07-17']]]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('cancels');
    expect(warnings[0]).toContain('10 ก.ค. 2569');
  });

  it('reports a lone cancellation once, not twice', () => {
    const { actions, warnings } = parseCabinetNotes([
      'มติ ครม. 1 ก.ค. 2569 ยกเลิกวันหยุดราชการ 10 ก.ค. 2569',
    ]);
    expect(actions).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('cancels');
  });

  it('reports an unreadable postponement even when the clause also grants a day', () => {
    // The 18 มี.ค. 2563 shape: a range postponed "ออกไปก่อน" with no target date.
    const { actions, warnings } = parseCabinetNotes([
      'มติ ครม. 1 ก.ค. 2569 เลื่อนวันหยุด 13-15 เม.ย. 2569 ออกไปก่อน และเพิ่มวันหยุดราชการ คือ 17 ก.ค. 2569',
    ]);
    expect(actions.map((a) => a.kind)).toEqual(['add']);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('postpones');
  });

  it('returns null for the resolution date when the cabinet meeting date is omitted', () => {
    // Previously scanning the first 40 characters mistook the granted holiday for the meeting date.
    const { actions } = parseCabinetNotes(['มติ ครม. เพิ่มวันหยุดพิเศษ คือ 16 ต.ค. 69']);
    expect(actions).toHaveLength(1);
    expect(actions[0]!.dates).toEqual(['2026-10-16']);
    expect(actions[0]!.resolution.date).toBeNull();
  });

  it('reads a resolution date preceded by วันที่', () => {
    const { actions } = parseCabinetNotes([
      'มติ ครม. วันที่ 19 พ.ค. 2569 เพิ่มวันหยุดราชการเป็นกรณีพิเศษ คือ 16 ต.ค. 69',
    ]);
    expect(actions[0]!.resolution.date).toBe('2026-05-19');
  });

  it('skips regional/local grants qualified in parentheses instead of stripping the qualifier', () => {
    // Real 2569 flood note (range) as well as single-day and comma-list shapes that would
    // otherwise have leaked as nationwide holidays once "(" was truncated away.
    const notes = [
      'มติ ครม. 27 พ.ค. 2569 เพิ่มวันหยุดราชการปี 2569 เป็นกรณีพิเศษ เนื่องจากสถานการณ์น้ำท่วม 2 วัน คือ 28-29 ก.ย. 69 (เฉพาะพื้นที่กรุงเทพฯ นนทบุรี ปทุมธานี และ สมุทรปราการ)',
      'มติ ครม. 27 พ.ค. 2569 เพิ่มวันหยุดราชการปี 2569 เป็นกรณีพิเศษ 1 วัน คือ 28 ก.ย. 69 (เฉพาะพื้นที่กรุงเทพฯ)',
      'มติ ครม. 27 พ.ค. 2569 เพิ่มวันหยุดราชการปี 2569 เป็นกรณีพิเศษ 2 วัน คือ 28, 29 ก.ย. 69 (เฉพาะจังหวัดสมุทรปราการ)',
    ];
    for (const note of notes) {
      const { actions, warnings } = parseCabinetNotes([note]);
      expect(actions, note).toEqual([]);
      expect(warnings, note).toHaveLength(1);
      expect(warnings[0], note).toContain('regional holiday grant');
    }
  });

  it('skips regional and bank-only grants when the scope word appears before คือ', () => {
    const regional = parseCabinetNotes([
      'มติ ครม. 1 ก.พ. 2570 เพิ่มวันหยุดราชการประจำภาคเหนือ 1 วัน คือ 15 มี.ค. 70',
    ]);
    expect(regional.actions).toEqual([]);
    expect(regional.warnings[0]).toContain('regional holiday grant');

    const bankOnly = parseCabinetNotes([
      'มติ ครม. 1 ก.พ. 2570 เพิ่มวันหยุดธนาคารเป็นกรณีพิเศษ 1 วัน คือ 15 มี.ค. 70',
    ]);
    expect(bankOnly.actions).toEqual([]);
    expect(bankOnly.warnings[0]).toContain('ธปท.');
  });

  it('keeps mid-list dates after parenthetical labels and drops appended ธปท. tails', () => {
    const line =
      'มติ ครม. 29 ธ.ค. 2563 ประกาศวันหยุดราชการปี 2564 เพิ่มเป็นกรณีพิเศษ 4 วัน คือ ' +
      '[1.] 12 ก.พ. 2564 (วันตรุษจีน) , [2.] 12 เม.ย. 2564 , [3.] 27 ก.ค. 2564 (1) ' +
      '[4.] 24 ก.ย. 2564 (วันมหิดล) และ ให้เลื่อนวันหยุดชดเชย วันปิยมหาราช จาก 25 ต.ค. 2564 ' +
      'เป็น 22 ต.ค. 2564 / ธปท. 2 ม.ค. 2564 ประกาศวันหยุดธนาคารปี 2564 เพิ่มเป็นกรณีพิเศษ 1 วัน ' +
      'คือ 15 ต.ค. 2564 และ เลื่อนวันหยุดชดเชย วันปิยมหาราช ตามประกาศ ครม. ข้างต้น';

    const { actions, warnings } = parseCabinetNotes([line]);
    expect(actions.map((a) => ({ kind: a.kind, dates: a.dates, movedFrom: a.movedFrom }))).toEqual([
      {
        kind: 'add',
        dates: ['2021-02-12', '2021-04-12', '2021-07-27', '2021-09-24'],
        movedFrom: undefined,
      },
      { kind: 'move', dates: ['2021-10-22'], movedFrom: '2021-10-25' },
    ]);
    // The BOT tail must be reported as skipped without adding 2021-10-15 or warning on BOT's เลื่อน.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('ธปท.');
  });

  it('ignores dates inside parenthetical explanations without dropping comma-separated BOT tails', () => {
    const line =
      'มติ ครม. 23 ก.ย. 2563 ประกาศวันหยุดราชการเพิ่มเติมเป็นกรณีพิเศษ 19 , 20 พ.ย. 2563 ' +
      'และ 11 ธ.ค. 2563 (แทนชดเชยวันพ่อ 7 ธ.ค. 2563) , ธปท. เลื่อนวันหยุดเทศกาลสงกรานต์ ' +
      '13-15 เม.ย. 2563 ชดเชย 27 ก.ค. 2563 และ 4 , 7 ก.ย. 2563';
    const { actions, warnings } = parseCabinetNotes([line]);
    expect(actions.map((a) => a.dates)).toEqual([['2020-11-19', '2020-11-20', '2020-12-11']]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('ธปท.');
  });

  it('handles ประกาศ when วันหยุด precedes คือ and WFH tails with spaced และ ให้', () => {
    const declared = parseCabinetNotes([
      'มติ ครม. 1 ก.พ. 2570 ประกาศวันหยุดราชการเป็นกรณีพิเศษ 1 วัน คือ 15 มี.ค. 70 และ ให้เวิร์กฟรอมโฮม 16 มี.ค. 70 (เฉพาะพื้นที่กรุงเทพฯ)',
    ]);
    expect(declared.actions.map((a) => a.dates)).toEqual([['2027-03-15']]);
    expect(declared.warnings).toEqual([]);
  });
});

describe('substitution pairing', () => {
  const row = (yearBe: number, day: number, month: string, name: string, dayOff: boolean): string =>
    `<div class="dxl"><span class="dxl-dmy-d">${day}</span><span class="dxl-dmy-m">${month}</span>` +
    `<span class="dxl-dmy-y">${yearBe}</span><span class="dxl-dn">${name}</span>` +
    `<span class="dxl-dn2">${dayOff ? 'หยุด' : '—'}</span></div>`;

  const substitution = (html: string, yearBe: number, date: string) =>
    parseMyhoraHtml(html, yearBe).records.find((r) => r.date === date);

  it('never pairs a government day off with วันแรงงาน on a weekend', () => {
    // 1 พ.ค. 2570 is a Saturday. Offices never close for it, so they never compensate it.
    const html =
      row(2570, 1, 'พฤษภาคม', 'วันแรงงาน', false) + row(2570, 3, 'พฤษภาคม', 'วันหยุดชดเชย', true);
    expect(substitution(html, 2570, '2027-05-03')?.substitutes_for).toBeNull();
  });

  it('still pairs a bank-only substitution with วันแรงงาน', () => {
    // MyHora labels 3 พ.ค. 2564 this way: a substitution that is not a government day off.
    const html =
      row(2564, 1, 'พฤษภาคม', 'วันแรงงาน', false) + row(2564, 3, 'พฤษภาคม', 'วันหยุดชดเชย', false);
    expect(substitution(html, 2564, '2021-05-03')?.substitutes_for).toEqual({
      date: '2021-05-01',
      name_th: 'วันแรงงาน',
    });
  });

  it('skips past วันแรงงาน to the holiday actually being compensated', () => {
    // 1 พ.ค. 2565 is a Sunday. A hypothetical observance the Saturday before sits under
    // วันแรงงาน in the queue, and is the one Monday's day off compensates.
    const html =
      row(2565, 30, 'เมษายน', 'วันจักรี', false) +
      row(2565, 1, 'พฤษภาคม', 'วันแรงงาน', false) +
      row(2565, 2, 'พฤษภาคม', 'วันหยุดชดเชย', true);
    expect(substitution(html, 2565, '2022-05-02')?.substitutes_for).toEqual({
      date: '2022-04-30',
      name_th: 'วันจักรี',
    });
  });

  it('does not reach back months for an observance to compensate', () => {
    // Regression from the published 2564 data: 22 ต.ค. 2564, a day ครม. relocated, was
    // paired with an unclaimed อาสาฬหบูชา from 24 ก.ค.
    const html =
      row(2564, 24, 'กรกฎาคม', 'วันอาสาฬหบูชา', false) +
      row(2564, 22, 'ตุลาคม', 'วันหยุดชดเชย', true);
    const parsed = parseMyhoraHtml(html, 2564);
    expect(parsed.records.find((r) => r.date === '2021-10-22')?.substitutes_for).toBeNull();
    expect(parsed.warnings.some((w) => w.includes('2021-10-22'))).toBe(true);
  });
});

describe('provisional detection', () => {
  it('marks next year provisional while MyHora still calls it unverified', () => {
    expect(parsed[2570].provisional).toBe(true);
    expect(parsed[2570].records.some((r) => r.type === 'special_cabinet')).toBe(false);
  });

  it('treats years with cabinet resolutions as settled', () => {
    expect(parsed[2569].provisional).toBe(false);
    expect(parsed[2568].provisional).toBe(false);
  });
});
