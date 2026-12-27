import { describe, expect, it } from 'vitest';
import { renderSyncPullRequestBody, syncYear, type SyncSources } from '../src/sync.js';
import { validateYear } from '../src/validate.js';
import { diffYear, isEmpty } from '../src/diff.js';
import { readYear } from '../src/build.js';
import type { BotFetchResult } from '../src/sources/bot-html.js';
import type { SourceResult } from '../src/schema.js';

const bot = (
  records: BotFetchResult['records'] = [],
  options: Partial<Pick<BotFetchResult, 'hasSchedule' | 'areaScopedDates'>> = {},
): BotFetchResult => ({
  source: 'bot-html',
  url: 'https://www.bot.or.th/model.json',
  records,
  warnings: [],
  hasSchedule: options.hasSchedule ?? false,
  areaScopedDates: options.areaScopedDates ?? [],
});

const witness = (
  source: SourceResult['source'],
  records: SourceResult['records'] = [],
): SourceResult => ({
  source,
  url: `https://example.test/${source}`,
  records,
  warnings: [],
});

const emptySources = (): SyncSources => ({
  bot: bot(),
  pythonHolidays: witness('python-holidays'),
  googleIcs: witness('google-ics'),
});

describe('CI auto-sync', () => {
  it('seeds a valid provisional future year when no file exists yet', () => {
    const outcome = syncYear({
      yearBe: 2571,
      existing: null,
      sources: emptySources(),
      currentYearCe: 2027,
      now: '2027-01-01T01:00:00Z',
    });

    expect(outcome.seeded).toBe(true);
    expect(outcome.safeAutoMerge).toBe(true);
    expect(outcome.year.status).toBe('provisional');
    expect(validateYear(outcome.year)).toEqual([]);

    // Fixed statutory dates stay confirmed; lunar dates and substitutions stay provisional.
    const byDate = new Map(outcome.year.holidays.map((h) => [h.date, h]));
    expect(byDate.get('2028-01-01')?.status).toBe('confirmed');
    expect(byDate.get('2028-01-03')?.status).toBe('provisional');
    expect(byDate.get('2028-02-10')?.status).toBe('provisional');
    expect(outcome.year.warnings.some((w) => w.includes('วันพืชมงคล'))).toBe(true);
  });

  it('includes วันพืชมงคล during seeding when python-holidays already publishes it', () => {
    const outcome = syncYear({
      yearBe: 2571,
      existing: null,
      sources: {
        bot: bot(),
        pythonHolidays: witness('python-holidays', [
          { source: 'python-holidays', date: '2028-05-12', name_th: 'วันพืชมงคล' },
        ]),
        googleIcs: witness('google-ics'),
      },
      currentYearCe: 2027,
      now: '2027-12-01T01:00:00Z',
    });

    expect(outcome.safeAutoMerge).toBe(true);
    expect(validateYear(outcome.year)).toEqual([]);
    const ploughing = outcome.year.holidays.find((h) => h.key === 'royal_ploughing_day');
    expect(ploughing?.date).toBe('2028-05-12');
    expect(outcome.year.warnings.some((w) => w.includes('วันพืชมงคล is not yet announced'))).toBe(false);
  });

  it('fills missing วันพืชมงคล on an existing seeded year and distinguishes trusted vs Google-only', () => {
    const seeded = syncYear({
      yearBe: 2571,
      existing: null,
      sources: emptySources(),
      currentYearCe: 2027,
      now: '2027-01-01T01:00:00Z',
    }).year;

    const fromPython = syncYear({
      yearBe: 2571,
      existing: seeded,
      sources: {
        bot: bot(),
        pythonHolidays: witness('python-holidays', [
          { source: 'python-holidays', date: '2028-05-12', name_th: 'วันพืชมงคล' },
        ]),
        googleIcs: witness('google-ics'),
      },
      currentYearCe: 2027,
      now: '2027-11-15T01:00:00Z',
    });
    expect(fromPython.safeAutoMerge).toBe(true);
    expect(fromPython.year.holidays.find((h) => h.date === '2028-05-12')?.key).toBe('royal_ploughing_day');
    expect(fromPython.year.warnings.some((w) => w.includes('วันพืชมงคล is not yet announced'))).toBe(false);
    expect(validateYear(fromPython.year)).toEqual([]);

    const fromGoogleOnly = syncYear({
      yearBe: 2571,
      existing: seeded,
      sources: {
        bot: bot(),
        pythonHolidays: witness('python-holidays'),
        googleIcs: witness('google-ics', [
          { source: 'google-ics', date: '2028-05-12', name_th: 'วันพืชมงคล' },
        ]),
      },
      currentYearCe: 2027,
      now: '2027-11-15T01:00:00Z',
    });
    expect(fromGoogleOnly.safeAutoMerge).toBe(false);
    expect(fromGoogleOnly.year.holidays.find((h) => h.date === '2028-05-12')?.key).toBe('royal_ploughing_day');
  });

  it('leaves existing committed 2569 and 2570 data unchanged when sources agree', () => {
    const y2570 = readYear(2570)!;
    const outcome = syncYear({
      yearBe: 2570,
      existing: y2570,
      sources: {
        bot: bot([], { hasSchedule: true }),
        pythonHolidays: witness('python-holidays', [
          { source: 'python-holidays', date: '2027-05-01', name_th: 'วันแรงงานแห่งชาติ' },
          { source: 'python-holidays', date: '2027-05-03', name_th: 'ชดเชยวันแรงงานแห่งชาติ' },
          { source: 'python-holidays', date: '2027-05-10', name_th: 'วันพืชมงคล' },
        ]),
        googleIcs: witness('google-ics', [
          { source: 'google-ics', date: '2027-05-03', name_th: 'วันหยุดชดเชยวันแรงงานแห่งชาติ' },
        ]),
      },
      currentYearCe: 2026,
      now: '2026-12-27T01:00:00Z',
    });

    expect(isEmpty(diffYear(y2570, outcome.year))).toBe(true);
    expect(outcome.safeAutoMerge).toBe(true);
  });

  it('requires manual review for a single-source BOT special grant, but auto-merges when corroborated', () => {
    const y2570 = readYear(2570)!;

    // Day 1: BOT announces a new nationwide cabinet day alone.
    const botOnly = syncYear({
      yearBe: 2570,
      existing: y2570,
      sources: {
        bot: bot(
          [
            {
              source: 'bot-html',
              date: '2027-04-16',
              name_th: 'วันหยุดพิเศษ (ครม.)',
              type: 'special_cabinet',
              is_day_off: true,
            },
          ],
          { hasSchedule: true },
        ),
        pythonHolidays: witness('python-holidays'),
        googleIcs: witness('google-ics'),
      },
      currentYearCe: 2027,
      now: '2027-02-01T01:00:00Z',
    });
    expect(botOnly.safeAutoMerge).toBe(false);
    expect(botOnly.year.holidays.find((h) => h.date === '2027-04-16')?.type).toBe('special_cabinet');
    expect(botOnly.year.holidays.find((h) => h.date === '2027-04-16')?.status).toBe('confirmed');
    expect(validateYear(botOnly.year, new Date('2027-02-01T01:00:00Z'))).toEqual([]);

    // Day 2: Google or python-holidays corroborates the exact same date -> safe to auto-merge.
    const corroborated = syncYear({
      yearBe: 2570,
      existing: y2570,
      sources: {
        bot: bot(
          [
            {
              source: 'bot-html',
              date: '2027-04-16',
              name_th: 'วันหยุดพิเศษ (ครม.)',
              type: 'special_cabinet',
              is_day_off: true,
            },
          ],
          { hasSchedule: true },
        ),
        pythonHolidays: witness('python-holidays', [
          { source: 'python-holidays', date: '2027-04-16', name_th: 'วันหยุดพิเศษ (เพิ่มเติม)' },
        ]),
        googleIcs: witness('google-ics'),
      },
      currentYearCe: 2027,
      now: '2027-02-05T01:00:00Z',
    });
    expect(corroborated.safeAutoMerge).toBe(true);
    expect(corroborated.year.holidays.find((h) => h.date === '2027-04-16')?.confirmed_by).toEqual([
      'bot-html',
      'python-holidays',
    ]);
    expect(validateYear(corroborated.year, new Date('2027-02-05T01:00:00Z'))).toEqual([]);
  });

  it('marks uncited special cabinet holidays in a future year provisional so validation passes', () => {
    const y2570 = readYear(2570)!;
    const outcome = syncYear({
      yearBe: 2570,
      existing: y2570,
      sources: {
        bot: bot([
          {
            source: 'bot-html',
            date: '2027-01-04',
            name_th: 'วันหยุดพิเศษ (ครม.)',
            type: 'special_cabinet',
            is_day_off: true,
          },
        ]),
        pythonHolidays: witness('python-holidays'),
        googleIcs: witness('google-ics', [
          { source: 'google-ics', date: '2027-01-04', name_th: 'วันหยุดพิเศษ' },
        ]),
      },
      currentYearCe: 2026,
      now: '2026-12-27T01:00:00Z',
    });

    const added = outcome.year.holidays.find((h) => h.date === '2027-01-04');
    expect(added?.status).toBe('provisional');
    expect(outcome.year.status).toBe('provisional');
    expect(validateYear(outcome.year)).toEqual([]);
  });

  it('never promotes an area-scoped BOT bank holiday to a nationwide government holiday', () => {
    const y2570 = readYear(2570)!;
    const outcome = syncYear({
      yearBe: 2570,
      existing: y2570,
      sources: {
        bot: bot(
          [
            {
              source: 'bot-html',
              date: '2027-10-15',
              name_th: 'วันหยุดพิเศษ (ครม.)',
              type: 'special_cabinet',
              is_day_off: true,
            },
          ],
          { hasSchedule: true, areaScopedDates: ['2027-10-15'] },
        ),
        pythonHolidays: witness('python-holidays'),
        googleIcs: witness('google-ics'),
      },
      currentYearCe: 2027,
      now: '2027-06-01T01:00:00Z',
    });

    expect(outcome.year.holidays.find((h) => h.date === '2027-10-15')).toBeUndefined();
    expect(outcome.notes.some((n) => n.includes('area-scoped') && n.includes('2027-10-15'))).toBe(true);
  });

  it('applies local YAML overrides above CI sources', () => {
    const y2570 = readYear(2570)!;
    const outcome = syncYear({
      yearBe: 2570,
      existing: y2570,
      sources: emptySources(),
      override: {
        add: [
          {
            date: '2027-04-16',
            name_th: 'วันหยุดพิเศษ (ครม.)',
            type: 'special_cabinet',
            status: 'confirmed',
            cabinet_resolution: { date: '2026-11-10', text: 'มติ ครม. 10 พ.ย. 2569' },
            note: 'Added manually from soc.go.th.',
          },
        ],
      },
      currentYearCe: 2026,
      now: '2026-12-27T01:00:00Z',
    });

    const added = outcome.year.holidays.find((h) => h.date === '2027-04-16');
    expect(added?.confirmed_by).toContain('override');
    expect(added?.cabinet_resolution?.date).toBe('2026-11-10');
    expect(validateYear(outcome.year)).toEqual([]);
  });

  it('renders frozen, seeded, and review status sections in the sync PR body', () => {
    const body = renderSyncPullRequestBody({
      diffs: [],
      warnings: new Map(),
      frozenYears: [2569],
      seededYears: [2571],
      notes: new Map([[2571, ['Seeded provisional calendar for พ.ศ. 2571.']]]),
      safeAutoMerge: true,
    });
    expect(body).toContain('[!NOTE]');
    expect(body).toContain('Marked พ.ศ. 2569 as `frozen: true`');
    expect(body).toContain('Created provisional calendar for พ.ศ. 2571');

    const reviewBody = renderSyncPullRequestBody({
      diffs: [],
      warnings: new Map(),
      frozenYears: [],
      seededYears: [],
      notes: new Map(),
      safeAutoMerge: false,
    });
    expect(reviewBody).toContain('[!IMPORTANT]');
  });
});
