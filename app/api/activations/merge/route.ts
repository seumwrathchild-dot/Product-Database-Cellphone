import { saveActivationRepairBatch } from "../../../../lib/activation-merge";

export const dynamic = "force-dynamic";

function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  const owner = request.headers.get("x-product-owner-id");
  if (!owner) return json({ error: "Sign in to merge repair records." }, 401);
  const url = new URL(request.url);
  if (request.headers.get("Sec-Fetch-Site") === "cross-site" ||
      request.headers.get("Origin") !== url.origin) {
    return json({ error: "Open Product Database directly to merge repairs." }, 403);
  }
  try {
    const result = await saveActivationRepairBatch(owner, url.searchParams.get("start") === "1");
    if (result.blocked) return json({ error: "Finish calculating slots before running the repair merge." }, 409);
    return json(result);
  } catch {
    return json({ error: "Could not save this batch. Click Merge Repair into Activation to resume." }, 503);
  }
}
