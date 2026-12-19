import { env } from "cloudflare:workers";

export const dynamic = "force-dynamic";

// Published per-database limit for ChatGPT Sites.
const limitBytes = 10_000_000_000;
const headers = { "Cache-Control": "no-store" };

export async function GET(request: Request) {
  if (!request.headers.get("x-product-owner-id")) {
    return Response.json({ error: "Sign in to view database space." }, { status: 401, headers });
  }

  try {
    // D1 includes the file size in its result metadata. No table scan is needed.
    const result = await env.DB?.prepare("SELECT 1").run();
    const usedBytes = result?.meta?.size_after;
    if (typeof usedBytes !== "number" || !Number.isSafeInteger(usedBytes) || usedBytes <= 0) {
      return Response.json({ error: "Database space is unavailable." }, { status: 503, headers });
    }
    return Response.json({
      usedBytes,
      limitBytes,
      freeBytes: Math.max(0, limitBytes - usedBytes),
    }, { headers });
  } catch {
    return Response.json({ error: "Database space is unavailable." }, { status: 503, headers });
  }
}
