export type PhoneType = "Feature Phone" | "Smart Phone";
export type ReleaseDateRow = { model: string; releaseDate: string | null; phoneType: PhoneType | null };
export type ReleaseDateImportRow = Omit<ReleaseDateRow, "phoneType"> & { phoneType?: string };

export const releaseDateImportLimit = 2000;
export const releaseDateModelLimit = 300;

export function releaseDateModelKey(model: string) {
  // SQLite lower() converts ASCII letters only.
  return model.trim().replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

export function normalizePhoneType(value: unknown): PhoneType | null {
  const type = typeof value === "string" ? value.trim().toLowerCase().replace(/\s+/g, "") : "";
  switch (type) {
    case "yes":
    case "true":
    case "smartphone":
      return "Smart Phone";
    case "no":
    case "false":
    case "featurephone":
      return "Feature Phone";
    default:
      return null;
  }
}

export function isIsoCalendarDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value < "1900-01-01") return false;
  const date = new Date(value + "T00:00:00Z");
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}
