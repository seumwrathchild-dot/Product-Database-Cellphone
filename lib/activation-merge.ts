import { env } from "cloudflare:workers";
import { fields } from "./fields";
import { addRepairFilters } from "./repair-filters";
import { emptyFilters, type MergeProgress, type RecordFilters } from "./record-filters";
import { loadWorkflow } from "./saved-workflow";

const activation = '"Activation Table"';
const repair = '"Repair Table"';
const settings = '"Workflow Settings"';
const batchSize = 20_000;
const repairColumns = fields.map(([key]) => key);

type MergeJob = {
  cursor: number;
  through: number;
  repairThrough: number;
  filters: RecordFilters;
  progress?: MergeProgress;
};

export async function saveActivationRepairBatch(owner: string, start: boolean) {
  const db = env.DB;
  if (!db) throw new Error("The database is unavailable.");
  if (start) {
    await db.prepare(
      `INSERT INTO ${settings} (owner_id, filters, created_dates_enabled, merge_enabled, merge_job)
       VALUES (?1, ?2, 0, 0, json_object(
         'cursor', 0,
         'through', coalesce((SELECT max(id) FROM ${activation} WHERE owner_id = ?1), 0),
         'repairThrough', coalesce((SELECT max(id) FROM ${repair} WHERE owner_id = ?1), 0),
         'filters', json(coalesce((SELECT filters FROM ${settings} WHERE owner_id = ?1), ?2))
       ))
       ON CONFLICT(owner_id) DO UPDATE SET merge_job = excluded.merge_job
       WHERE merge_job IS NULL AND slots_job IS NULL`,
    ).bind(owner, JSON.stringify(emptyFilters)).run();
  }

  const snapshot = await db.prepare(`SELECT merge_job FROM ${settings} WHERE owner_id = ?`)
    .bind(owner).first<string>("merge_job");
  if (!snapshot) {
    const workflow = await loadWorkflow(owner);
    return { workflow, blocked: start && workflow?.slotsInProgress };
  }
  const job = JSON.parse(snapshot) as MergeJob;

  const scope = ["source.owner_id = ?"];
  const bindings: (string | number)[] = [owner];
  if (job.filters.model) {
    scope.push("source.model = ? COLLATE NOCASE");
    bindings.push(job.filters.model);
  }
  if (job.filters.order) {
    scope.push("source.orders = ? COLLATE NOCASE");
    bindings.push(job.filters.order);
  }

  if (!job.progress) {
    // Jobs started before progress was added already have a committed cursor.
    const progress = await db.prepare(
      `SELECT count(*) AS total, count(CASE WHEN source.id <= ? THEN 1 END) AS checked
       FROM ${activation} source WHERE ${scope.join(" AND ")} AND source.id <= ?`,
    ).bind(job.cursor, ...bindings, job.through).first<MergeProgress>();
    if (!progress) throw new Error("Could not count the activation rows.");
    await db.prepare(`UPDATE ${settings} SET merge_job = ? WHERE owner_id = ? AND merge_job = ?`)
      .bind(JSON.stringify({ ...job, progress }), owner, snapshot).run();
    return { workflow: await loadWorkflow(owner) };
  }
  if (start) return { workflow: await loadWorkflow(owner) };

  const batchScope = [...scope, "source.id > ?", "source.id <= ?"].join(" AND ");
  const batch = await db.prepare(
    `SELECT max(id) AS last_id, count(*) AS checked FROM (
       SELECT source.id FROM ${activation} source
       WHERE ${batchScope} ORDER BY source.id LIMIT ${batchSize}
     )`,
  ).bind(...bindings, job.cursor, job.through).first<{ last_id: number | null; checked: number }>();
  if (!batch) throw new Error("Could not find the next activation batch.");
  const rangeEnd = batch.last_id ?? job.through;
  const progress = { ...job.progress, checked: job.progress.checked + batch.checked };
  const finished = progress.checked >= progress.total;
  const nextJob = finished ? null : JSON.stringify({ ...job, cursor: rangeEnd, progress });

  const repairConditions = [
    "repair.owner_id = source.owner_id",
    "trim(source.barcode_1) <> ''",
    "trim(repair.barcode) = trim(source.barcode_1) COLLATE NOCASE",
    "repair.id <= ?",
  ];
  const repairBindings: (string | number)[] = [job.repairThrough];
  if (job.filters.model) {
    repairConditions.push("repair.model = ? COLLATE NOCASE");
    repairBindings.push(job.filters.model);
  }
  addRepairFilters(job.filters, repairConditions, repairBindings, "repair");

  const assignments = [
    "matched_repair_id = repair.id",
    "repair_source_path = repair.source_path",
    "repair_source_row = repair.source_row",
    "repair_replacement_id = repair.replacement_id",
    ...repairColumns.map((key) => `repair_${key} = repair.${key}`),
  ];

  // Data and cursor commit together. Another tab can safely resume this run.
  const [, commit] = await db.batch([
    db.prepare(
      `WITH matches AS MATERIALIZED (
         SELECT source.id AS activation_id, (
           SELECT repair.id FROM ${repair} repair
           WHERE ${repairConditions.join(" AND ")} ORDER BY repair.id LIMIT 1
         ) AS repair_id
         FROM ${activation} source
         WHERE ${batchScope}
           AND EXISTS (SELECT 1 FROM ${settings} WHERE owner_id = ? AND merge_job = ?)
       )
       UPDATE ${activation} AS target SET ${assignments.join(", ")}
       FROM matches LEFT JOIN ${repair} repair ON repair.id = matches.repair_id
       WHERE target.id = matches.activation_id AND target.matched_repair_id IS NOT matches.repair_id`,
    ).bind(...repairBindings, ...bindings, job.cursor, rangeEnd, owner, snapshot),
    db.prepare(
      `UPDATE ${settings} SET merge_job = ?1,
         merge_saved_at = CASE WHEN ?1 IS NULL THEN ?2 ELSE merge_saved_at END,
         merge_enabled = CASE WHEN ?1 IS NULL THEN 1 ELSE merge_enabled END,
         created_dates_enabled = CASE WHEN ?1 IS NULL THEN 1 ELSE created_dates_enabled END,
         created_dates_updated_at = CASE WHEN ?1 IS NULL AND created_dates_enabled = 0 THEN ?2 ELSE created_dates_updated_at END
       WHERE owner_id = ?3 AND merge_job = ?4`,
    ).bind(nextJob, new Date().toISOString(), owner, snapshot),
  ]);

  return {
    workflow: await loadWorkflow(owner),
    completed: finished && commit.meta.changes === 1 ? progress : undefined,
  };
}
