import { env } from "cloudflare:workers";
import { fields } from "../../../../lib/fields";

export const dynamic = "force-dynamic";

const repair = '"Repair Table"';
const replacement = '"Replacement Table"';
const columns = fields.map(([key]) => key);
const batchSize = 800;
const notYetCopied = `NOT EXISTS (
  SELECT 1 FROM ${repair} copied
  WHERE copied.owner_id = r.owner_id AND copied.replacement_id = r.id
)`;

function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: Request) {
  const owner = request.headers.get("x-product-owner-id");
  if (!owner) return json({ error: "Sign in to check replacement records." }, 401);
  if (!env.DB) return json({ error: "The database is unavailable." }, 503);
  try {
    const scope = await env.DB.prepare(
      `SELECT COALESCE(MAX(r.id), 0) AS through, COUNT(*) AS total,
              COUNT(CASE WHEN ${notYetCopied} THEN 1 END) AS pending
       FROM ${replacement} r WHERE r.owner_id = ?`,
    ).bind(owner).first<{ through: number; total: number; pending: number }>();
    return json(scope);
  } catch {
    return json({ error: "Could not check the Replacement Table. Try again." }, 503);
  }
}

export async function POST(request: Request) {
  const owner = request.headers.get("x-product-owner-id");
  if (!owner) return json({ error: "Sign in to append replacement records." }, 401);
  if (!env.DB) return json({ error: "The database is unavailable." }, 503);

  const url = new URL(request.url);
  const origin = request.headers.get("Origin");
  if (request.headers.get("Sec-Fetch-Site") === "cross-site" || origin !== url.origin) {
    return json({ error: "Open Product Database directly to append records." }, 403);
  }

  const after = Number(url.searchParams.get("after"));
  const through = Number(url.searchParams.get("through"));
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(through) || through <= after) {
    return json({ error: "Invalid range of replacement records." }, 400);
  }

  try {
    const copied = await env.DB.prepare(
      `INSERT INTO ${repair} (
         owner_id, source_hash, source_path, source_row, imported_at, replacement_id, ${columns.join(", ")}
       )
       SELECT r.owner_id, 'replacement:' || r.id, r.source_path, r.source_row, ?1, r.id,
              ${columns.map((key) => `r.${key}`).join(", ")}
       FROM ${replacement} r
       WHERE r.owner_id = ?2 AND r.id > ?3 AND r.id <= ?4 AND ${notYetCopied}
       ORDER BY r.id LIMIT ${batchSize}
       ON CONFLICT (owner_id, replacement_id) DO NOTHING
       RETURNING replacement_id`,
    ).bind(new Date().toISOString(), owner, after, through).all<{ replacement_id: number }>();

    const next = copied.results.reduce((latest, row) => Math.max(latest, row.replacement_id), after);
    return json({
      added: copied.results.length,
      next: copied.results.length === batchSize && next < through ? next : null,
    });
  } catch {
    return json({ error: "Could not save this batch. Click Append to Repair again to resume." }, 503);
  }
}
