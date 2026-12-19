import { env } from "cloudflare:workers";
import { releaseDateModelLimit } from "../../../../lib/release-dates";
import { addRepairFilters } from "../../../../lib/repair-filters";
import { readReturnFilters } from "../../../../lib/report-return-filters";
import { returnDetailPageSize, returnDetailProjection, type ReturnDetailRow, type ReturnDetailsPage } from "../../../../lib/return-details";

export const dynamic = "force-dynamic";

const exportBatchSize = 500;

type Cursor = [date: string, kind: 0 | 1, id: number];
type ResultRow = ReturnDetailRow & { sort_date: string; kind: Cursor[1] };

function parseCursor(value: string): Cursor | null {
  if (value.length > 1000) return null;
  try {
    const tuple: unknown = JSON.parse(value);
    if (!Array.isArray(tuple) || tuple.length !== 3) return null;
    const [date, kind, id] = tuple;
    if (typeof date !== "string" || (kind !== 0 && kind !== 1) || !Number.isSafeInteger(id) || id < 1) return null;
    return [date, kind, id];
  } catch {
    return null;
  }
}

function json(body: ReturnDetailsPage | { error: string }, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: Request) {
  const owner = request.headers.get("x-product-owner-id");
  if (!owner) return json({ error: "Sign in to view reports." }, 401);
  const params = new URL(request.url).searchParams;
  const model = params.get("model")?.trim();
  if (!model || model.length > releaseDateModelLimit) return json({ error: "Choose a model to view full details." }, 400);
  const filters = readReturnFilters(params);
  if (!filters) return json({ error: "The report filter is too long." }, 400);
  const before = params.get("before");
  const cursor = before === null ? null : parseCursor(before);
  if (before !== null && !cursor) return json({ error: "Invalid return details page." }, 400);
  if (!env.DB) return json({ error: "The database is unavailable." }, 503);
  const pageSize = params.get("export") === "1" ? exportBatchSize : returnDetailPageSize;

  const bindings: (string | number)[] = [owner, model];
  const filtersSql: string[] = [];
  addRepairFilters(filters, filtersSql, bindings, "source");
  const conditions = ["source.owner_id = ?1", "source.model = ?2 COLLATE NOCASE", ...filtersSql].join(" AND ");
  const filterBindings = bindings.slice(2);
  bindings.push(...filterBindings);
  if (cursor) bindings.push(...cursor);

  try {
    // Appended replacements already have a full source row in the Replacement Table.
    const { results } = await env.DB.prepare(`
      WITH matching AS (
        SELECT source.id, 0 AS kind,
          substr(coalesce(nullif(trim(source.created_date), ''), nullif(trim(source.qc_end_date), ''), ''), 1, 40) AS sort_date
        FROM "Repair Table" source
        WHERE ${conditions} AND source.replacement_id IS NULL
        UNION ALL
        SELECT source.id, 1 AS kind,
          substr(coalesce(nullif(trim(source.created_date), ''), nullif(trim(source.action_date), ''),
            nullif(trim(source.product_receive_date), ''), ''), 1, 40) AS sort_date
        FROM "Replacement Table" source
        WHERE ${conditions}
      ), page AS MATERIALIZED (
        SELECT id, kind, sort_date FROM matching
        ${cursor ? "WHERE (sort_date, kind, id) < (?, ?, ?)" : ""}
        ORDER BY sort_date DESC, kind DESC, id DESC
        LIMIT ${pageSize + 1}
      )
      SELECT page.id, page.kind, page.sort_date,
        CASE page.kind WHEN 0 THEN 'Repair' ELSE 'Replacement' END AS record_type,
        ${returnDetailProjection},
        coalesce(repair.source_path, replacement.source_path) AS source_path,
        replacement.source_sheet,
        coalesce(repair.source_row, replacement.source_row) AS source_row,
        coalesce(repair.imported_at, replacement.imported_at) AS imported_at
      FROM page
      LEFT JOIN "Repair Table" repair ON page.kind = 0 AND repair.id = page.id AND repair.owner_id = ?1
      LEFT JOIN "Replacement Table" replacement ON page.kind = 1 AND replacement.id = page.id AND replacement.owner_id = ?1
      ORDER BY page.sort_date DESC, page.kind DESC, page.id DESC
    `).bind(...bindings).all<ResultRow>();

    const last = results[pageSize - 1];
    const next = results.length > pageSize
      ? JSON.stringify([last.sort_date, last.kind, last.id] satisfies Cursor) : null;
    const rows = results.slice(0, pageSize).map(({ sort_date, kind, ...row }) => row);
    return json({ rows, next });
  } catch {
    return json({ error: "Could not load repair and replacement details. Try again." }, 503);
  }
}
