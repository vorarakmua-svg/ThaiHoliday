import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { beYear, ceYear, currentYearCe } from './rules/dates.js';
import { collectYear } from './collect.js';
import { buildSite, DATA_DIR, dataPath, listYears, readYear, writeYear } from './build.js';
import { diffYear, isEmpty, renderPullRequestBody, summarizeRefreshOutput, type YearDiff } from './diff.js';
import { validateParsed } from './validate.js';
import { loadOverride } from './overrides.js';
import { parseVerifyYear, parseYearList } from './args.js';
import { compareYear, renderWatchReport, type WatchFinding } from './watch.js';
import { fetchBotHtml, fetchBotYear, type BotFetchResult } from './sources/bot-html.js';
import { fetchGoogleIcs } from './sources/google-ics.js';
import { loadPythonHolidays } from './sources/python-holidays.js';
import { renderSyncPullRequestBody, syncYear } from './sync.js';
import type { HolidayYear, SourceResult } from './schema.js';

function currentYearBe(): number {
  return beYear(currentYearCe());
}

function flag(args: string[], name: string): boolean {
  return args.includes(`--${name}`);
}

function option(args: string[], name: string): string | undefined {
  const prefix = `--${name}=`;
  return args.find((a) => a.startsWith(prefix))?.slice(prefix.length);
}

