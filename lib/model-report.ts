import type { PhoneType } from "./release-dates";

export const defaultReleaseYears = ["2025", "2026"] as const;

export type ModelReportRow = {
  model: string;
  releaseDate: string;
  phoneType: PhoneType | null;
  activated: number;
  repairs: number;
  replacements: number;
  ageMonths: number | null;
};

export type ModelReport = { years: string[]; rows: ModelReportRow[] };

const dhakaDate = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Dhaka", year: "numeric", month: "2-digit", day: "2-digit",
});

export function reportDate() {
  const parts = Object.fromEntries(dhakaDate.formatToParts().map(({ type, value }) => [type, value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}

export function completedMonths(releaseDate: string, today: string): number | null {
  if (releaseDate > today) return null;
  const [releaseYear, releaseMonth, releaseDay] = releaseDate.split("-").map(Number);
  const [year, month, day] = today.split("-").map(Number);
  const months = (year - releaseYear) * 12 + month - releaseMonth;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return months - Number(day < Math.min(releaseDay, lastDay));
}
