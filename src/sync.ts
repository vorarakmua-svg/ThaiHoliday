import type { Holiday, HolidayYear, SourceId, SourceRecord, SourceResult } from './schema.js';
import type { OverrideFile } from './overrides.js';
import type { BotFetchResult } from './sources/bot-html.js';
import { buildYear } from './merge.js';
import { fixedHolidays } from './rules/fixed.js';
import { lunarHolidays } from './rules/lunar.js';
import { computeStandardSubstitutions } from './rules/substitutions.js';
import { ceYear, dayOfWeek, isWeekend, toBuddhistIso } from './rules/dates.js';
import { resolveName } from './rules/names.js';
import { isEmpty, renderPullRequestBody, type YearDiff } from './diff.js';

const SOURCE_ORDER: SourceId[] = [
  'override',
  'myhora-html',
  'myhora-ics',
  'rules',
  'lunar-calendar',
  'google-ics',
  'bot-html',
  'python-holidays',
];

const LABOUR_DAY = /แรงงาน/;

function sortSources(sources: Iterable<SourceId>): SourceId[] {
  return [...new Set(sources)].sort((a, b) => {
    const ai = SOURCE_ORDER.indexOf(a);
    const bi = SOURCE_ORDER.indexOf(b);
    return (ai === -1 ? SOURCE_ORDER.length : ai) - (bi === -1 ? SOURCE_ORDER.length : bi);
  });
}

function addSourceUrl(urls: string[], url: string): void {
  if (!urls.includes(url)) urls.push(url);
}

export interface SyncSources {
  bot: BotFetchResult | null;
  pythonHolidays: SourceResult | null;
  googleIcs: SourceResult | null;
}

export interface SyncYearInput {
  yearBe: number;
  existing: HolidayYear | null;
  sources: SyncSources;
  override?: OverrideFile | null;
  currentYearCe: number;
  now: string;
}

export interface SyncYearOutcome {
  year: HolidayYear;
  /** True when no file existed yet and CI seeded a provisional calendar. */
  seeded: boolean;
  /**
   * True when every change is deterministic (seeding, freezing, วันพืชมงคล from
   * python-holidays) or corroborated by at least two independent sources. False when a
   * single source alone introduced a special cabinet holiday or วันพืชมงคล.
   */
  safeAutoMerge: boolean;
  /** Additional context rendered in the pull request body. */
  notes: string[];
}

interface RoyalPloughingCandidate {
  date: string;
  confirmedBy: SourceId[];
  trusted: boolean;
}

function findRoyalPloughing(
  yearCe: number,
  sources: SyncSources,
): RoyalPloughingCandidate | null {
  const fromPython = sources.pythonHolidays?.records.find(
    (r) =>
      r.date.startsWith(`${yearCe}-`) &&
      !isWeekend(r.date) &&
      resolveName(r.name_th).key === 'royal_ploughing_day',
  );
  const fromGoogle = sources.googleIcs?.records.find(
    (r) =>
      r.date.startsWith(`${yearCe}-`) &&
      !isWeekend(r.date) &&
      resolveName(r.name_th).key === 'royal_ploughing_day',
  );

  if (fromPython) {
    const confirmedBy: SourceId[] = ['python-holidays'];
    if (fromGoogle?.date === fromPython.date) confirmedBy.push('google-ics');
    return { date: fromPython.date, confirmedBy: sortSources(confirmedBy), trusted: true };
  }
  if (fromGoogle) {
    return { date: fromGoogle.date, confirmedBy: ['google-ics'], trusted: false };
  }
  return null;
}

function applyOverrideToHolidays(
  byDate: Map<string, Holiday>,
  override: OverrideFile | null | undefined,
  yearCe: number,
  yearProvisional: boolean,
): void {
  if (!override) return;

  for (const entry of override.remove ?? []) {
    byDate.delete(entry.date);
  }

  for (const entry of override.add ?? []) {
    if (!entry.date.startsWith(`${yearCe}-`)) continue;
    const existing = byDate.get(entry.date);
    const name_th = entry.name_th ?? existing?.name_th ?? 'วันหยุดพิเศษ (ครม.)';
    const resolved = resolveName(name_th);
    const type = entry.type ?? existing?.type ?? 'special_cabinet';
    const next: Holiday = {
      date: entry.date,
      date_be: toBuddhistIso(entry.date),
      day_of_week: dayOfWeek(entry.date),
      key: resolved.key,
      name_th,
      name_en: entry.name_en ?? existing?.name_en ?? resolved.name_en,
      type,
      status: entry.status ?? existing?.status ?? (yearProvisional ? 'provisional' : 'confirmed'),
      is_day_off: entry.is_day_off ?? existing?.is_day_off ?? true,
      substitutes_for: existing?.substitutes_for ?? null,
      cabinet_resolution:
        entry.cabinet_resolution !== undefined
          ? entry.cabinet_resolution
          : (existing?.cabinet_resolution ?? null),
      confirmed_by: sortSources(['override', ...(existing?.confirmed_by ?? [])]),
    };
    byDate.set(entry.date, next);
  }
}

