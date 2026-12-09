import { createHash } from "node:crypto";

const DAY_MS = 86_400_000;
const WEEK_KEYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];
const parsedCalendars = new WeakSet();
const metadata = new WeakMap();

function invalid(message) {
  const error = new Error(message);
  error.code = "INVALID_ARGUMENT";
  return error;
}

function compareCodePoints(left, right) {
  const a = [...left];
  const b = [...right];
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const difference = a[index].codePointAt(0) - b[index].codePointAt(0);
    if (difference !== 0) return difference;
  }
  return a.length - b.length;
}

function plainObject(value, path) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw invalid(`${path} must be an object`);
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    throw invalid(`${path} must be an object`);
  }
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key !== "string" || !descriptor?.enumerable || !Object.hasOwn(descriptor, "value")) {
      throw invalid(`${path} has invalid keys`);
    }
  }
  return value;
}

function closedKeys(value, allowed, required, path) {
  plainObject(value, path);
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw invalid(`${path}.${key} is not allowed`);
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) throw invalid(`${path}.${key} is required`);
  }
}

function timeZone(value, path) {
  if (typeof value !== "string" || value.length === 0 || value.trim() !== value) {
    throw invalid(`${path} must be a valid IANA time zone name`);
  }
  try {
    const formatter = new Intl.DateTimeFormat("en-US", { timeZone: value });
    const resolved = formatter.resolvedOptions().timeZone;
    if (!resolved || /^[+-]/.test(resolved)) throw new Error();
  } catch {
    throw invalid(`${path} must be a valid IANA time zone name`);
  }
  return value;
}

function leapYear(year) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function dateParts(value, path, minimumYear = 1973) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) throw invalid(`${path} must be a valid date YYYY-MM-DD`);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const days = [31, leapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year < minimumYear || year > 9999 || month < 1 || month > 12 || day < 1 || day > days[month - 1]) {
    throw invalid(`${path} must be a valid date YYYY-MM-DD`);
  }
  return { year, month, day };
}

function minuteValue(value, allowEnd, path) {
  if (allowEnd && value === "24:00") return 1440;
  if (typeof value !== "string") throw invalid(`${path} must be HH:MM`);
  const match = /^(?:[01]\d|2[0-3]):[0-5]\d$/.exec(value);
  if (!match) throw invalid(`${path} must be HH:MM`);
  return Number(value.slice(0, 2)) * 60 + Number(value.slice(3));
}

function intervals(value, path) {
  if (!Array.isArray(value) || value.length > 24) {
    throw invalid(`${path} must be an array with at most 24 intervals`);
  }
  let previousEnd = -1;
  const result = [];
  for (let index = 0; index < value.length; index += 1) {
    const entry = value[index];
    const itemPath = `${path}[${index}]`;
    if (!Array.isArray(entry) || entry.length !== 2) {
      throw invalid(`${itemPath} must be [start, end]`);
    }
    const start = minuteValue(entry[0], false, `${itemPath}[0]`);
    const end = minuteValue(entry[1], true, `${itemPath}[1]`);
    if (start >= end) throw invalid(`${itemPath} start must be before end`);
    if (start < previousEnd) throw invalid(`${itemPath} overlaps or is not sorted`);
    previousEnd = end;
    result.push([entry[0], entry[1]]);
  }
  return result;
}

function week(value, path) {
  closedKeys(value, WEEK_KEYS, WEEK_KEYS, path);
  const result = {};
  for (const key of WEEK_KEYS) result[key] = intervals(value[key], `${path}.${key}`);
  return result;
}

function dates(value, path) {
  plainObject(value, path);
  const keys = Object.keys(value);
  if (keys.length > 5000) throw invalid(`${path} must have at most 5000 dates`);
  const result = {};
  for (const key of keys) {
    dateParts(key, `${path}.${key}`);
    result[key] = intervals(value[key], `${path}.${key}`);
  }
  return result;
}

