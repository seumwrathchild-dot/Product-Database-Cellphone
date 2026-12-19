export type RecordFilters = {
  model: string;
  order: string;
  problem: string;
  part: string;
};

export type WorkflowSettings = {
  filters: RecordFilters;
  createdDatesEnabled: boolean;
  mergeEnabled: boolean;
};

export type MergeProgress = { checked: number; total: number };

export type SavedWorkflow = WorkflowSettings & {
  mergeInProgress: boolean;
  mergeProgress: MergeProgress | null;
  slotsProgress: MergeProgress | null;
  slotsInProgress: boolean;
  updates: {
    filters: string | null;
    createdDates: string | null;
    merge: string | null;
    slots: string | null;
  };
};

export const emptyFilters: RecordFilters = { model: "", order: "", problem: "", part: "" };
export const filterInputLimit = 300;

export function normalizeFilter(value: string | null) {
  const trimmed = (value ?? "").trim().slice(0, filterInputLimit);
  return trimmed.toLowerCase() === "all" ? "" : trimmed;
}
