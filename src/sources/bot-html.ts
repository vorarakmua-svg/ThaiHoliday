import * as cheerio from 'cheerio';
import { z } from 'zod';
import type { SourceResult } from '../schema.js';
import { fetchText } from '../http.js';
import { ceYear, iso, isValidIsoDate, monthFromThaiFull, THAI_MONTH_FULL } from '../rules/dates.js';
import { normaliseThai } from '../rules/names.js';

export const BOT_SOURCE = 'bot-html' as const;

export const BOT_URL = 'https://www.bot.or.th/th/financial-institutions-holiday.html';

/**
 * Structured JSON backing BOT's official holiday calendar widget, per Buddhist year.
 * Free, public, no API key, and keeps historical years accessible even after the main
 * webpage banner rolls over to next year.
 */
export function botModelUrl(yearBe: number): string {
  return `https://www.bot.or.th/content/bot/th/financial-institutions-holiday/jcr:content/root/container/holidaycalendar_copy.model.${yearBe}.json`;
}

/** A date written out in full, as BOT announcements phrase it: "วันศุกร์ที่ 16 ตุลาคม 2569". */
const FULL_THAI_DATE = new RegExp(
  `(\\d{1,2})\\s*(${THAI_MONTH_FULL.join('|')})\\s*(\\d{4})`,
  'g',
);

/**
 * The phrase BOT uses when a day is granted on top of the customary holidays.
 * Uses "เป็นกรณีพิเศษ" rather than "เพิ่มเป็นกรณีพิเศษ" because BOT occasionally drops
 * "เพิ่ม" in banner text (e.g. the 16 ธันวาคม 2569 royal cremation announcement).
 */
const SPECIAL_GRANT = 'เป็นกรณีพิเศษ';

/** BOT explicitly marks area-only grants (e.g. Bangkok-only bank holidays). */
const AREA_SCOPED = /ในพื้นที่|เฉพาะพื้นที่|เฉพาะจังหวัด|กรุงเทพมหานคร/;

/**
 * How far after a date (or a conjoined list of dates) the grant phrase may sit and still
 * refer to it. BOT phrases each grant as the date(s) followed by the description, so only
 * the text after the final date in a list — and before the next unrelated date — belongs
 * to it. Looking backwards as well would let the page heading ("...วันหยุดทำการเพิ่มเป็น
 * กรณีพิเศษ...ประจำปี พ.ศ. 2569") mark any ordinary holiday listed just below it as a
 * cabinet grant.
 */
const CONTEXT_WINDOW = 250;

/**
 * Text allowed between consecutive dates that share a single "เป็นกรณีพิเศษ"
 * predicate, e.g. "2 มิถุนายน 2568 และวันจันทร์ที่ 11 สิงหาคม 2568". Requires an explicit
 * separator/conjunction so adjacent calendar rows ("1 มกราคม 2569 วันขึ้นปีใหม่ 2 มกราคม 2569")
 * are never merged into one grant.
 */
const DATE_CONNECTOR =
  /^\s*(?:,|และ|รวมทั้ง|กับ)\s*(?:วัน(?:อาทิตย์|จันทร์|อังคาร|พุธ|พฤหัสบดี|ศุกร์|เสาร์)(?:ที่)?|วันที่)?\s*$/;

const BotModelSchema = z.object({
  notFoundEventLabel: z.string(),
  holidayCalendarLists: z
    .array(
      z.object({
        holidayDescription: z.string(),
        date: z.string(),
        month: z.string(),
        year: z.string(),
      }),
    )
    .optional(),
});

export interface BotFetchResult extends SourceResult {
  /** True when BOT has published the regular holiday table for this year. */
  hasSchedule: boolean;
  /** Special grant dates that BOT explicitly scoped to Bangkok or specific provinces. */
  areaScopedDates: string[];
}

/**
 * Parse BOT's structured per-year JSON model.
 *
 * Only special grants are returned as records: BOT's regular list excludes วันพืชมงคล
 * and วันเข้าพรรษา and includes วันแรงงาน, so importing it wholesale would be wrong for
 * วันหยุดราชการ. Area-scoped grants (such as Bangkok-only bank holidays) are recorded in
 * `areaScopedDates` so CI auto-sync will not promote a local bank holiday to a nationwide
 * government day off on its own.
 */
export function parseBotJson(raw: string, yearBe: number): BotFetchResult {
  const model = BotModelSchema.parse(JSON.parse(raw));
  const yearCe = ceYear(yearBe);
  const items = model.holidayCalendarLists ?? [];
  const seen = new Set<string>();
  const records: SourceResult['records'] = [];
  const areaScopedDates: string[] = [];

  for (const item of items) {
    const dayMatch = /(\d{1,2})/.exec(item.date);
    const month = monthFromThaiFull(item.month);
    const be = Number(item.year.trim());
    if (!dayMatch || month === null || be !== yearBe) continue;

    const description = normaliseThai(item.holidayDescription);
    if (!description.includes(SPECIAL_GRANT)) continue;

    const date = iso(yearCe, month, Number(dayMatch[1]));
    if (!isValidIsoDate(date) || seen.has(date)) continue;
    seen.add(date);

    if (AREA_SCOPED.test(description)) areaScopedDates.push(date);

    records.push({
      source: BOT_SOURCE,
      date,
      name_th: 'วันหยุดพิเศษ (ครม.)',
      type: 'special_cabinet',
      is_day_off: true,
    });
  }

  return {
    source: BOT_SOURCE,
    url: botModelUrl(yearBe),
    records,
    warnings: [],
    hasSchedule: items.length > 0,
    areaScopedDates,
  };
}