function writeGithubOutput(values: Record<string, string | number | boolean>): void {
  const summaryFile = process.env['GITHUB_OUTPUT'];
  if (!summaryFile) return;
  const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`);
  writeFileSync(summaryFile, `${lines.join('\n')}\n`, { flag: 'a' });
}

/**
 * Re-collect the years that can still change and report what moved.
 *
 * Frozen years are skipped: once ครม. has been and gone, a settled year should never be
 * quietly rewritten by a source that changed its markup.
 */
async function refresh(args: string[]): Promise<number> {
  const dryRun = flag(args, 'dry-run');
  const force = flag(args, 'force');
  const thisYear = currentYearBe();
  const years = parseYearList(option(args, 'years'), [thisYear, thisYear + 1]);

  const diffs: YearDiff[] = [];
  const warnings = new Map<number, string[]>();
  // Validate every year before writing any file, so a failure on year N never leaves
  // years 1..N-1 half-written in the working tree.
  const pendingWrites: HolidayYear[] = [];

  for (const yearBe of years) {
    const existing = readYear(yearBe);
    if (existing?.frozen) {
      console.error(`พ.ศ. ${yearBe} is frozen; skipping.`);
      continue;
    }

    console.error(`Collecting พ.ศ. ${yearBe} ...`);
    const collected = await collectYear(yearBe, { requirePrimary: true });

    // Ignore the timestamp when comparing, or every run would look like a change.
    const comparable = { ...collected, generated_at: existing?.generated_at ?? collected.generated_at };
    const diff = diffYear(existing, comparable);
    diffs.push(diff);
    warnings.set(yearBe, collected.warnings);

    if (isEmpty(diff) && !force) {
      console.error(`  no changes for ${yearBe}`);
      continue;
    }
    if (isEmpty(diff)) {
      console.error(`  no holiday changes for ${yearBe} (rewriting metadata due to --force)`);
    } else {
      console.error(
        `  ${diff.added.length} added, ${diff.removed.length} removed, ${diff.changed.length} changed`,
      );
    }

    // Never write a year CI would reject. Writing it anyway leaves a broken file in the
    // working tree, and on the self-hosted path a pull request that can only fail.
    const { errors } = validateParsed(collected);
    if (errors.length > 0) {
      for (const error of errors) console.error(`  invalid: ${error}`);
      throw new Error(`พ.ศ. ${yearBe} failed validation after collection; nothing was written.`);
    }
    pendingWrites.push(collected);
  }

  if (!dryRun) {
    for (const collected of pendingWrites) writeYear(collected);
  }

  const body = renderPullRequestBody(diffs, warnings);

  const bodyFile = option(args, 'body-file');
  if (bodyFile) writeFileSync(bodyFile, `${body}\n`, 'utf8');
  else console.log(body);

  writeGithubOutput(summarizeRefreshOutput(diffs, pendingWrites.map((y) => y.year_be)));

  return 0;
}

/**
 * Compare the sources reachable from CI against the committed data.
 *
 * Writes nothing and never rebuilds a year — it only reports what the Bank of Thailand and
 * Google know that this repository does not, so a new มติ ครม. surfaces even where MyHora
 * is blocked.
 */
async function watch(args: string[]): Promise<number> {
  const thisYear = currentYearBe();
  const years = parseYearList(option(args, 'years'), [thisYear, thisYear + 1]);
  const findings: WatchFinding[] = [];
  // A watchdog that cannot see is worse than none: it reports a quiet day every day. Any
  // sign that a source is unreadable fails the run, so the outage is noticed.
  const blind: string[] = [];

  for (const yearBe of years) {
    // A year nobody has collected yet is still watched, against BOT alone: a grant for next
    // year is exactly the news that should prompt collecting it. Google is left out there,
    // since every one of its holidays would be "missing".
    const committed = readYear(yearBe);
    const baseline: HolidayYear = committed ?? {
      year: ceYear(yearBe),
      year_be: yearBe,
      status: 'provisional',
      frozen: false,
      generated_at: '',
      source_urls: [],
      holidays: [],
      warnings: [],
    };
    if (!committed) console.error(`No committed data for พ.ศ. ${yearBe}; watching BOT only.`);

    const loaders = [['bot-html', () => fetchBotHtml(yearBe)]] as [string, () => Promise<SourceResult>][];
    if (committed) {
      loaders.push(['google-ics', () => fetchGoogleIcs(yearBe)]);
      loaders.push(['python-holidays', () => loadPythonHolidays(yearBe)]);
    }

    const reachable: SourceResult[] = [];
    for (const [label, load] of loaders) {
      try {
        const result = await load();
        // Google and python-holidays always list this year's and next year's holidays; none
        // at all means the feed or its format changed, not that Thailand stopped having them.
        if (label !== 'bot-html' && result.records.length === 0) {
          blind.push(`${label} returned no holidays for ${yearBe}`);
        }
        reachable.push(result);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        blind.push(`${label} unavailable for ${yearBe}`);
        console.error(`  ${label} unavailable: ${detail}`);
      }
    }

    const yearFindings = compareYear(baseline, reachable);
    console.error(`พ.ศ. ${yearBe}: ${yearFindings.length} finding(s)`);
    findings.push(...yearFindings);
  }

  const bodyFile = option(args, 'body-file');
  if (findings.length > 0) {
    const report = renderWatchReport(findings);
    if (bodyFile) writeFileSync(bodyFile, `${report}\n`, 'utf8');
    else console.log(report);
  }

  writeGithubOutput({
    findings: findings.length > 0,
    cabinet: findings.some((f) => f.severity === 'cabinet'),
    count: findings.length,
  });

  if (blind.length > 0) {
    console.error(`The watch could not see everything (${blind.join('; ')}). Failing so it is noticed.`);
    return 1;
  }
  return 0;
}

/**
 * CI-safe autonomous sync using only sources reachable from GitHub hosted runners
 * (computed rules, BOT per-year JSON, python-holidays, Google ICS, and YAML overrides).
 *
 * Automatically freezes ended years, seeds next year as provisional if missing, fills
 * วันพืชมงคล, and surfaces or adds nationwide special cabinet holidays without touching
 * MyHora or losing existing MyHora data.
 */
async function sync(args: string[]): Promise<number> {
  const dryRun = flag(args, 'dry-run');
  const noFreeze = flag(args, 'no-freeze');
  const yearsOpt = option(args, 'years');
  const thisYear = currentYearBe();
  const years = parseYearList(yearsOpt, [thisYear, thisYear + 1]);

  const pendingWrites: HolidayYear[] = [];
  const frozenYears: number[] = [];
  const seededYears: number[] = [];
  const diffs: YearDiff[] = [];
  const warnings = new Map<number, string[]>();
  const notes = new Map<number, string[]>();
  const blind: string[] = [];
  let safeAutoMerge = true;

  // On standard runs, automatically freeze ended years before the current Buddhist year.
  if (!noFreeze && yearsOpt === undefined) {
    for (const yearBe of listYears()) {
      if (yearBe >= thisYear) continue;
      const existing = readYear(yearBe);
      if (!existing || existing.frozen) continue;
      const frozen = { ...existing, frozen: true };
      const { errors } = validateParsed(frozen);
      if (errors.length > 0) {
        for (const error of errors) console.error(`  invalid ${yearBe}: ${error}`);
        throw new Error(`พ.ศ. ${yearBe} failed validation while freezing; nothing was written.`);
      }
      pendingWrites.push(frozen);
      frozenYears.push(yearBe);
      console.error(`Auto-freezing ended year พ.ศ. ${yearBe}.`);
    }
  }

  for (const yearBe of years) {
    const existing = readYear(yearBe);
    if (existing?.frozen) {
      console.error(`พ.ศ. ${yearBe} is frozen; skipping.`);
      continue;
    }

    console.error(`Syncing พ.ศ. ${yearBe} from CI-reachable sources ...`);

    let bot: BotFetchResult | null = null;
    try {
      bot = await fetchBotYear(yearBe);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      blind.push(`bot-html unavailable for ${yearBe}`);
      console.error(`  bot-html unavailable: ${detail}`);
    }

    let pythonHolidays: SourceResult | null = null;
    try {
      pythonHolidays = await loadPythonHolidays(yearBe);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      blind.push(`python-holidays unavailable for ${yearBe}`);
      console.error(`  python-holidays unavailable: ${detail}`);
    }

    let googleIcs: SourceResult | null = null;
    try {
      googleIcs = await fetchGoogleIcs(yearBe);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      blind.push(`google-ics unavailable for ${yearBe}`);
      console.error(`  google-ics unavailable: ${detail}`);
    }

    if (!bot && !pythonHolidays && !googleIcs) {
      throw new Error(`All CI sources failed for พ.ศ. ${yearBe}; aborting sync.`);
    }

    const outcome = syncYear({
      yearBe,
      existing,
      sources: { bot, pythonHolidays, googleIcs },
      override: loadOverride(yearBe),
      currentYearCe: ceYear(thisYear),
      now: new Date().toISOString(),
    });

    const comparable = {
      ...outcome.year,
      generated_at: existing?.generated_at ?? outcome.year.generated_at,
    };
    const diff = diffYear(existing, comparable);
    diffs.push(diff);
    warnings.set(yearBe, outcome.year.warnings);
    if (outcome.notes.length > 0) notes.set(yearBe, outcome.notes);

    if (isEmpty(diff) && !outcome.seeded) {
      console.error(`  no changes for ${yearBe}`);
      continue;
    }

    const { errors } = validateParsed(outcome.year);
    if (errors.length > 0) {
      for (const error of errors) console.error(`  invalid: ${error}`);
      throw new Error(`พ.ศ. ${yearBe} failed validation after sync; nothing was written.`);
    }

    if (outcome.seeded) seededYears.push(yearBe);
    if (!outcome.safeAutoMerge) safeAutoMerge = false;
    pendingWrites.push(outcome.year);
    console.error(
      outcome.seeded
        ? `  seeded provisional calendar for ${yearBe} (${outcome.year.holidays.length} entries)`
        : `  ${diff.added.length} added, ${diff.removed.length} removed, ${diff.changed.length} changed`,
    );
  }

  if (blind.length > 0) safeAutoMerge = false;

  if (!dryRun) {
    for (const year of pendingWrites) writeYear(year);
  }

  const writtenYears = [...new Set(pendingWrites.map((y) => y.year_be))].sort((a, b) => a - b);
  const changed = writtenYears.length > 0;
  const cabinetChange = diffs.some((d) => !isEmpty(d) && d.cabinetChange);
  const canAutoMerge = changed && safeAutoMerge;

  const body = renderSyncPullRequestBody({
    diffs,
    warnings,
    frozenYears,
    seededYears,
    notes,
    safeAutoMerge: canAutoMerge,
  });

  const bodyFile = option(args, 'body-file');
  if (bodyFile) writeFileSync(bodyFile, `${body}\n`, 'utf8');
  else console.log(body);

  writeGithubOutput({
    changed,
    cabinet_change: cabinetChange,
    safe_auto_merge: canAutoMerge,
    years: writtenYears.join(' '),
    frozen_years: frozenYears.join(' '),
  });

  return 0;
}

/** Collect one year live and print it without writing anything. */
async function verify(args: string[]): Promise<number> {
  const yearBe = parseVerifyYear(args, currentYearBe());
  const year = await collectYear(yearBe);
  const errors = validateParsed(year).errors;

  console.log(JSON.stringify(year, null, 2));
  for (const warning of year.warnings) console.error(`warning: ${warning}`);
  for (const error of errors) console.error(`error: ${error}`);
  return errors.length > 0 ? 1 : 0;
}

function validate(): number {
  const years = listYears();
  if (years.length === 0) {
    console.error(`No data files found in ${DATA_DIR}/.`);
    return 1;
  }

  let failed = 0;
  const parsedYears: HolidayYear[] = [];
  for (const yearBe of years) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(dataPath(yearBe), 'utf8'));
    } catch (error) {
      failed += 1;
      console.log(`FAIL  ${yearBe}`);
      console.log(`      Invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }

    const { year, errors } = validateParsed(raw);
    if (year) parsedYears.push(year);
    if (errors.length === 0) {
      console.log(`ok    ${yearBe}`);
      continue;
    }
    failed += 1;
    console.log(`FAIL  ${yearBe}`);
    for (const error of errors) console.log(`      ${error}`);
  }

  // Frozen years are what stop the refresh bot rewriting settled history, but freezing is
  // a manual step each January. Say so where CI will show it, without failing the build.
  const current = currentYearBe();
  for (const year of parsedYears) {
    if (year.year_be < current && year.frozen === false) {
      const message = `พ.ศ. ${year.year_be} has ended but is not frozen. Run: npx tsx src/cli.ts freeze --years=${year.year_be}`;
      console.log(process.env['GITHUB_ACTIONS'] ? `::warning::${message}` : `note  ${message}`);
    }
  }

  console.log(`\n${years.length - failed}/${years.length} year files valid.`);
  return failed > 0 || !validateOverrides() ? 1 : 0;
}

