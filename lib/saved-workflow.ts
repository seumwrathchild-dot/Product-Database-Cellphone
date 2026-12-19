import { env } from "cloudflare:workers";
import type { MergeProgress, RecordFilters, SavedWorkflow, WorkflowSettings } from "./record-filters";

type StoredWorkflow = {
  filters: string;
  created_dates_enabled: number;
  merge_enabled: number;
  filters_updated_at: string | null;
  created_dates_updated_at: string | null;
  merge_saved_at: string | null;
  merge_job: string | null;
  slots_saved_at: string | null;
  slots_job: string | null;
};

const columns = "filters, created_dates_enabled, merge_enabled, filters_updated_at, created_dates_updated_at, merge_saved_at, merge_job, slots_saved_at, slots_job";

function decode(row: StoredWorkflow): SavedWorkflow {
  const job = row.merge_job ? JSON.parse(row.merge_job) as { progress?: MergeProgress } : null;
  const slots = row.slots_job ? JSON.parse(row.slots_job) as { progress: MergeProgress } : null;
  return {
    filters: JSON.parse(row.filters) as RecordFilters,
    createdDatesEnabled: row.created_dates_enabled === 1,
    mergeEnabled: row.merge_enabled === 1,
    mergeInProgress: row.merge_job !== null,
    mergeProgress: job?.progress ?? null,
    slotsProgress: slots && slots.progress.total >= 0 ? slots.progress : null,
    slotsInProgress: slots !== null,
    updates: {
      filters: row.filters_updated_at,
      createdDates: row.created_dates_updated_at,
      merge: row.merge_saved_at,
      slots: row.slots_saved_at,
    },
  };
}

export async function loadWorkflow(owner: string): Promise<SavedWorkflow | null> {
  try {
    const row = await env.DB?.prepare(
      `SELECT ${columns} FROM "Workflow Settings" WHERE owner_id = ?`,
    ).bind(owner).first<StoredWorkflow>();
    return row ? decode(row) : null;
  } catch {
    return null;
  }
}

export async function saveWorkflow(owner: string, workflow: WorkflowSettings, applyFilters: boolean): Promise<SavedWorkflow> {
  const row = await env.DB?.prepare(
    `INSERT INTO "Workflow Settings" (owner_id, ${columns})
     VALUES (?1, ?2, ?3, ?4, ?5, CASE WHEN ?3 = 1 THEN ?5 END, NULL, NULL, NULL, NULL)
     ON CONFLICT(owner_id) DO UPDATE SET
       filters = excluded.filters,
       created_dates_enabled = max(created_dates_enabled, excluded.created_dates_enabled),
       merge_enabled = max(merge_enabled, excluded.merge_enabled),
       filters_updated_at = CASE
         WHEN ?6 = 1 OR filters IS NOT excluded.filters THEN excluded.filters_updated_at
         ELSE filters_updated_at
       END,
       created_dates_updated_at = CASE
         WHEN created_dates_enabled = 0 THEN excluded.created_dates_updated_at
         ELSE created_dates_updated_at
       END
     RETURNING ${columns}`,
  ).bind(
    owner,
    JSON.stringify(workflow.filters),
    workflow.createdDatesEnabled || workflow.mergeEnabled ? 1 : 0,
    workflow.mergeEnabled ? 1 : 0,
    new Date().toISOString(),
    applyFilters ? 1 : 0,
  ).first<StoredWorkflow>();
  if (!row) throw new Error("The database is unavailable.");
  return decode(row);
}