function deepFreeze(value) {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const key of Object.keys(value)) deepFreeze(value[key]);
    Object.freeze(value);
  }
  return value;
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value).sort(compareCodePoints).map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function makeFormatter(zone) {
  return new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", {
    timeZone: zone,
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

function floorDiv(value, divisor) {
  return Math.floor(value / divisor);
}

function daysFromCivil(year, month, day) {
  const adjustedYear = year - (month <= 2 ? 1 : 0);
  const era = floorDiv(adjustedYear, 400);
  const yearOfEra = adjustedYear - era * 400;
  const shiftedMonth = month + (month > 2 ? -3 : 9);
  const dayOfYear = Math.floor((153 * shiftedMonth + 2) / 5) + day - 1;
  return era * 146097 + yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear - 719468;
}

function civilFromDays(dayNumber) {
  const shifted = dayNumber + 719468;
  const era = floorDiv(shifted, 146097);
  const dayOfEra = shifted - era * 146097;
  const yearOfEra = Math.floor((dayOfEra - Math.floor(dayOfEra / 1460) + Math.floor(dayOfEra / 36524) - Math.floor(dayOfEra / 146096)) / 365);
  let year = yearOfEra + era * 400;
  const dayOfYear = dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const monthPrime = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * monthPrime + 2) / 5) + 1;
  const month = monthPrime + (monthPrime < 10 ? 3 : -9);
  year += month <= 2 ? 1 : 0;
  return { year, month, day };
}

function partNumber(parts, type) {
  const value = parts.find((part) => part.type === type)?.value;
  if (!/^\d+$/.test(value ?? "")) throw invalid("time zone produced an unsupported local time");
  return Number(value);
}

function localParts(formatter, milliseconds) {
  const parts = formatter.formatToParts(new Date(milliseconds));
  let year = partNumber(parts, "year");
  const era = parts.find((part) => part.type === "era")?.value;
  if (era === "BC") year = 1 - year;
  const month = partNumber(parts, "month");
  const day = partNumber(parts, "day");
  const hour = partNumber(parts, "hour");
  const minute = partNumber(parts, "minute");
  const second = partNumber(parts, "second");
  const millisecond = partNumber(parts, "fractionalSecond");
  const dayNumber = daysFromCivil(year, month, day);
  const wallMilliseconds = ((hour * 60 + minute) * 60 + second) * 1000 + millisecond;
  return { year, month, day, hour, minute, second, millisecond, dayNumber, wallMilliseconds, nominal: dayNumber * DAY_MS + wallMilliseconds };
}

function offsetAt(formatter, milliseconds) {
  return localParts(formatter, milliseconds).nominal - milliseconds;
}

function resolveExact(formatter, dayNumber, wallMilliseconds, label) {
  const nominal = dayNumber * DAY_MS + wallMilliseconds;
  const offsets = new Set();
  for (const delta of [-2, -1, 0, 1, 2]) offsets.add(offsetAt(formatter, nominal + delta * DAY_MS));
  const exact = [];
  for (const offset of offsets) {
    const candidate = nominal - offset;
    const local = localParts(formatter, candidate);
    if (local.dayNumber === dayNumber && local.wallMilliseconds === wallMilliseconds) exact.push(candidate);
  }
  if (exact.length !== 1) throw invalid(`${label} does not identify exactly one UTC instant`);
  return exact[0];
}

function pad(value, width = 2) {
  return String(value).padStart(width, "0");
}

function dateText(civil) {
  return `${pad(civil.year, 4)}-${pad(civil.month)}-${pad(civil.day)}`;
}

function parsed(value) {
  return parsedCalendars.has(value) ? value : parseWorkCalendar(value);
}

function ownerSettings(calendar, owner) {
  return owner !== null && Object.hasOwn(calendar.owners, owner) ? calendar.owners[owner] : null;
}

function intervalsFor(calendar, owner, date) {
  const settings = ownerSettings(calendar, owner);
  if (settings?.dates && Object.hasOwn(settings.dates, date)) return settings.dates[date];
  if (Object.hasOwn(calendar.dates, date)) return calendar.dates[date];
  const { year, month, day } = dateParts(date, "date", 0);
  const weekday = (daysFromCivil(year, month, day) + 3) % 7;
  return (settings?.week ?? calendar.week)[WEEK_KEYS[(weekday + 7) % 7]];
}

