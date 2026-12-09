const UTC_DAY_MS = 24 * 60 * 60 * 1000;
const WORKDAY_MS = 8 * 60 * 60 * 1000;
const WORK_START_MS = 9 * 60 * 60 * 1000;
const WORK_END_MS = 17 * 60 * 60 * 1000;
const MONDAY_DAY = 4; // 1970-01-05, with 1970-01-01 represented as day zero.

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

function floorDiv(value, divisor) {
  return Math.floor(value / divisor);
}

function modulo(value, divisor) {
  return value - floorDiv(value, divisor) * divisor;
}

// Proleptic Gregorian conversions adapted from the civil calendar algorithms by
// Howard Hinnant. The returned day number uses 1970-01-01 as zero.
function daysFromCivil(year, month, day) {
  const adjustedYear = year - (month <= 2 ? 1 : 0);
  const era = floorDiv(adjustedYear, 400);
  const yearOfEra = adjustedYear - era * 400;
  const shiftedMonth = month + (month > 2 ? -3 : 9);
  const dayOfYear = Math.floor((153 * shiftedMonth + 2) / 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 +
    Math.floor(yearOfEra / 4) -
    Math.floor(yearOfEra / 100) +
    dayOfYear;
  return era * 146097 + dayOfEra - 719468;
}

function civilFromDays(dayNumber) {
  const shifted = dayNumber + 719468;
  const era = floorDiv(shifted, 146097);
  const dayOfEra = shifted - era * 146097;
  const yearOfEra = Math.floor(
    (dayOfEra -
      Math.floor(dayOfEra / 1460) +
      Math.floor(dayOfEra / 36524) -
      Math.floor(dayOfEra / 146096)) /
      365,
  );
  let year = yearOfEra + era * 400;
  const dayOfYear =
    dayOfEra -
    (365 * yearOfEra +
      Math.floor(yearOfEra / 4) -
      Math.floor(yearOfEra / 100));
  const monthPrime = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * monthPrime + 2) / 5) + 1;
  const month = monthPrime + (monthPrime < 10 ? 3 : -9);
  year += month <= 2 ? 1 : 0;
  return { year, month, day };
}

function weekday(dayNumber) {
  return modulo(dayNumber + 4, 7); // Sunday=0, Monday=1, ..., Saturday=6.
}

function workdaysBefore(dayNumber) {
  const relative = dayNumber - MONDAY_DAY;
  const weeks = floorDiv(relative, 7);
  return weeks * 5 + Math.min(modulo(relative, 7), 5);
}

function dayForWorkday(workday) {
  const weeks = floorDiv(workday, 5);
  return MONDAY_DAY + weeks * 7 + modulo(workday, 5);
}

function assertSupportedYear(year) {
  if (!Number.isSafeInteger(year) || year < 0 || year > 9999) {
    throw invalid("estimated schedule exceeds the supported year range");
  }
}

function parsePartNumber(parts, type) {
  const value = parts.find((part) => part.type === type)?.value;
  if (typeof value !== "string" || !/^\d+$/.test(value)) {
    throw invalid("time zone produced an unsupported local time");
  }
  return Number(value);
}

function localFormatter(timeZone) {
  return new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", {
    timeZone,
    calendar: "gregory",
    numberingSystem: "latn",
    era: "short",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    fractionalSecondDigits: 3,
    hourCycle: "h23",
  });
}

function localParts(formatter, milliseconds) {
  const date = new Date(milliseconds);
  if (!Number.isFinite(date.getTime())) {
    throw invalid("estimated schedule exceeds the supported date range");
  }
  const parts = formatter.formatToParts(date);
  let year = parsePartNumber(parts, "year");
  const era = parts.find((part) => part.type === "era")?.value;
  if (era === "BC") year = 1 - year;
  else if (era !== undefined && era !== "AD") {
    throw invalid("time zone produced an unsupported local time");
  }
  const month = parsePartNumber(parts, "month");
  const day = parsePartNumber(parts, "day");
  const hour = parsePartNumber(parts, "hour");
  const minute = parsePartNumber(parts, "minute");
  const second = parsePartNumber(parts, "second");
  const millisecond = parsePartNumber(parts, "fractionalSecond");
  const dayNumber = daysFromCivil(year, month, day);
  const wallMilliseconds =
    ((hour * 60 + minute) * 60 + second) * 1000 + millisecond;
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    millisecond,
    dayNumber,
    wallMilliseconds,
    nominalMilliseconds: dayNumber * UTC_DAY_MS + wallMilliseconds,
  };
}

