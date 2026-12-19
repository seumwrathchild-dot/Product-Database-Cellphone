import { normalizeFilter } from "../../../lib/record-filters";
import { saveWorkflow } from "../../../lib/saved-workflow";

export const dynamic = "force-dynamic";

function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function PUT(request: Request) {
  const owner = request.headers.get("x-product-owner-id");
  if (!owner) return json({ error: "Sign in to save these settings." }, 401);
  if (request.headers.get("Sec-Fetch-Site") === "cross-site" ||
      request.headers.get("Origin") !== new URL(request.url).origin) {
    return json({ error: "Open Product Database directly to save your settings." }, 403);
  }
  if (request.headers.get("Content-Type")?.split(";")[0] !== "application/json") {
    return json({ error: "Expected workflow settings." }, 415);
  }
  if (Number(request.headers.get("Content-Length")) > 8192) {
    return json({ error: "The workflow settings are too large." }, 413);
  }

  const value = await request.json().catch(() => null) as {
    filters?: { model?: unknown; order?: unknown; problem?: unknown; part?: unknown };
    createdDatesEnabled?: unknown;
    mergeEnabled?: unknown;
    applyFilters?: unknown;
  } | null;
  const filters = value?.filters;
  if (!filters || typeof filters.model !== "string" || typeof filters.order !== "string" ||
      typeof filters.problem !== "string" || typeof filters.part !== "string" ||
      typeof value?.createdDatesEnabled !== "boolean" || typeof value.mergeEnabled !== "boolean") {
    return json({ error: "Invalid workflow settings." }, 400);
  }

  try {
    return json(await saveWorkflow(owner, {
      filters: {
        model: normalizeFilter(filters.model),
        order: normalizeFilter(filters.order),
        problem: normalizeFilter(filters.problem),
        part: normalizeFilter(filters.part),
      },
      createdDatesEnabled: value.createdDatesEnabled,
      mergeEnabled: value.mergeEnabled,
    }, value.applyFilters === true));
  } catch {
    return json({ error: "Could not save your settings. Try again." }, 503);
  }
}
