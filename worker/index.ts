import handler from "vinext/server/fetch-handler";
import { runWithConnectorBinding } from "../lib/connector-context";
import type { ConnectorBinding } from "../lib/connector-contract.mjs";

const encoder = new TextEncoder();

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-API-Key",
  "Access-Control-Max-Age": "86400",
};

function withCors(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [k, v] of Object.entries(CORS_HEADERS)) {
    headers.set(k, v);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function verifyApiKey(provided: string, expected: string): Promise<boolean> {
  if (!provided || !expected) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(expected),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"],
  );
  const expectedMac = await crypto.subtle.sign("HMAC", key, encoder.encode(expected));
  return crypto.subtle.verify("HMAC", key, expectedMac, encoder.encode(provided));
}

function extractApiKey(request: Request): string {
  const auth = request.headers.get("authorization") ?? "";
  if (/^bearer\s+/i.test(auth)) {
    return auth.replace(/^bearer\s+/i, "").trim();
  }
  return (request.headers.get("x-api-key") ?? "").trim();
}

const worker = {
  async fetch(request: Request, env: Cloudflare.Env, ctx: ExecutionContext<{ CONNECTORS?: ConnectorBinding }>) {
    const url = new URL(request.url);
    const isApi = url.pathname === "/api" || url.pathname.startsWith("/api/");

    if (isApi) {
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }
      if (url.pathname === "/api/health" && request.method === "GET") {
        return withCors(
          Response.json(
            {
              ok: true,
              service: "product-database-cellphone",
              database: Boolean(env.DB),
              apiKeyConfigured: Boolean(env.CELLPHONE_API_KEY),
              timestamp: new Date().toISOString(),
            },
            { headers: { "Cache-Control": "no-store" } },
          ),
        );
      }

      // Always strip any caller-supplied x-product-owner-id header.
      const headers = new Headers(request.headers);
      headers.delete("x-product-owner-id");

      const configuredKey = env.CELLPHONE_API_KEY ?? "";
      const providedKey = extractApiKey(request);
      const authorized = Boolean(configuredKey) && (await verifyApiKey(providedKey, configuredKey));

      if (!authorized) {
        return withCors(
          Response.json(
            {
              error: configuredKey
                ? "Unauthorized. Provide Authorization: Bearer <API_KEY> or x-api-key header."
                : "API key is not configured on this Worker yet.",
            },
            { status: configuredKey ? 401 : 503, headers: { "Cache-Control": "no-store" } },
          ),
        );
      }

      headers.set("x-product-owner-id", env.PRODUCT_DATA_OWNER_ID || "cellphone-owner");
      request = new Request(request, { headers });
    }

    let binding = ctx.props?.CONNECTORS;
    // Local preview emulates the same request-scoped capability. This branch and
    // the auxiliary service binding are absent from production builds.
    if (import.meta.env.DEV && !binding && env.CONNECTORS) {
      const preview = env.CONNECTORS;
      const expiresAt = Date.now() + 60_000;
      binding = {
        async getContext() {
          if (Date.now() >= expiresAt) return { status: "request_context_expired" };
          return preview.getContext?.() ?? { status: "binding_unavailable" };
        },
        async invoke(connectorId, actionName, args) {
          if (Date.now() >= expiresAt) {
            return { status: "request_context_expired", message: "This request has expired. Please try again." };
          }
          return preview.invoke(connectorId, actionName, args);
        },
      };
    }
    const response = await runWithConnectorBinding(binding, () => handler.fetch(request, env, ctx));
    return isApi ? withCors(response) : response;
  },
};

export default worker;