/**
 * Overrides are only read during a refresh, which runs off CI. Without this a malformed
 * file would sit unnoticed until the next person tried to collect that year.
 */
function validateOverrides(root = join(DATA_DIR, 'overrides')): boolean {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return true;
  }

  let ok = true;
  for (const name of names.sort()) {
    if (name === 'README.md') continue;
    const match = /^(\d{4})\.yaml$/.exec(name);
    if (!match) {
      console.log(`FAIL  overrides/${name}`);
      console.log('      Not named <yearBe>.yaml, so the collector would never read it.');
      ok = false;
      continue;
    }
    try {
      loadOverride(Number(match[1]), root);
      console.log(`ok    overrides/${name}`);
    } catch (error) {
      console.log(`FAIL  overrides/${name}`);
      console.log(`      ${error instanceof Error ? error.message : String(error)}`);
      ok = false;
    }
  }
  return ok;
}

function build(): number {
  const result = buildSite();
  console.log(`Built ${result.years.length} years into public/v1 (${result.files.length} files).`);
  return 0;
}

/**
 * Mark years settled so the refresh bot stops proposing changes to them.
 *
 * Run this each January for the year just ended, once its ครม. record is complete. A
 * frozen year is never re-collected, and CI fails if its file changes.
 */
function freeze(args: string[]): number {
  const yearsOpt = option(args, 'years');
  const positional = args.filter((a) => !a.startsWith('--years='));
  if (yearsOpt !== undefined && positional.length > 0) {
    throw new Error(`Unexpected arguments alongside --years: "${positional.join(' ')}".`);
  }
  const years =
    yearsOpt !== undefined
      ? parseYearList(yearsOpt, [])
      : positional.length > 0
        ? parseYearList(positional.join(','), [])
        : [];
  if (years.length === 0) {
    console.error('Nothing to freeze. Pass years, e.g. freeze --years=2560-2568');
    return 1;
  }

  const current = currentYearBe();
  let failed = 0;
  for (const yearBe of years) {
    if (yearBe >= current) {
      console.error(`Refusing to freeze พ.ศ. ${yearBe}: it is not over yet.`);
      failed += 1;
      continue;
    }
    const year = readYear(yearBe);
    if (!year) {
      console.error(`No data file for พ.ศ. ${yearBe}.`);
      failed += 1;
      continue;
    }
    writeYear({ ...year, frozen: true });
    console.log(`froze ${yearBe}`);
  }
  return failed > 0 ? 1 : 0;
}

