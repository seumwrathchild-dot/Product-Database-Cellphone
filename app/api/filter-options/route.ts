import { env } from "cloudflare:workers";
import { filterInputLimit } from "../../../lib/record-filters";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

export async function GET(request: Request) {
  const owner = request.headers.get("x-product-owner-id");
  if (!owner) return Response.json({ error: "Sign in to view filter options." }, { status: 401, headers });
  if (!env.DB) return Response.json({ error: "The database is unavailable." }, { status: 503, headers });

  try {
    const [repairModels, activationModels, orders] = await env.DB.batch<{ value: string }>([
      env.DB.prepare(`SELECT DISTINCT model COLLATE NOCASE AS value
        FROM "Repair Table" WHERE owner_id = ? AND model > '' COLLATE NOCASE
        ORDER BY value LIMIT 1000`).bind(owner),
      env.DB.prepare(`SELECT DISTINCT model COLLATE NOCASE AS value
        FROM "Activation Table" WHERE owner_id = ? AND model > '' COLLATE NOCASE
        ORDER BY value LIMIT 1000`).bind(owner),
      env.DB.prepare(`SELECT DISTINCT orders COLLATE NOCASE AS value
        FROM "Activation Table" WHERE owner_id = ? AND orders > '' COLLATE NOCASE
        ORDER BY value LIMIT 1000`).bind(owner),
    ]);
    const shortValue = (value: string) => value.length <= filterInputLimit;
    const models = new Map<string, string>();
    for (const { value } of [...repairModels.results, ...activationModels.results]) {
      if (shortValue(value)) models.set(value.toLowerCase(), value);
    }
    return Response.json({
      models: [...models.values()].sort((a, b) => a.localeCompare(b)),
      orders: orders.results.map(({ value }) => value).filter(shortValue),
    }, { headers });
  } catch {
    return Response.json({ error: "Could not load suggestions." }, { status: 503, headers });
  }
}
