import { saveActivationSlotsBatch } from "../../../../lib/save-activation-slots";

export const dynamic = "force-dynamic";

function json(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

export async function POST(request: Request) {
  const owner = request.headers.get("x-product-owner-id");
  if (!owner) return json({ error: "Sign in to save slots." }, 401);
  const url = new URL(request.url);
  if (request.headers.get("Sec-Fetch-Site") === "cross-site" || request.headers.get("Origin") !== url.origin) {
    return json({ error: "Open Product Database directly to calculate slots." }, 403);
  }
  try {
    const result = await saveActivationSlotsBatch(owner, url.searchParams.get("start") === "1");
    if (result.blocked) return json({ error: "Finish the repair merge before calculating slots." }, 409);
    return json(result);
  } catch {
    return json({ error: "Could not save this batch. Resume Slots to continue from the last saved row." }, 503);
  }
}
