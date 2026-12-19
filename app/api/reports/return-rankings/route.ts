import { env } from "cloudflare:workers";
import { releaseDateModelLimit } from "../../../../lib/release-dates";
import { returnRankingsQuery, type ReturnRanking, type ReturnRankingsReport } from "../../../../lib/return-rankings";
import { readReturnFilters } from "../../../../lib/report-return-filters";

export const dynamic = "force-dynamic";

type RankedRow = Pick<ReturnRankingsReport, "activationTotal" | "srTotal"> & { problems: string; parts: string };

function json(body: ReturnRankingsReport | { choices: ReturnRanking[] } | { error: string }, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function GET(request: Request) {
  const owner = request.headers.get("x-product-owner-id");
  if (!owner) return json({ error: "Sign in to view reports." }, 401);
  const params = new URL(request.url).searchParams;
  const model = params.get("model")?.trim();
  if (!model || model.length > releaseDateModelLimit) return json({ error: "Choose a model to view return rankings." }, 400);
  if (!env.DB) return json({ error: "The database is unavailable." }, 503);
  const filters = readReturnFilters(params);
  if (!filters) return json({ error: "The report filter is too long." }, 400);
  const requestedChoices = params.get("choices");
  const choices = requestedChoices === "problems" || requestedChoices === "parts" ? requestedChoices : undefined;

  try {
    const { sql, bindings } = returnRankingsQuery(owner, model, filters, choices, (params.get("q") ?? "").slice(0, 2000));
    const statement = env.DB.prepare(sql).bind(...bindings);
    if (choices) {
      const result = await statement.first<string>("choices");
      return json({ choices: JSON.parse(result ?? "[]") as ReturnRanking[] });
    }
    const row = await statement.first<RankedRow>();
    if (!row) throw new Error("Return rankings unavailable.");
    return json({
      activationTotal: row.activationTotal,
      srTotal: row.srTotal,
      problems: JSON.parse(row.problems) as ReturnRanking[],
      parts: JSON.parse(row.parts) as ReturnRanking[],
    });
  } catch {
    return json({ error: "Could not load problems and spare parts. Try again." }, 503);
  }
}
