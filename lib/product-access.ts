import { hasProductSession, productLogin, productLoginError, productLogout, type LoginEnv } from "./product-session";

const publicAssets = new Set([
  "/favicon.svg", "/sheetjs-0.20.3.js", "/read-workbook.js", "/read-repair.js", "/write-report-workbook.js",
  "/manifest.webmanifest", "/register-sw.js", "/sw.js", "/app-icon-192.png", "/app-icon-512.png",
  "/app-icon-maskable-512.png", "/apple-touch-icon.png",
]);
const noStore = { "Cache-Control": "no-store" };

export async function authenticateProductRequest(request: Request, env: LoginEnv, loginPage: string): Promise<Request | Response> {
  const path = new URL(request.url).pathname;
  // Only this verified session boundary may supply the database owner to routes.
  const headers = new Headers(request.headers);
  headers.delete("x-product-owner-id");
  request = new Request(request, { headers });
  if (request.method === "POST") {
    if (path === "/api/auth/login") return productLogin(request, env);
    if (path === "/api/auth/logout") return productLogout(request);
  }
  if (publicAssets.has(path) || path.startsWith("/_next/static/")) return request;

  const signedIn = await hasProductSession(request, env);
  if (path === "/login" || path === "/login/") {
    if (signedIn) return new Response(null, { status: 302, headers: { ...noStore, Location: "/#reports" } });
    return new Response(loginPage, { headers: { ...noStore, "Content-Type": "text/html; charset=utf-8" } });
  }
  if (!signedIn) {
    if (path.startsWith("/api/")) return productLoginError("Sign in to access Product Database.", 401);
    return new Response(null, { status: 302, headers: { ...noStore, Location: "/login" } });
  }
  headers.set("x-product-owner-id", env.PRODUCT_DATA_OWNER_ID!);
  return new Request(request, { headers });
}
