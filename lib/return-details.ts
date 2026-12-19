import { fields, replacementFields, type ReplacementField } from "./fields";

const leadingColumns = [
  ["sr_no", "SR"],
  ["customer_comments", "Customer Comments"],
  ["service_center", "Service Center"],
  ["problems", "Problems"],
  ["expert_found_problems", "Ex Found Problems"],
  ["used_spare_parts", "Used Spare Parts"],
] as const satisfies ReadonlyArray<readonly [ReplacementField, string]>;
const leadingKeys = new Set<ReplacementField>(leadingColumns.map(([key]) => key));

export const returnDetailColumns = [
  ...leadingColumns,
  ["record_type", "Record Type"],
  ...replacementFields.filter(([key]) => !leadingKeys.has(key)),
  ["source_path", "Source File"],
  ["source_sheet", "Source Sheet"],
  ["source_row", "Source Row"],
  ["imported_at", "Imported At"],
] as const;

export const returnDetailPageSize = 50;

export type ReturnDetailRow = Record<ReplacementField, string | null> & {
  id: number;
  record_type: "Repair" | "Replacement";
  source_path: string;
  source_sheet: string | null;
  source_row: number;
  imported_at: string;
};

export type ReturnDetailsPage = { rows: ReturnDetailRow[]; next: string | null };

const repairKeys = new Set<ReplacementField>(fields.map(([key]) => key));
export const returnDetailProjection = replacementFields.map(([key]) =>
  repairKeys.has(key) ? `coalesce(repair.${key}, replacement.${key}) AS ${key}` : `replacement.${key}`,
).join(", ");
