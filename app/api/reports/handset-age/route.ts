import { env } from "cloudflare:workers";
import { buildHandsetAgeReport, type HandsetAgeBucket, type HandsetAgeGrouping } from "../../../../lib/handset-age-report";
import { releaseDateModelLimit } from "../../../../lib/release-dates";
import { addRepairFilters } from "../../../../lib/repair-filters";
import { readReturnFilters } from "../../../../lib/report-return-filters";

export const dynamic = "force-dynamic";

function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: Request) {
  const owner = request.headers.get("x-product-owner-id");
  if (!owner) return json({ error: "Sign in to view reports." }, 401);
  const params = new URL(request.url).searchParams;
  const model = params.get("model")?.trim();
  if (!model || model.length > releaseDateModelLimit) return json({ error: "Choose a model to view handset age." }, 400);
  if (!env.DB) return json({ error: "The database is unavailable." }, 503);
  const grouping: HandsetAgeGrouping = params.get("group") === "order" ? "order" : "month";
  const byOrder = grouping === "order";
  const filters = readReturnFilters(params);
  if (!filters) return json({ error: "The report filter is too long." }, 400);
  const filterActive = !!(filters.problem || filters.part);
  const bindings = [owner, model];
  const match = ["repair.id = source.matched_repair_id", "repair.owner_id = source.owner_id",
    "repair.model = source.model COLLATE NOCASE", "trim(repair.sr_no) <> ''"];
  addRepairFilters(filters, match, bindings, "repair");
  const filterSql = filterActive
    ? `AND EXISTS (SELECT 1 FROM "Repair Table" repair WHERE ${match.join(" AND ")})`
    : "";

  try {
    const grouped = await env.DB.prepare(
      `WITH model_activations AS (
         SELECT id, owner_id, model, activation_slot, orders, matched_repair_id, age_slot
         FROM "Activation Table" INDEXED BY activation_model_latest
         WHERE owner_id = ?1 AND model = ?2 COLLATE NOCASE ${byOrder ? "" : "AND activation_slot IS NOT NULL"}
       )
       SELECT ${byOrder ? "trim(orders)" : "activation_slot"} AS groupKey,
         CASE WHEN matched_repair_id IS NOT NULL ${filterSql} THEN age_slot END AS ageSlot,
         count(*) AS quantity
         ${filterActive ? ", max(CASE WHEN matched_repair_id IS NOT NULL THEN cast(age_slot AS integer) END) AS maxAgeMonth" : ""}
       FROM model_activations source
       GROUP BY groupKey, ageSlot
       ${byOrder ? "ORDER BY min(id)" : ""}`,
    ).bind(...bindings).all<HandsetAgeBucket>();
    return json(buildHandsetAgeReport(grouped.results, grouping));
  } catch {
    return json({ error: "Could not load handset age. Try again." }, 503);
  }
}
