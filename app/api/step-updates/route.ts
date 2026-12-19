import { loadDataStepUpdates } from "../../../lib/data-step-updates";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store" };

export async function GET(request: Request) {
  const owner = request.headers.get("x-product-owner-id");
  if (!owner) return Response.json({ error: "Sign in to view update times." }, { status: 401, headers });

  try {
    return Response.json(await loadDataStepUpdates(owner), { headers });
  } catch {
    return Response.json({ error: "Update times are unavailable." }, { status: 503, headers });
  }
}
