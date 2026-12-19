import { isIsoCalendarDate } from "./release-dates";

export type RepairCreatedDate = {
  value: string | null;
  srDate: string | null;
  source: "imported" | "sr" | "missing";
  mismatch: boolean;
  invalidImported: boolean;
  srIssue: "missing" | "length" | "calendar" | null;
};

const pad = (part: string) => part.padStart(2, "0");
const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const timestamp = "(?:[ T](?:[01]?\\d|2[0-3]):[0-5]\\d(?::[0-5]\\d(?:\\.\\d+)?)?(?:\\s?(?:AM|PM|Z|[+-]\\d{2}:?\\d{2}))?)?";
const iso = new RegExp(`^(\\d{4}-\\d{2}-\\d{2})${timestamp}$`, "i");
const dayFirst = new RegExp(`^(\\d{1,2})([/-])(\\d{1,2})\\2(\\d{4})${timestamp}$`, "i");
const namedMonth = new RegExp(`^(\\d{1,2})[- ]([a-z]{3})[- ](\\d{4}|\\d{2})${timestamp}$`, "i");

export function importedCalendarDate(value: string) {
  const standard = value.match(iso);
  if (standard) return isIsoCalendarDate(standard[1]) ? standard[1] : null;

  // Older repair workbooks use day/month/year dates stored as text.
  const slash = value.match(dayFirst);
  if (slash) {
    const date = `${slash[4]}-${pad(slash[3])}-${pad(slash[1])}`;
    return isIsoCalendarDate(date) ? date : null;
  }

  const named = value.match(namedMonth);
  if (!named) return null;
  const month = months.indexOf(named[2].toLowerCase()) + 1;
  const year = named[3].length === 2 ? "20" + named[3] : named[3];
  const date = `${year}-${pad(String(month))}-${pad(named[1])}`;
  return isIsoCalendarDate(date) ? date : null;
}

function dateFromSr(value: string | null) {
  const raw = (value ?? "").trim();
  const digits = raw.replace(/[^0-9]/g, "");
  if (!raw) return { date: null, issue: "missing" as const };
  if (digits.length !== 10 && digits.length !== 11) return { date: null, issue: "length" as const };

  const dayDigits = digits.length === 10 ? 1 : 2;
  const day = pad(digits.slice(0, dayDigits));
  const month = digits.slice(dayDigits, dayDigits + 2);
  const year = "20" + digits.slice(dayDigits + 2, dayDigits + 4);
  const date = `${year}-${month}-${day}`;
  if (!isIsoCalendarDate(date)) return { date: null, issue: "calendar" as const };
  return { date, issue: null };
}

export function resolveRepairCreatedDate(imported: string | null, srNo: string | null): RepairCreatedDate {
  const original = (imported ?? "").trim();
  const calendar = importedCalendarDate(original);
  const sr = dateFromSr(srNo);

  return {
    value: calendar ? original : sr.date,
    srDate: sr.date,
    source: calendar ? "imported" : sr.date ? "sr" : "missing",
    mismatch: !!calendar && !!sr.date && calendar !== sr.date,
    invalidImported: !!original && !calendar,
    srIssue: sr.issue,
  };
}