function offsetAt(formatter, milliseconds) {
  return localParts(formatter, milliseconds).nominalMilliseconds - milliseconds;
}

function sameLocalTime(parts, dayNumber, wallMilliseconds) {
  return (
    parts.dayNumber === dayNumber &&
    parts.wallMilliseconds === wallMilliseconds
  );
}

function transitionInstant(formatter, left, right, leftOffset) {
  let low = left;
  let high = right;
  while (low + 1 < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (offsetAt(formatter, middle) === leftOffset) low = middle;
    else high = middle;
  }
  return high;
}

function resolveLocalTime(formatter, dayNumber, wallMilliseconds) {
  const nominal = dayNumber * UTC_DAY_MS + wallMilliseconds;
  const offsets = new Set();
  for (const days of [-2, -1, 0, 1, 2]) {
    offsets.add(offsetAt(formatter, nominal + days * UTC_DAY_MS));
  }

  const exact = [];
  for (const offset of offsets) {
    const candidate = nominal - offset;
    const parts = localParts(formatter, candidate);
    if (sameLocalTime(parts, dayNumber, wallMilliseconds)) exact.push(candidate);
  }
  if (exact.length > 0) return Math.min(...exact);

  const windowStart = nominal - 2 * UTC_DAY_MS;
  const windowEnd = nominal + 2 * UTC_DAY_MS;
  const step = 6 * 60 * 60 * 1000;
  let left = windowStart;
  let leftOffset = offsetAt(formatter, left);
  while (left < windowEnd) {
    const right = Math.min(windowEnd, left + step);
    const rightOffset = offsetAt(formatter, right);
    if (rightOffset !== leftOffset) {
      const transition = transitionInstant(formatter, left, right, leftOffset);
      const beforeOffset = offsetAt(formatter, transition - 1);
      const afterOffset = offsetAt(formatter, transition);
      const lastBefore = transition - 1 + beforeOffset;
      const firstAfter = transition + afterOffset;
      if (firstAfter > lastBefore && nominal > lastBefore && nominal < firstAfter) {
        return transition;
      }
    }
    left = right;
    leftOffset = rightOffset;
  }
  throw invalid("time zone produced an unsupported local time");
}

function pad(value, width) {
  return String(value).padStart(width, "0");
}

