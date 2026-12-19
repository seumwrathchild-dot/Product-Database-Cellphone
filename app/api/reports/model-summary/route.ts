import { env } from "cloudflare:workers";
import { completedMonths, defaultReleaseYears, reportDate, type ModelReportRow } from "../../../../lib/model-report";
import { modelPhoneType } from "../../../../lib/released-model-phone-types";

export const dynamic = "force-dynamic";

function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: Request) {
  const owner = request.headers.get("x-product-owner-id");
  if (!owner) return json({ error: "Sign in to view reports." }, 401);
  if (!env.DB) return json({ error: "The database is unavailable." }, 503);

  const selection = new URL(request.url).searchParams.get("years") ?? defaultReleaseYears.join(",");
  const selectedYears = [...new Set(selection.split(",").filter((year) => /^\d{4}$/.test(year)))];
  const yearsQuery = env.DB.prepare(
    `SELECT DISTINCT substr(release_date, 1, 4) AS year
     FROM "Model Release Dates" WHERE owner_id = ? AND release_date IS NOT NULL ORDER BY year DESC`,
  ).bind(owner);

  try {
    if (selectedYears.length === 0) {
      const years = await yearsQuery.all<{ year: string }>();
      return json({ years: years.results.map(({ year }) => year), rows: [] });
    }

    // Replacement records appended into Repair Table retain their replacement_id.
    const summaryQuery = env.DB.prepare(
      `WITH replacements AS (
         SELECT model COLLATE NOCASE AS model, count(*) AS total
         FROM "Replacement Table" WHERE owner_id = ?1 GROUP BY model COLLATE NOCASE
       )
       SELECT dates.model, dates.release_date AS releaseDate, dates.phone_type AS phoneType,
         (SELECT count(*) FROM "Activation Table" AS activation
          WHERE activation.owner_id = ?1 AND activation.model = dates.model_key COLLATE NOCASE) AS activated,
         (SELECT count(*) FROM "Repair Table" AS repair INDEXED BY repair_model_latest
          WHERE repair.owner_id = ?1 AND repair.model = dates.model_key COLLATE NOCASE AND repair.replacement_id IS NULL) AS repairs,
         coalesce(replacements.total, 0) AS replacements
       FROM "Model Release Dates" AS dates
       LEFT JOIN replacements ON replacements.model = dates.model_key COLLATE NOCASE
       WHERE dates.owner_id = ?1 AND substr(dates.release_date, 1, 4) IN (SELECT value FROM json_each(?2))
       ORDER BY dates.model COLLATE NOCASE, dates.model_key`,
    ).bind(owner, JSON.stringify(selectedYears));
    const [years, summary] = await env.DB.batch([yearsQuery, summaryQuery]);
    const today = reportDate();
    const rows = (summary.results as Omit<ModelReportRow, "ageMonths">[]).map((row) => ({
      ...row, phoneType: modelPhoneType(row.model, row.phoneType), ageMonths: completedMonths(row.releaseDate, today),
    }));
    return json({ years: (years.results as { year: string }[]).map(({ year }) => year), rows });
  } catch {
    return json({ error: "Could not load the model report. Try again." }, 503);
  }
}