/**
 * The Bank of Thailand announces financial-institution holidays, which usually follow ครม.
 * for one-off grants. That makes the page a useful second witness for special cabinet days:
 * it confirmed 16 ตุลาคม 2569 while MyHora's calendar table still had no row for it.
 *
 * It is a witness only. Bank holidays are not government holidays — BOT can grant banks a
 * day that government offices work, or scope one to Bangkok — so in the merge BOT may
 * confirm a date a government source found but never add one, and the watch reports its
 * grants as leads to check against the มติ ครม., not as facts.
 *
 * Only special grants are read. BOT's regular list is a different set from the government
 * one — it excludes วันพืชมงคล and includes วันแรงงาน — so importing it wholesale would be
 * wrong for this API. Note also that BOT sometimes scopes a grant to Bangkok only; that
 * nuance applies to banks, not to the nationwide วันหยุดราชการ this project publishes.
 */
export function parseBotHtml(html: string, yearBe: number): BotFetchResult {
  const yearCe = ceYear(yearBe);
  const text = cheerio.load(html).text().replace(/\s+/g, ' ');
  const seen = new Set<string>();
  const records: SourceResult['records'] = [];
  const areaScopedDates: string[] = [];

  const matches = [...text.matchAll(FULL_THAI_DATE)];
  for (let i = 0; i < matches.length; ) {
    let end = i;
    while (end + 1 < matches.length) {
      const current = matches[end]!;
      const following = matches[end + 1]!;
      const between = text.slice(current.index + current[0].length, following.index);
      if (!DATE_CONNECTOR.test(between)) break;
      end += 1;
    }

    const last = matches[end]!;
    const start = last.index + last[0].length;
    const next = matches[end + 1]?.index ?? text.length;
    const context = text.slice(start, Math.min(next, start + CONTEXT_WINDOW));

    if (context.includes(SPECIAL_GRANT)) {
      const isAreaScoped = AREA_SCOPED.test(context);
      for (let j = i; j <= end; j += 1) {
        const match = matches[j]!;
        const day = Number(match[1]);
        const month = monthFromThaiFull(match[2]!);
        const be = Number(match[3]);
        if (month === null || be !== yearBe) continue;

        const date = iso(yearCe, month, day);
        if (!isValidIsoDate(date) || seen.has(date)) continue;
        seen.add(date);
        if (isAreaScoped) areaScopedDates.push(date);

        records.push({
          source: BOT_SOURCE,
          date,
          name_th: 'วันหยุดพิเศษ (ครม.)',
          type: 'special_cabinet',
          is_day_off: true,
        });
      }
    }

    i = end + 1;
  }

  return {
    source: BOT_SOURCE,
    url: BOT_URL,
    records,
    warnings: [],
    hasSchedule: false,
    areaScopedDates,
  };
}

/**
 * Text the holiday page has always carried. Zero special grants is the normal state of the
 * page, so an empty result cannot reveal a moved page or an error document on its own.
 */
const PAGE_MARKER = 'วันหยุดของสถาบันการเงิน';

async function fetchBotPage(yearBe: number): Promise<BotFetchResult> {
  const html = await fetchText(BOT_URL);
  if (!html.includes(PAGE_MARKER)) {
    throw new Error(`${BOT_URL} no longer looks like the financial-institution holiday page.`);
  }
  return parseBotHtml(html, yearBe);
}

/**
 * Fetch BOT's holiday data for one Buddhist year, preferring its structured per-year JSON
 * model and falling back to the HTML announcement banner if the JSON endpoint fails (or
 * checking the banner alongside an unpublished future year).
 */
export async function fetchBotYear(yearBe: number): Promise<BotFetchResult> {
  try {
    const jsonResult = parseBotJson(await fetchText(botModelUrl(yearBe)), yearBe);
    if (jsonResult.hasSchedule) return jsonResult;

    // Year not yet in BOT's calendar table — check the main page banner best-effort in
    // case an early cabinet grant was announced there first.
    try {
      const pageResult = await fetchBotPage(yearBe);
      if (pageResult.records.length === 0) return jsonResult;
      const seen = new Set(jsonResult.records.map((r) => r.date));
      const areaScoped = new Set(jsonResult.areaScopedDates);
      for (const date of pageResult.areaScopedDates) areaScoped.add(date);
      return {
        ...jsonResult,
        records: [...jsonResult.records, ...pageResult.records.filter((r) => !seen.has(r.date))],
        areaScopedDates: [...areaScoped],
      };
    } catch {
      return jsonResult;
    }
  } catch {
    return fetchBotPage(yearBe);
  }
}

export async function fetchBotHtml(yearBe: number): Promise<SourceResult> {
  return fetchBotYear(yearBe);
}
