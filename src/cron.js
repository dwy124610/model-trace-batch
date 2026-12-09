export const defaultCron = '0 8,12,18 * * *';

const minuteMs = 60_000;
const hourMs = 60 * minuteMs;
const dayMs = 24 * hourMs;
const beijingOffset = 8 * hourMs;
const limits = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

function field(value, [min, max]) {
  const values = new Set();
  for (const item of value.split(',')) {
    const match = /^(\*|\d{1,2})(?:-(\d{1,2}))?(?:\/(\d{1,2}))?$/.exec(item);
    if (!match) return null;
    const [, first, last, stride] = match;
    if (first === '*' && last !== undefined) return null;
    const step = stride === undefined ? 1 : Number(stride);
    const start = first === '*' ? min : Number(first);
    const end = last !== undefined ? Number(last) : first === '*' || stride !== undefined ? max : start;
    if (step < 1 || start < min || end > max || start > end) return null;
    for (let n = start; n <= end; n += step) values.add(max === 7 && n === 7 ? 0 : n);
  }
  return values;
}

export function parseCron(expression) {
  if (typeof expression !== 'string' || expression.length > 128) return null;
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== limits.length) return null;
  const [minutes, hours, days, months, weekdays] = parts.map((part, i) => field(part, limits[i]));
  if (![minutes, hours, days, months, weekdays].every(Boolean)) return null;
  const descending = (a, b) => b - a;
  return { minutes: [...minutes].sort(descending), hours: [...hours].sort(descending), days, months, weekdays,
    eitherDay: !parts[2].startsWith('*') && !parts[4].startsWith('*') };
}

export function currentSlot(now, expression = defaultCron, since = -Infinity) {
  const cron = parseCron(expression);
  const localNow = now + beijingOffset;
  if (!cron || !Number.isFinite(localNow)) return null;
  const earliest = Math.max(since + beijingOffset, localNow - 8 * 366 * dayMs);
  for (let day = Math.floor(localNow / dayMs) * dayMs; day + dayMs > earliest; day -= dayMs) {
    const date = new Date(day);
    const monthDay = cron.days.has(date.getUTCDate());
    const weekDay = cron.weekdays.has(date.getUTCDay());
    const validDay = cron.eitherDay ? monthDay || weekDay : monthDay && weekDay;
    if (!validDay || !cron.months.has(date.getUTCMonth() + 1)) continue;
    for (const hour of cron.hours) {
      const hourStart = day + hour * hourMs;
      const minute = cron.minutes.find(value => hourStart + value * minuteMs <= localNow);
      if (minute === undefined) continue;
      const slot = hourStart + minute * minuteMs;
      return slot >= earliest ? `${new Date(slot).toISOString().slice(0, 16)}:00+08:00` : null;
    }
  }
  return null;
}
