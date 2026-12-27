import { MAX_SUBSTITUTION_GAP_DAYS, type SourceRecord } from '../schema.js';
import { addDays, ceYear, dayOfWeek, iso, isWeekend } from './dates.js';

export interface Observance {
  date: string;
  name_th: string;
}

/**
 * Standard Thai government substitution rule (วันหยุดชดเชย) used when CI seeds a
 * provisional future year before MyHora or ครม. has published it.
 *
 * Mirrors observed cabinet practice across 2560-2570:
 *  - A statutory or Buddhist holiday falling on Saturday or Sunday rolls onto the next
 *    working day not already occupied by another holiday.
 *  - When BOTH Saturday and Sunday of the same weekend are observances (e.g. Songkran
 *    13-14 Apr or Asarnha + Khao Phansa), government offices grant a single substitution
 *    day compensating the weekend pair (attributed to the Sunday observance).
 *  - If 31 December of the previous year fell on a weekend, its substitution carries over
 *    into early January of this year (unless 1 January was Sunday, forming a Sat/Sun pair).
 *  - Substitutions that spill into the following year (31 December on a weekend) belong to
 *    that next year and are excluded here.
 */
export function computeStandardSubstitutions(
  yearBe: number,
  observances: Observance[],
): SourceRecord[] {
  const yearCe = ceYear(yearBe);
  const byDate = new Map<string, Observance>();

  for (const obs of observances) {
    if (!byDate.has(obs.date)) byDate.set(obs.date, obs);
  }
  // Only carry over 31 December of the previous year when 1 January is present, so a
  // partial observance slice can never place a substitution on top of New Year's Day.
  const prevNewYearsEve = iso(yearCe - 1, 12, 31);
  if (byDate.has(iso(yearCe, 1, 1)) && isWeekend(prevNewYearsEve)) {
    byDate.set(prevNewYearsEve, { date: prevNewYearsEve, name_th: 'วันสิ้นปี' });
  }

  const sorted = [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
  const taken = new Set(sorted.map((o) => o.date));
  const records: SourceRecord[] = [];

  for (const obs of sorted) {
    if (!isWeekend(obs.date)) continue;
    // A Saturday + Sunday holiday pair gets a single compensatory weekday, attributed to Sunday.
    if (dayOfWeek(obs.date) === 'saturday' && byDate.has(addDays(obs.date, 1))) continue;

    let candidate = addDays(obs.date, 1);
    for (let step = 1; step <= MAX_SUBSTITUTION_GAP_DAYS; step += 1) {
      if (!isWeekend(candidate) && !taken.has(candidate)) break;
      candidate = addDays(candidate, 1);
    }
    if (isWeekend(candidate) || taken.has(candidate)) continue;

    taken.add(candidate);
    if (!candidate.startsWith(`${yearCe}-`)) continue;

    records.push({
      source: 'rules',
      date: candidate,
      name_th: 'วันหยุดชดเชย',
      type: 'substitution',
      is_day_off: true,
      substitutes_for: { date: obs.date, name_th: obs.name_th },
    });
  }

  return records.sort((a, b) => a.date.localeCompare(b.date));
}