const USAGE = `Thai holiday collector

  refresh [--dry-run] [--force] [--years=2569,2570] [--body-file=PATH]
        Re-collect changeable years from MyHora, write data/, and print a pull request body.
  sync [--dry-run] [--no-freeze] [--years=2569,2570] [--body-file=PATH]
        CI-safe sync from BOT JSON, python-holidays, Google ICS and rules; freezes ended years
        and seeds provisional future years.
  verify [YEAR_BE]
        Collect one year live and print it. Writes nothing.
  watch [--years=...] [--body-file=PATH]
        Compare CI-reachable sources against committed data. Reports only; writes nothing.
  validate
        Check every file in data/ against the schema and the sanity rules.
  build
        Copy data/ into public/v1 for GitHub Pages.
  freeze --years=2560-2568
        Mark finished years settled so the refresh bot leaves them alone.
`;

async function main(): Promise<number> {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case 'refresh':
      return refresh(args);
    case 'sync':
      return sync(args);
    case 'verify':
      return verify(args);
    case 'watch':
      return watch(args);
    case 'validate':
      return validate();
    case 'build':
      return build();
    case 'freeze':
      return freeze(args);
    default:
      console.error(USAGE);
      return command === undefined || command === '--help' ? 0 : 1;
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    console.error(error instanceof Error ? error.stack : String(error));
    process.exitCode = 1;
  },
);