const MISSING_PLOUGHING_PREFIX = 'วันพืชมงคล is not yet announced';

/**
 * Synchronise one unfrozen Buddhist year using only sources reachable from GitHub Actions:
 * computed statutory + Thai lunar + standard substitution rules, BOT's per-year JSON model,
 * python-holidays (vacanza/holidays), Google's Thai calendar, and local YAML overrides.
 *
 * When the year already exists, existing MyHora records, Thai names, and มติ ครม. notes
 * are preserved intact — CI sync only fills missing วันพืชมงคล, adds newly discovered
 * nationwide special cabinet holidays, corroborates existing dates, and applies overrides.
 */
export function syncYear(input: SyncYearInput): SyncYearOutcome {
  const { yearBe, existing, sources, override, currentYearCe, now } = input;
  const yearCe = ceYear(yearBe);
  const notes: string[] = [];
  let safeAutoMerge = true;

  let base: HolidayYear;
  const seeded = existing === null;

  if (existing === null) {
    const fixed = fixedHolidays(yearBe);
    const lunar = lunarHolidays(yearBe);
    const subs = computeStandardSubstitutions(yearBe, [...fixed, ...lunar]);
    const rulesRecords: SourceRecord[] = [...fixed, ...subs];

    const mergeSources: SourceResult[] = [
      {
        source: 'rules',
        url: 'computed from statute — see src/rules/fixed.ts',
        records: rulesRecords,
        warnings: [],
      },
      {
        source: 'lunar-calendar',
        url: 'computed from the Thai lunar calendar — see src/rules/lunar.ts',
        records: lunar,
        warnings: [],
      },
    ];

    const knownDates = new Set([...rulesRecords, ...lunar].map((r) => r.date));
    const ploughing = findRoyalPloughing(yearCe, sources);
    if (ploughing && !knownDates.has(ploughing.date)) {
      const primarySource = ploughing.confirmedBy[0]!;
      mergeSources.push({
        source: primarySource,
        url:
          primarySource === 'python-holidays'
            ? (sources.pythonHolidays?.url ?? 'https://github.com/vacanza/holidays')
            : (sources.googleIcs?.url ?? ''),
        records: [
          {
            source: primarySource,
            date: ploughing.date,
            name_th: 'วันพืชมงคล',
            type: 'royal',
            is_day_off: true,
          },
        ],
        warnings: [],
      });
      knownDates.add(ploughing.date);
      if (!ploughing.trusted) safeAutoMerge = false;
      notes.push(`Included วันพืชมงคล (${ploughing.date}) from ${ploughing.confirmedBy.join(', ')}.`);
    }

    // Attach corroboration for computed dates without letting unrelated/bank dates emit noise.
    for (const witness of [sources.googleIcs, sources.bot, sources.pythonHolidays]) {
      if (!witness) continue;
      const matching = witness.records.filter((r) => knownDates.has(r.date));
      if (matching.length > 0) {
        mergeSources.push({
          source: witness.source,
          url: witness.url,
          records: matching,
          warnings: [],
          corroborateOnly: true,
        });
      }
    }

    base = buildYear(
      {
        yearBe,
        sources: mergeSources,
        provisional: true,
        override: null,
      },
      now,
      false,
    );

    if (!base.holidays.some((h) => h.key === 'royal_ploughing_day')) {
      base.warnings.push(
        `${MISSING_PLOUGHING_PREFIX} for พ.ศ. ${yearBe}; CI will add it once published.`,
      );
    }
    notes.push(`Seeded provisional calendar for พ.ศ. ${yearBe} from statutory and lunar rules.`);
  } else {
    base = structuredClone(existing);
    base.generated_at = now;
  }

  const byDate = new Map(base.holidays.map((h) => [h.date, h]));
  const sourceUrls = [...base.source_urls];
  const warnings = [...base.warnings];

  // 1. Record corroboration from CI-reachable witnesses on dates we already have.
  for (const witness of [sources.bot, sources.pythonHolidays, sources.googleIcs]) {
    if (!witness) continue;
    let matchedAny = false;
    for (const record of witness.records) {
      if (!record.date.startsWith(`${yearCe}-`)) continue;
      const holiday = byDate.get(record.date);
      if (!holiday) continue;
      matchedAny = true;
      if (!holiday.confirmed_by.includes(witness.source)) {
        holiday.confirmed_by = sortSources([...holiday.confirmed_by, witness.source]);
      }
    }
    if (matchedAny) addSourceUrl(sourceUrls, witness.url);
  }

  // 2. Fill วันพืชมงคล if still missing from an existing year.
  if (![...byDate.values()].some((h) => h.key === 'royal_ploughing_day')) {
    const ploughing = findRoyalPloughing(yearCe, sources);
    if (ploughing && !byDate.has(ploughing.date)) {
      byDate.set(ploughing.date, {
        date: ploughing.date,
        date_be: toBuddhistIso(ploughing.date),
        day_of_week: dayOfWeek(ploughing.date),
        key: 'royal_ploughing_day',
        name_th: 'วันพืชมงคล',
        name_en: 'Royal Ploughing Ceremony Day',
        type: 'royal',
        status: base.status,
        is_day_off: true,
        substitutes_for: null,
        cabinet_resolution: null,
        confirmed_by: ploughing.confirmedBy,
      });
      if (!ploughing.trusted) safeAutoMerge = false;
      notes.push(`Added วันพืชมงคล (${ploughing.date}) from ${ploughing.confirmedBy.join(', ')}.`);
      for (const witness of [sources.pythonHolidays, sources.googleIcs]) {
        if (witness && ploughing.confirmedBy.includes(witness.source)) {
          addSourceUrl(sourceUrls, witness.url);
        }
      }
      // Clear the placeholder warning once วันพืชมงคล is present.
      for (let i = warnings.length - 1; i >= 0; i -= 1) {
        if (warnings[i]!.startsWith(MISSING_PLOUGHING_PREFIX)) warnings.splice(i, 1);
      }
    }
  }

  // 3. Discover newly announced nationwide special cabinet holidays.
  const areaScoped = new Set(sources.bot?.areaScopedDates ?? []);
  const botNationwide = new Map<string, SourceRecord>();
  for (const record of sources.bot?.records ?? []) {
    if (!record.date.startsWith(`${yearCe}-`) || isWeekend(record.date)) continue;
    if (areaScoped.has(record.date)) {
      if (!byDate.has(record.date)) {
        notes.push(
          `Skipped area-scoped BOT bank holiday on ${record.date} (Bangkok/provincial only; verify whether ครม. made it nationwide).`,
        );
      }
      continue;
    }
    botNationwide.set(record.date, record);
  }

  const pythonByDate = new Map<string, SourceRecord>();
  for (const record of sources.pythonHolidays?.records ?? []) {
    if (!record.date.startsWith(`${yearCe}-`) || isWeekend(record.date)) continue;
    if (LABOUR_DAY.test(record.name_th)) continue;
    pythonByDate.set(record.date, record);
  }

  const googleByDate = new Map<string, SourceRecord>();
  for (const record of sources.googleIcs?.records ?? []) {
    if (!record.date.startsWith(`${yearCe}-`) || isWeekend(record.date)) continue;
    if (LABOUR_DAY.test(record.name_th)) continue;
    googleByDate.set(record.date, record);
  }

  const specialDates = new Set<string>();
  for (const date of botNationwide.keys()) {
    if (!byDate.has(date)) specialDates.add(date);
  }
  for (const [date, record] of pythonByDate.entries()) {
    if (byDate.has(date)) continue;
    if (resolveName(record.name_th).type === 'special_cabinet') specialDates.add(date);
  }

  for (const date of [...specialDates].sort()) {
    const witnesses: SourceId[] = [];
    if (botNationwide.has(date)) witnesses.push('bot-html');
    if (pythonByDate.has(date)) witnesses.push('python-holidays');
    if (googleByDate.has(date)) witnesses.push('google-ics');

    const pyRecord = pythonByDate.get(date);
    const pyResolved = pyRecord ? resolveName(pyRecord.name_th) : null;
    const isSpecificNamed =
      pyResolved !== null &&
      pyResolved.matched &&
      pyResolved.type === 'special_cabinet' &&
      pyResolved.key !== 'special_cabinet_holiday';
    const name_th = isSpecificNamed ? pyRecord!.name_th : 'วันหยุดพิเศษ (ครม.)';
    const resolved = resolveName(name_th);

    // Future-year cabinet holidays without a cited มติ ครม. stay provisional so validateYear
    // enforces provenance and consumers know the citation has not been verified yet.
    const status = yearCe > currentYearCe ? 'provisional' : 'confirmed';

    byDate.set(date, {
      date,
      date_be: toBuddhistIso(date),
      day_of_week: dayOfWeek(date),
      key: resolved.key,
      name_th,
      name_en: resolved.name_en,
      type: 'special_cabinet',
      status,
      is_day_off: true,
      substitutes_for: null,
      cabinet_resolution: null,
      confirmed_by: sortSources(witnesses),
    });

    if (sources.bot && witnesses.includes('bot-html')) addSourceUrl(sourceUrls, sources.bot.url);
    if (sources.pythonHolidays && witnesses.includes('python-holidays')) {
      addSourceUrl(sourceUrls, sources.pythonHolidays.url);
    }
    if (sources.googleIcs && witnesses.includes('google-ics')) {
      addSourceUrl(sourceUrls, sources.googleIcs.url);
    }

    if (witnesses.length < 2) {
      safeAutoMerge = false;
      notes.push(
        `Proposed special cabinet holiday on ${date} from single source (${witnesses.join(', ')}) — requires human review before merging.`,
      );
    } else {
      notes.push(
        `Added special cabinet holiday on ${date} corroborated by ${witnesses.join(', ')}.`,
      );
    }

    warnings.push(
      `${date} (${name_th}) was added by CI sync from ${witnesses.join(', ')} with no มติ ครม. cited yet.`,
    );
  }

  // 4. Local YAML overrides always outrank automated sources.
  const anyProvisionalBeforeOverride = [...byDate.values()].some((h) => h.status === 'provisional');
  applyOverrideToHolidays(byDate, override, yearCe, anyProvisionalBeforeOverride);

  const holidays = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  const status = holidays.some((h) => h.status === 'provisional') ? 'provisional' : 'confirmed';

  return {
    year: {
      year: yearCe,
      year_be: yearBe,
      status,
      frozen: base.frozen,
      generated_at: base.generated_at,
      source_urls: sourceUrls,
      holidays,
      warnings,
    },
    seeded,
    safeAutoMerge,
    notes,
  };
}

