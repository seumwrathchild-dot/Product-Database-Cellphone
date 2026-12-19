import { env } from "cloudflare:workers";
import { emptyFilters, type MergeProgress, type RecordFilters } from "./record-filters";
import { resolveRepairCreatedDate } from "./repair-created-date";
import { loadWorkflow } from "./saved-workflow";
import { calculateSlots } from "./slot-calculation";

const activation = '"Activation Table"';
const settings = '"Workflow Settings"';
const batchSize = 20_000;

type SlotsJob = {
  cursor: number;
  through: number;
  filters: RecordFilters;
  releaseDates: Record<string, string | null>;
  progress: MergeProgress;
};

type ActivationSlotInput = {
  id: number;
  model_key: string | null;
  registration_date: string | null;
  matched_repair_id: number | null;
  repair_created_date: string | null;
  repair_sr_no: string | null;
  activation_slot: string | null;
  repair_slot: string | null;
  age_slot: string | null;
};

export async function saveActivationSlotsBatch(owner: string, start: boolean) {
  const db = env.DB;
  if (!db) throw new Error("The database is unavailable.");
  if (start) {
    await db.prepare(
      `INSERT INTO ${settings} (owner_id, filters, created_dates_enabled, merge_enabled, slots_job)
       VALUES (?1, ?2, 0, 0, json_object(
         'run', ?3,
         'cursor', 0,
         'through', coalesce((SELECT max(id) FROM ${activation} WHERE owner_id = ?1), 0),
         'filters', json(coalesce((SELECT filters FROM ${settings} WHERE owner_id = ?1), ?2)),
         'releaseDates', json((SELECT json_group_object(model_key, release_date) FROM "Model Release Dates" WHERE owner_id = ?1)),
         'progress', json_object('checked', 0, 'total', -1)
       ))
       ON CONFLICT(owner_id) DO UPDATE SET slots_job = excluded.slots_job
       WHERE slots_job IS NULL AND merge_job IS NULL`,
    ).bind(owner, JSON.stringify(emptyFilters), crypto.randomUUID()).run();
  }

  const snapshot = await db.prepare(`SELECT slots_job FROM ${settings} WHERE owner_id = ?`)
    .bind(owner).first<string>("slots_job");
  if (!snapshot) {
    const workflow = await loadWorkflow(owner);
    return { workflow, blocked: start && workflow?.mergeInProgress };
  }
  const job = JSON.parse(snapshot) as SlotsJob;
  const scope = ["owner_id = ?", "id > ?", "id <= ?"];
  const bindings: (string | number)[] = [owner, job.cursor, job.through];
  if (job.filters.model) {
    scope.push("model = ? COLLATE NOCASE");
    bindings.push(job.filters.model);
  }
  if (job.filters.order) {
    scope.push("orders = ? COLLATE NOCASE");
    bindings.push(job.filters.order);
  }
  const where = scope.join(" AND ");
  if (job.progress.total === -1) {
    const total = await db.prepare(`SELECT count(*) AS total FROM ${activation} WHERE ${where}`)
      .bind(...bindings).first<number>("total");
    if (total === null) throw new Error("Could not count the activation rows.");
    await db.prepare(`UPDATE ${settings} SET slots_job = ? WHERE owner_id = ? AND slots_job = ?`)
      .bind(JSON.stringify({ ...job, progress: { checked: 0, total } }), owner, snapshot).run();
    return { workflow: await loadWorkflow(owner) };
  }
  if (start) return { workflow: await loadWorkflow(owner) };

  const batch = await db.prepare(
    `SELECT id, lower(trim(CASE WHEN matched_repair_id IS NULL THEN model ELSE repair_model END)) AS model_key,
       registration_date, matched_repair_id, repair_created_date, repair_sr_no, activation_slot, repair_slot, age_slot
     FROM ${activation} WHERE ${where} ORDER BY id LIMIT ${batchSize}`,
  ).bind(...bindings).all<ActivationSlotInput>();
  const updates: [number, string | null, string | null, string | null][] = [];
  for (const row of batch.results) {
    const release = row.model_key && Object.hasOwn(job.releaseDates, row.model_key)
      ? job.releaseDates[row.model_key] : null;
    const created = row.matched_repair_id === null ? null
      : resolveRepairCreatedDate(row.repair_created_date, row.repair_sr_no).value;
    const slots = calculateSlots(release, row.registration_date, created);
    if (slots.activation_slot !== row.activation_slot || slots.repair_slot !== row.repair_slot || slots.age_slot !== row.age_slot) {
      updates.push([row.id, slots.activation_slot, slots.repair_slot, slots.age_slot]);
    }
  }

  const progress = { ...job.progress, checked: job.progress.checked + batch.results.length };
  const finished = progress.checked >= progress.total;
  const next = finished ? null : JSON.stringify({ ...job, cursor: batch.results.at(-1)?.id ?? job.through, progress });
  const advance = db.prepare(
    `UPDATE ${settings} SET slots_job = ?1,
       slots_saved_at = CASE WHEN ?1 IS NULL THEN ?2 ELSE slots_saved_at END
     WHERE owner_id = ?3 AND slots_job = ?4`,
  ).bind(next, new Date().toISOString(), owner, snapshot);

  // Guard the writes and cursor with the same snapshot so retries cannot double-count a batch.
  // Look up each incoming row by primary key to avoid scanning the owner's activation rows.
  const commits = updates.length ? await db.batch([
    db.prepare(
      `WITH incoming AS (
         SELECT json_extract(value, '$[0]') AS id, json_extract(value, '$[1]') AS activation_slot,
                json_extract(value, '$[2]') AS repair_slot, json_extract(value, '$[3]') AS age_slot
         FROM json_each(?1)
       )
       UPDATE ${activation} AS target NOT INDEXED
       SET activation_slot = incoming.activation_slot, repair_slot = incoming.repair_slot, age_slot = incoming.age_slot
       FROM incoming WHERE target.id = incoming.id AND target.owner_id = ?2
         AND EXISTS (SELECT 1 FROM ${settings} WHERE owner_id = ?2 AND slots_job = ?3)`,
    ).bind(JSON.stringify(updates), owner, snapshot),
    advance,
  ]) : [await advance.run()];

  return {
    workflow: await loadWorkflow(owner),
    completed: finished && commits.at(-1)?.meta.changes === 1 ? progress : undefined,
  };
}