function offsetText(offsetMilliseconds) {
  const sign = offsetMilliseconds < 0 ? "-" : "+";
  const totalMinutes = Math.floor(Math.abs(offsetMilliseconds) / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${sign}${pad(hours, 2)}:${pad(minutes, 2)}`;
}

function formatLocal(formatter, milliseconds) {
  const local = localParts(formatter, milliseconds);
  assertSupportedYear(local.year);
  const offset = local.nominalMilliseconds - milliseconds;
  return (
    `${pad(local.year, 4)}-${pad(local.month, 2)}-${pad(local.day, 2)}` +
    `T${pad(local.hour, 2)}:${pad(local.minute, 2)}:` +
    `${pad(local.second, 2)}.${pad(local.millisecond, 3)}` +
    offsetText(offset)
  );
}

export function systemTimeZone() {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (typeof timeZone !== "string" || timeZone.length === 0) {
    throw invalid("the local time zone is unavailable");
  }
  return timeZone;
}

export function createWorkCalendar(requestedTimeZone) {
  if (
    typeof requestedTimeZone !== "string" ||
    requestedTimeZone.length === 0 ||
    requestedTimeZone.trim() !== requestedTimeZone ||
    !/^[A-Za-z0-9._+-]+(?:\/[A-Za-z0-9._+-]+)*$/.test(requestedTimeZone) ||
    /^[+-]\d/.test(requestedTimeZone)
  ) {
    throw invalid("timeZone must be a valid IANA time zone name");
  }

  let formatter;
  let timeZone;
  try {
    formatter = localFormatter(requestedTimeZone);
    timeZone = formatter.resolvedOptions().timeZone;
  } catch {
    throw invalid("timeZone must be a valid IANA time zone name");
  }
  if (typeof timeZone !== "string" || timeZone.length === 0) {
    throw invalid("timeZone must be a valid IANA time zone name");
  }

  return {
    timeZone,
    dayMilliseconds: WORKDAY_MS,
    toWorkMilliseconds(milliseconds) {
      const parts = localParts(formatter, milliseconds);
      assertSupportedYear(parts.year);
      const dayKind = weekday(parts.dayNumber);
      if (dayKind >= 1 && dayKind <= 5) {
        const workday = workdaysBefore(parts.dayNumber);
        if (parts.wallMilliseconds < WORK_START_MS) {
          return workday * WORKDAY_MS;
        }
        if (parts.wallMilliseconds < WORK_END_MS) {
          return (
            workday * WORKDAY_MS +
            parts.wallMilliseconds -
            WORK_START_MS
          );
        }
        return (workday + 1) * WORKDAY_MS;
      }
      return workdaysBefore(parts.dayNumber) * WORKDAY_MS;
    },
    formatWorkMilliseconds(workMilliseconds, boundary) {
      if (!Number.isSafeInteger(workMilliseconds)) {
        throw invalid("estimated schedule exceeds the supported date range");
      }
      let workday = floorDiv(workMilliseconds, WORKDAY_MS);
      const remainder = modulo(workMilliseconds, WORKDAY_MS);
      let wallMilliseconds;
      if (remainder === 0 && boundary === "end") {
        workday -= 1;
        wallMilliseconds = WORK_END_MS;
      } else {
        wallMilliseconds = WORK_START_MS + remainder;
      }
      const dayNumber = dayForWorkday(workday);
      const civil = civilFromDays(dayNumber);
      assertSupportedYear(civil.year);
      const milliseconds = resolveLocalTime(
        formatter,
        dayNumber,
        wallMilliseconds,
      );
      return formatLocal(formatter, milliseconds);
    },
    toEpochMilliseconds(workMilliseconds, boundary) {
      if (!Number.isSafeInteger(workMilliseconds)) {
        throw invalid("estimated schedule exceeds the supported date range");
      }
      let workday = floorDiv(workMilliseconds, WORKDAY_MS);
      const remainder = modulo(workMilliseconds, WORKDAY_MS);
      let wallMilliseconds;
      if (remainder === 0 && boundary === "end") {
        workday -= 1;
        wallMilliseconds = WORK_END_MS;
      } else {
        wallMilliseconds = WORK_START_MS + remainder;
      }
      const dayNumber = dayForWorkday(workday);
      const civil = civilFromDays(dayNumber);
      assertSupportedYear(civil.year);
      return resolveLocalTime(formatter, dayNumber, wallMilliseconds);
    },
    formatMilliseconds(milliseconds) {
      return formatLocal(formatter, milliseconds);
    },
    localDateParts(milliseconds) {
      const parts = localParts(formatter, milliseconds);
      assertSupportedYear(parts.year);
      return {
        year: parts.year,
        month: parts.month,
        day: parts.day,
        hour: parts.hour,
        minute: parts.minute,
        second: parts.second,
        millisecond: parts.millisecond,
        dayNumber: parts.dayNumber,
        weekday: weekday(parts.dayNumber),
      };
    },
    localDayMilliseconds(dayNumber) {
      if (!Number.isSafeInteger(dayNumber)) {
        throw invalid("estimated schedule exceeds the supported date range");
      }
      const civil = civilFromDays(dayNumber);
      assertSupportedYear(civil.year);
      return resolveLocalTime(formatter, dayNumber, 0);
    },
    localDateMilliseconds(year, month, day) {
      if (
        !Number.isSafeInteger(year) ||
        !Number.isSafeInteger(month) ||
        !Number.isSafeInteger(day) ||
        month < 1 ||
        month > 12 ||
        day < 1 ||
        day > 31
      ) {
        throw invalid("local date is invalid");
      }
      assertSupportedYear(year);
      const dayNumber = daysFromCivil(year, month, day);
      const civil = civilFromDays(dayNumber);
      if (civil.year !== year || civil.month !== month || civil.day !== day) {
        throw invalid("local date is invalid");
      }
      return resolveLocalTime(formatter, dayNumber, 0);
    },
  };
}