export function parseWorkCalendar(value) {
  if (parsedCalendars.has(value)) return value;
  closedKeys(value, ["contract", "version", "timeZone", "week", "dates", "owners"], ["contract", "version", "timeZone", "week"], "calendar");
  if (value.contract !== "pm.work-calendar") throw invalid('calendar.contract must be "pm.work-calendar"');
  if (value.version !== 1) throw invalid("calendar.version must be 1");
  const result = {
    contract: value.contract,
    version: value.version,
    timeZone: timeZone(value.timeZone, "calendar.timeZone"),
    week: week(value.week, "calendar.week"),
    dates: Object.hasOwn(value, "dates") ? dates(value.dates, "calendar.dates") : {},
    owners: {},
  };
  const owners = Object.hasOwn(value, "owners") ? plainObject(value.owners, "calendar.owners") : {};
  const ownerKeys = Object.keys(owners);
  if (ownerKeys.length > 1000) throw invalid("calendar.owners must have at most 1000 owners");
  for (const owner of ownerKeys) {
    if ([...owner].length < 1 || [...owner].length > 200) throw invalid(`calendar.owners.${owner} label must be 1 to 200 characters`);
    const path = `calendar.owners.${owner}`;
    const settings = owners[owner];
    closedKeys(settings, ["timeZone", "week", "dates"], [], path);
    const normalizedSettings = {};
    if (Object.hasOwn(settings, "timeZone")) normalizedSettings.timeZone = timeZone(settings.timeZone, `${path}.timeZone`);
    if (Object.hasOwn(settings, "week")) normalizedSettings.week = week(settings.week, `${path}.week`);
    if (Object.hasOwn(settings, "dates")) normalizedSettings.dates = dates(settings.dates, `${path}.dates`);
    Object.defineProperty(result.owners, owner, {
      value: normalizedSettings,
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  deepFreeze(result);
  parsedCalendars.add(result);
  metadata.set(result, {
    digest: createHash("sha256").update(canonical(result)).digest("hex"),
    formatters: new Map(),
  });
  return result;
}

export function calendarDigest(value) {
  const calendar = parsed(value);
  return metadata.get(calendar).digest;
}

export function calendarTimeZone(value, owner = null) {
  const calendar = parsed(value);
  return ownerSettings(calendar, owner)?.timeZone ?? calendar.timeZone;
}

function formatterFor(calendar, owner) {
  const zone = calendarTimeZone(calendar, owner);
  const meta = metadata.get(calendar);
  if (!meta.formatters.has(zone)) meta.formatters.set(zone, makeFormatter(zone));
  return meta.formatters.get(zone);
}

export function getUtcIntervals(value, owner, localDate) {
  const calendar = parsed(value);
  const { year, month, day } = dateParts(localDate, "date", 0);
  const dayNumber = daysFromCivil(year, month, day);
  const formatter = formatterFor(calendar, owner);
  const who = owner === null ? "project" : owner;
  return intervalsFor(calendar, owner, localDate).map(([startText, endText]) => {
    const startMinutes = minuteValue(startText, false, "start");
    const endMinutes = minuteValue(endText, true, "end");
    const start = resolveExact(formatter, dayNumber, startMinutes * 60_000, `${who} ${localDate} ${startText}`);
    const endDay = endMinutes === 1440 ? dayNumber + 1 : dayNumber;
    const endWall = endMinutes === 1440 ? 0 : endMinutes * 60_000;
    const end = resolveExact(formatter, endDay, endWall, `${who} ${localDate} ${endText}`);
    return [start, end];
  });
}

export function localDateAt(value, owner, milliseconds) {
  const calendar = parsed(value);
  const local = localParts(formatterFor(calendar, owner), milliseconds);
  if (local.year < 0 || local.year > 9999) throw invalid("estimated schedule exceeds the supported year range");
  return dateText(local);
}

export function formatCalendarInstant(value, owner, milliseconds) {
  const calendar = parsed(value);
  const formatter = formatterFor(calendar, owner);
  const local = localParts(formatter, milliseconds);
  if (local.year < 0 || local.year > 9999) throw invalid("estimated schedule exceeds the supported year range");
  const offset = local.nominal - milliseconds;
  const sign = offset < 0 ? "-" : "+";
  const totalMinutes = Math.floor(Math.abs(offset) / 60_000);
  return `${pad(local.year, 4)}-${pad(local.month)}-${pad(local.day)}T${pad(local.hour)}:${pad(local.minute)}:${pad(local.second)}.${pad(local.millisecond, 3)}${sign}${pad(Math.floor(totalMinutes / 60))}:${pad(totalMinutes % 60)}`;
}

export function findUtcInterval(value, owner, milliseconds) {
  const calendar = parsed(value);
  const firstDate = localDateAt(calendar, owner, milliseconds);
  const first = dateParts(firstDate, "date", 0);
  const firstDay = daysFromCivil(first.year, first.month, first.day);
  for (let offset = 0; offset < 400; offset += 1) {
    const civil = civilFromDays(firstDay + offset);
    if (civil.year > 9999) throw invalid("estimated schedule exceeds the supported year range");
    const date = dateText(civil);
    for (const [start, end] of getUtcIntervals(calendar, owner, date)) {
      if (end <= milliseconds) continue;
      return { start: Math.max(start, milliseconds), intervalStart: start, end };
    }
  }
  return null;
}
