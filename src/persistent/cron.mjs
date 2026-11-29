const MINUTE = 60_000;
const DAY = 86_400_000;

function field(text, min, max, name) {
  const values = new Set();
  for (const part of text.split(',')) {
    const match = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!match) throw new Error(`Invalid cron ${name}: ${text}`);
    const step = match[2] === undefined ? 1 : Number(match[2]);
    const range = match[1].split('-').map(Number);
    const start = match[1] === '*' ? min : range[0];
    const end = match[1] === '*' ? max : range[1] ?? (match[2] ? max : start);
    if (!Number.isSafeInteger(step) || step < 1 || start < min || end > max || start > end) {
      throw new Error(`Invalid cron ${name}: ${text}`);
    }
    for (let value = start; value <= end; value += step) values.add(name === 'weekday' && value === 7 ? 0 : value);
  }
  return { values: [...values].sort((a, b) => a - b), wildcard: text.startsWith('*') };
}

function parse(expression, timezone) {
  if (typeof expression !== 'string' || expression.trim().split(/\s+/).length !== 5) {
    throw new Error('Cron expression must contain exactly five fields');
  }
  const parts = expression.trim().split(/\s+/);
  const fields = [[0, 59, 'minute'], [0, 23, 'hour'], [1, 31, 'day'], [1, 12, 'month'], [0, 7, 'weekday']]
    .map(([min, max, name], i) => field(parts[i], min, max, name));
  if (typeof timezone !== 'string' || !timezone) throw new Error('Invalid cron timezone');
  let formatter;
  try {
    formatter = new Intl.DateTimeFormat('en-US', { timeZone: timezone, calendar: 'gregory', numberingSystem: 'latn',
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric', hourCycle: 'h23' });
  } catch { throw new Error(`Invalid cron timezone: ${timezone}`); }
  const matchesDay = date => {
    if (!fields[3].values.includes(date.getUTCMonth() + 1)) return false;
    const dom = fields[2].values.includes(date.getUTCDate());
    const dow = fields[4].values.includes(date.getUTCDay());
    return fields[2].wildcard || fields[4].wildcard ? dom && dow : dom || dow;
  };
  // Gregorian weekdays and leap dates repeat every 400 years. This check has no Intl calls.
  let possible = false;
  for (let day = Date.UTC(2000, 0, 1); day < Date.UTC(2400, 0, 1); day += DAY) {
    if (matchesDay(new Date(day))) { possible = true; break; }
  }
  if (!possible) throw new Error(`Impossible cron expression (no matching calendar date): ${expression}`);
  return { fields, formatter, matchesDay };
}

/** Validate numeric five-field cron syntax, calendar feasibility and an Intl timezone. */
export function validateCron(expression, timezone = 'UTC') {
  parse(expression, timezone);
}

function wallTime(formatter, epoch) {
  const parts = Object.fromEntries(formatter.formatToParts(epoch).map(part => [part.type, part.value]));
  const date = new Date(0);
  date.setUTCFullYear(Number(parts.year), Number(parts.month) - 1, Number(parts.day));
  date.setUTCHours(Number(parts.hour), Number(parts.minute), Number(parts.second), 0);
  return date.getTime();
}

/**
 * Return the next UTC minute boundary strictly after afterEpochMs.
 * Repeated fall-back minutes fire twice; nonexistent spring-forward minutes are skipped.
 * Search local calendar dates first, then resolve matching wall times using nearby offsets.
 * A 400-year bound covers a complete Gregorian cycle, without minute-by-minute Intl scans.
 */
export function nextCronTime(expression, afterEpochMs, timezone = 'UTC') {
  const { fields, formatter, matchesDay } = parse(expression, timezone);
  if (typeof afterEpochMs !== 'number' || !Number.isFinite(afterEpochMs) || !Number.isFinite(new Date(afterEpochMs).getTime())) {
    throw new Error('afterEpochMs must be a finite valid epoch timestamp');
  }
  const local = wallTime(formatter, afterEpochMs);
  const start = Math.floor(local / DAY) * DAY;
  for (let index = 0; index <= 146097; index++) {
    const day = start + index * DAY;
    if (!Number.isFinite(new Date(day + 2 * DAY).getTime())) break;
    if (!matchesDay(new Date(day))) continue;
    const offsets = new Set();
    // Cover both sides of transitions, including half-hour DST and skipped civil days.
    for (let delta = -36; delta <= 36; delta += 6) {
      const sample = day + delta * 3_600_000;
      offsets.add(wallTime(formatter, sample) - sample);
    }
    let best = Infinity;
    for (const hour of fields[1].values) for (const minute of fields[0].values) {
      const wall = day + hour * 3_600_000 + minute * MINUTE;
      for (const offset of offsets) {
        const candidate = wall - offset;
        if (candidate > afterEpochMs && candidate < best && candidate % MINUTE === 0 && wallTime(formatter, candidate) === wall) best = candidate;
      }
    }
    if (best !== Infinity) return best;
  }
  throw new Error(`No matching cron instant within 400 years or supported Date range: ${expression} (${timezone})`);
}
