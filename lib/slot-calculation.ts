import { importedCalendarDate } from "./repair-created-date";
import { isIsoCalendarDate } from "./release-dates";

type CalendarTime = { year: number; month: number; day: number; seconds: number };

const timeSuffix = /[ T]([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d(?:\.\d+)?))?(?:\s?(AM|PM|Z|[+-]\d{2}:?\d{2}))?$/i;
const pad = (part: string) => part.padStart(2, "0");
const monthNames = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];

function legacyCalendarDate(text: string) {
  const yearFirst = text.match(/^(\d{4})[/-](\d{1,2})[/-](\d{1,2})$/);
  if (yearFirst) return `${yearFirst[1]}-${pad(yearFirst[2])}-${pad(yearFirst[3])}`;

  // Ambiguous numeric dates use the application's existing day-first convention.
  const monthFirst = text.match(/^(\d{1,2})([/-])(\d{1,2})\2(\d{4})$/);
  if (monthFirst && Number(monthFirst[3]) > 12) {
    return `${monthFirst[4]}-${pad(monthFirst[1])}-${pad(monthFirst[3])}`;
  }
  const named = text.match(/^(\d{1,2})[- ]([a-z]{3,9})[- ](\d{4})$/i);
  const namedFirst = text.match(/^([a-z]{3,9})[- ](\d{1,2}),?[- ](\d{4})$/i);
  const name = named?.[2] ?? namedFirst?.[1];
  if (!name) return null;
  const index = monthNames.findIndex((month) => month === name.toLowerCase() || month.slice(0, 3) === name.toLowerCase());
  const day = named?.[1] ?? namedFirst![2];
  const year = named?.[3] ?? namedFirst![3];
  return index >= 0 ? `${year}-${pad(String(index + 1))}-${pad(day)}` : null;
}

function parseDate(value: string | null): CalendarTime | null {
  const text = value?.trim();
  if (!text) return null;
  const time = text.match(timeSuffix);
  const dateText = time ? text.slice(0, time.index).trim() : text;
  const standard = importedCalendarDate(dateText);
  const date = standard ?? legacyCalendarDate(dateText);
  if (!date || (!standard && !isIsoCalendarDate(date))) return null;
  const [year, month, day] = date.split("-").map(Number);
  if (!time) return { year, month, day, seconds: 0 };

  let hours = Number(time[1]);
  const period = time[4]?.toUpperCase();
  if (period === "AM" || period === "PM") {
    if (hours < 1 || hours > 12) return null;
    hours = hours % 12 + (period === "PM" ? 12 : 0);
  }
  // Excel stores wall-clock dates and times. Keep the calendar time as supplied.
  return { year, month, day, seconds: hours * 3600 + Number(time[2]) * 60 + Number(time[3] ?? 0) };
}

function compareDates(a: CalendarTime, b: CalendarTime) {
  return a.year - b.year || a.month - b.month || a.day - b.day || a.seconds - b.seconds;
}

function monthsCeil(start: CalendarTime, end: CalendarTime) {
  if (compareDates(end, start) < 0) return 1;
  const months = (end.year - start.year) * 12 + end.month - start.month;
  // VBA DateAdd clips the anniversary to the last valid day in the target month.
  const anniversary = Math.min(start.day, new Date(Date.UTC(end.year, end.month, 0)).getUTCDate());
  const pastAnniversary = end.day > anniversary || (end.day === anniversary && end.seconds > start.seconds);
  return Math.max(1, months + Number(pastAnniversary));
}

export function calculateSlots(releaseDate: string | null, registrationDate: string | null, createdDate: string | null) {
  const release = parseDate(releaseDate);
  const registration = parseDate(registrationDate);
  const created = parseDate(createdDate);
  return {
    activation_slot: release && registration ? `${monthsCeil(release, registration)}m` : null,
    repair_slot: release && created ? `${monthsCeil(release, created)}m Repair` : null,
    age_slot: registration && created && compareDates(created, registration) >= 0
      ? `${monthsCeil(registration, created)}m` : null,
  };
}