export interface SyncPrSummary {
  diffs: YearDiff[];
  warnings: Map<number, string[]>;
  frozenYears: number[];
  seededYears: number[];
  notes: Map<number, string[]>;
  safeAutoMerge: boolean;
}

/** Render a pull request description for CI auto-sync runs. */
export function renderSyncPullRequestBody(summary: SyncPrSummary): string {
  const lines: string[] = [];

  lines.push('Automated CI sync of Thai government holiday data.', '');

  if (summary.safeAutoMerge) {
    lines.push(
      '> [!NOTE]',
      '> Every change in this update is deterministic or corroborated by at least two independent sources.',
      '',
    );
  } else {
    lines.push(
      '> [!IMPORTANT]',
      '> This update includes an uncorroborated single-source finding or ran with an unavailable witness. Review before merging.',
      '',
    );
  }

  if (summary.frozenYears.length > 0) {
    lines.push(
      '## Frozen ended years',
      '',
      ...summary.frozenYears.map((y) => `- Marked พ.ศ. ${y} as \`frozen: true\`.`),
      '',
    );
  }

  if (summary.seededYears.length > 0) {
    lines.push(
      '## Seeded provisional years',
      '',
      ...summary.seededYears.map(
        (y) => `- Created provisional calendar for พ.ศ. ${y} from statutory and lunar rules.`,
      ),
      '',
    );
  }

  for (const [yearBe, yearNotes] of summary.notes.entries()) {
    if (yearNotes.length === 0) continue;
    lines.push(`### Sync notes (พ.ศ. ${yearBe})`, '');
    for (const note of yearNotes) lines.push(`- ${note}`);
    lines.push('');
  }

  const substantive = summary.diffs.filter((d) => !isEmpty(d));
  if (substantive.length > 0) {
    const rendered = renderPullRequestBody(substantive, summary.warnings)
      .replace(/^Automated refresh of Thai government holiday data\.\n\n/, '')
      .replace(
        /Sources: \[MyHora\][\s\S]*$/,
        'Sources: [Bank of Thailand](https://www.bot.or.th/th/financial-institutions-holiday.html), ' +
          '[python-holidays](https://github.com/vacanza/holidays), Google Thai holiday calendar, ' +
          'and computed statutory/lunar rules.',
      );
    lines.push(rendered);
  } else if (summary.frozenYears.length === 0 && summary.seededYears.length === 0) {
    lines.push('No changes detected.');
  }

  return lines.join('\n');
}
