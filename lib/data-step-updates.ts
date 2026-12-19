import { env } from "cloudflare:workers";

export type DataStepUpdates = {
  repair: string | null;
  activation: string | null;
  replacement: string | null;
  append: string | null;
  releaseDates: string | null;
  hasReleaseDates: number;
};

export async function loadDataStepUpdates(owner: string): Promise<DataStepUpdates> {
  const updates = await env.DB?.prepare(
    `SELECT
       (SELECT imported_at FROM "Repair Table" WHERE owner_id = ?1 AND replacement_id IS NULL ORDER BY id DESC LIMIT 1) AS repair,
       (SELECT imported_at FROM "Activation Table" WHERE owner_id = ?1 ORDER BY id DESC LIMIT 1) AS activation,
       (SELECT imported_at FROM "Replacement Table" WHERE owner_id = ?1 ORDER BY id DESC LIMIT 1) AS replacement,
       (SELECT imported_at FROM "Repair Table" WHERE owner_id = ?1 AND replacement_id IS NOT NULL ORDER BY id DESC LIMIT 1) AS append,
       MAX(updated_at) AS releaseDates,
       COUNT(*) > 0 AS hasReleaseDates
     FROM "Model Release Dates" WHERE owner_id = ?1`,
  ).bind(owner).first<DataStepUpdates>();
  if (!updates) throw new Error("Update times are unavailable.");
  return updates;
}
