const WEEKDAY_INDEX: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

function cronFieldValuesForDate(
  now: Date,
  timeZone = 'UTC',
): [minute: number, hour: number, day: number, month: number, weekday: number] {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    minute: 'numeric',
    hour: 'numeric',
    day: 'numeric',
    month: 'numeric',
    weekday: 'short',
    hourCycle: 'h23',
  }).formatToParts(now);

  const partMap = new Map(parts.map((part) => [part.type, part.value]));
  const weekdayText = partMap.get('weekday')?.toLowerCase();
  const weekday = weekdayText ? WEEKDAY_INDEX[weekdayText] : undefined;
  const minute = Number(partMap.get('minute'));
  const hour = Number(partMap.get('hour'));
  const day = Number(partMap.get('day'));
  const month = Number(partMap.get('month'));

  if (
    !Number.isFinite(minute) ||
    !Number.isFinite(hour) ||
    !Number.isFinite(day) ||
    !Number.isFinite(month) ||
    weekday === undefined
  ) {
    throw new Error(`Could not derive cron values for timezone "${timeZone}".`);
  }

  return [minute, hour, day, month, weekday];
}

/** Match legacy schedule and rollup expressions with their original step semantics. */
export function cronMatchesDate(
  cron: string,
  now: Date,
  timeZone = 'UTC',
): boolean {
  const parts = cron.trim().split(/\s+/);
  if (parts.length !== 5) return false;

  const values = cronFieldValuesForDate(now, timeZone);

  return parts.every((part, index) => {
    const currentValue = values[index];
    return currentValue !== undefined && matchCronField(part, currentValue);
  });
}

function matchCronField(field: string, value: number): boolean {
  if (field === '*') return true;
  if (field.includes(',')) {
    return field.split(',').some((segment) => matchCronField(segment, value));
  }
  if (field.includes('/')) {
    const [base, stepString] = field.split('/');
    const step = Number(stepString);
    if (!Number.isFinite(step) || step <= 0) return false;
    if (base === '*') return value % step === 0;
    if (!base) return false;
    return matchCronField(base, value) && value % step === 0;
  }
  if (field.includes('-')) {
    const parts = field.split('-').map(Number);
    const start = parts[0];
    const end = parts[1];
    if (start === undefined || end === undefined) return false;
    if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
    return value >= start && value <= end;
  }
  const parsed = Number(field);
  return Number.isFinite(parsed) && parsed === value;
}

const bounds = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 6],
] as const;

/** A legacy expression must still match at least one value in each field (001 §3.1). @internal */
export function isValidLegacyCron(cron: string): boolean {
  const fields = cron.trim().split(/\s+/);
  return (
    fields.length === bounds.length &&
    bounds.every(([min, max], index) => {
      const field = fields[index];
      if (field === undefined) return false;
      for (let value = min; value <= max; value++) {
        if (matchCronField(field, value)) return true;
      }
      return false;
    })
  );
}

const fields = bounds.map(([min, max]) => {
  const number = `0*(?:${Array.from({ length: max - min + 1 }, (_, i) => min + i).join('|')})`;
  const step = '(?:/0*[1-9][0-9]*)?';
  const segment = `(?:\\*${step}|${number}-${number}${step}|${number})`;
  return `${segment}(?:,${segment})*`;
});

/** Numeric field bounds and grammar shared with the editor schema (001 §3.1). */
export const monitorCronPattern = `^\\s*${fields.join('\\s+')}\\s*$`;

function cronSegments(field: string, min: number, max: number) {
  return field.split(',').map((segment) => {
    const [base = '', step = '1'] = segment.split('/');
    const [start = min, end = start] = base.split('-').map(Number);
    return base === '*'
      ? { start: min, end: max, step: Number(step) }
      : { start, end, step: Number(step) };
  });
}

const monitorCronRegex = new RegExp(monitorCronPattern);

export function isValidCron(cron: string): boolean {
  if (!monitorCronRegex.test(cron)) return false;
  const parts = cron.trim().split(/\s+/);
  return bounds.every(([min, max], index) =>
    cronSegments(parts[index] ?? '', min, max).every(
      ({ start, end, step }) => start <= end && Number.isSafeInteger(step),
    ),
  );
}

/** Match the validated monitor cadence grammar (001 §3.1). */
export function monitorCronMatchesDate(
  cron: string,
  now: Date,
  timeZone: string,
): boolean {
  const parts = cron.trim().split(/\s+/);
  const values = cronFieldValuesForDate(now, timeZone);
  return bounds.every(([min, max], index) => {
    const value = values[index];
    return (
      value !== undefined &&
      cronSegments(parts[index] ?? '', min, max).some(
        ({ start, end, step }) =>
          value >= start && value <= end && (value - start) % step === 0,
      )
    );
  });
}
