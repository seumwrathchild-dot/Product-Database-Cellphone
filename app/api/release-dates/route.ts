import { env } from "cloudflare:workers";
import { isIsoCalendarDate, normalizePhoneType, releaseDateImportLimit, releaseDateModelKey, releaseDateModelLimit, type PhoneType, type ReleaseDateRow } from "../../../lib/release-dates";
import { modelPhoneType } from "../../../lib/released-model-phone-types";

export const dynamic = "force-dynamic";
const table = '"Model Release Dates"';
const bodyLimit = 2_000_000;

function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: Request) {
  const owner = request.headers.get("x-product-owner-id");
  if (!owner) return json({ error: "Sign in to view model release dates." }, 401);
  if (!env.DB) return json({ error: "The database is unavailable." }, 503);
  try {
    const results = await env.DB.prepare(
      `SELECT model, release_date AS releaseDate, phone_type AS phoneType FROM ${table} WHERE owner_id = ? ORDER BY model_key`,
    ).bind(owner).all<ReleaseDateRow>();
    return json({ rows: results.results.map((row) => ({
      ...row, phoneType: modelPhoneType(row.model, row.phoneType),
    })) });
  } catch {
    return json({ error: "Could not load release dates. Try again." }, 503);
  }
}

export async function POST(request: Request) {
  const owner = request.headers.get("x-product-owner-id");
  if (!owner) return json({ error: "Sign in to save model release dates." }, 401);
  if (!env.DB) return json({ error: "The database is unavailable." }, 503);
  if (request.headers.get("Sec-Fetch-Site") === "cross-site" ||
      request.headers.get("Origin") !== new URL(request.url).origin) {
    return json({ error: "Open Product Database directly to save release dates." }, 403);
  }
  if (request.headers.get("Content-Type")?.split(";")[0] !== "application/json") {
    return json({ error: "Expected a JSON release date list." }, 415);
  }
  if (Number(request.headers.get("Content-Length")) > bodyLimit) {
    return json({ error: "The release date list is too large." }, 413);
  }
  const reader = request.body?.getReader();
  if (!reader) return json({ error: "Missing release date list." }, 400);

  let rows: unknown;
  try {
    const decoder = new TextDecoder();
    let body = "";
    let bytes = 0;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > bodyLimit) {
        await reader.cancel();
        return json({ error: "The release date list is too large." }, 413);
      }
      body += decoder.decode(value, { stream: true });
    }
    rows = JSON.parse(body + decoder.decode());
  } catch {
    return json({ error: "Could not read the release date list." }, 400);
  }
  if (!Array.isArray(rows) || rows.length === 0 || rows.length > releaseDateImportLimit) {
    return json({ error: `Provide between 1 and ${releaseDateImportLimit} model rows per import.` }, 400);
  }

  const models = new Map<string, [string, string, string | null, PhoneType | null]>();
  for (const row of rows) {
    const model: string = typeof row?.model === "string" ? row.model.trim() : "";
    const date = row?.releaseDate;
    if (!model || model.length > releaseDateModelLimit || model.includes("\0") ||
        !(date === null || (typeof date === "string" && isIsoCalendarDate(date)))) {
      return json({ error: "Each row needs a model and a valid release date or a blank date." }, 400);
    }
    const key = releaseDateModelKey(model);
    const phoneType = normalizePhoneType(row.phoneType) ?? models.get(key)?.[3] ?? null;
    models.set(key, [key, model, date, phoneType]);
  }

  try {
    const result = await env.DB.prepare(
      `INSERT INTO ${table} (owner_id, model_key, model, release_date, phone_type, updated_at)
       SELECT ?, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'), json_extract(value, '$[3]'), ?
       FROM json_each(?) WHERE true
       ON CONFLICT (owner_id, model_key) DO UPDATE
       SET model = excluded.model, release_date = excluded.release_date,
           phone_type = coalesce(excluded.phone_type, phone_type), updated_at = excluded.updated_at
       WHERE model IS NOT excluded.model OR release_date IS NOT excluded.release_date
          OR (excluded.phone_type IS NOT NULL AND phone_type IS NOT excluded.phone_type)`,
    ).bind(owner, new Date().toISOString(), JSON.stringify([...models.values()])).run();
    return json({ changed: result.meta.changes, models: models.size });
  } catch {
    return json({ error: "Could not save model release dates. Try again." }, 503);
  }
}
