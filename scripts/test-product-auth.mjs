import assert from "node:assert/strict";
import { build } from "esbuild";

const bundle = await build({ entryPoints: ["lib/product-access.ts"], bundle: true, write: false, platform: "node", format: "esm" });
const { authenticateProductRequest: access } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);
const env = { PRODUCT_LOGIN_ID: "test-user", PRODUCT_LOGIN_PASSWORD: "test-password", PRODUCT_SESSION_SECRET: "test-only-session-signing-secret", PRODUCT_DATA_OWNER_ID: "existing-record-owner" };
const origin = "https://product.test";
const request = (path, init) => new Request(origin + path, init);
const login = (overrides = {}, headers = {}, config = env) => access(request("/api/auth/login", {
  method: "POST", headers: { "Content-Type": "application/json", Origin: origin, ...headers },
  body: JSON.stringify({ login_id: env.PRODUCT_LOGIN_ID, password: env.PRODUCT_LOGIN_PASSWORD, ...overrides }),
}), config, "Login form");

const landing = await access(request("/login"), env, "Login form");
assert.equal(landing.status, 200);
assert.equal(await landing.text(), "Login form");
const root = await access(request("/"), env, "");
assert.equal(root.status, 302);
assert.equal(root.headers.get("location"), "/login");
for (const method of ["GET", "POST", "DELETE"]) {
  const denied = await access(request("/api/repairs", { method, headers: { "x-product-owner-id": env.PRODUCT_DATA_OWNER_ID, "oai-authenticated-user-id": "forged-chatgpt-user" } }), env, "");
  assert.equal(denied.status, 401);
}
assert.equal((await login({ password: "wrong" })).status, 401);
assert.equal((await login({ login_id: "wrong" })).status, 401);
assert.equal((await login({}, { Origin: "https://other.test" })).status, 403);
assert.equal((await login({}, { "Sec-Fetch-Site": "cross-site" })).status, 403);
assert.equal((await login({}, {}, { ...env, PRODUCT_DATA_OWNER_ID: undefined })).status, 503);
assert.equal((await login({}, {}, { ...env, PRODUCT_SESSION_SECRET: undefined })).status, 503);

// The complete credential flow succeeds with no ChatGPT identity.
const signedIn = await login();
assert.equal(signedIn.status, 200);
const setCookie = signedIn.headers.get("set-cookie");
assert.match(setCookie, /HttpOnly; Secure; SameSite=Lax/);
const cookie = setCookie.split(";")[0];
for (const path of ["/", "/api/repairs", "/api/workflow", "/api/reports/model-summary"]) {
  const forwarded = await access(request(path, { headers: { cookie, "x-product-owner-id": "forged-owner", "oai-authenticated-user-id": "other-chatgpt-user" } }), env, "");
  assert.ok(forwarded instanceof Request);
  assert.equal(forwarded.headers.get("x-product-owner-id"), env.PRODUCT_DATA_OWNER_ID);
}
assert.equal((await access(request("/api/repairs", { headers: { cookie } }), { ...env, PRODUCT_DATA_OWNER_ID: "other-record-owner" }, "")).status, 401);
for (const invalidCookie of [cookie + "; " + cookie, cookie.slice(0, -1) + (cookie.endsWith("a") ? "b" : "a"), "__Host-product-database=1000000000." + "a".repeat(64)]) {
  assert.equal((await access(request("/api/repairs", { headers: { cookie: invalidCookie } }), env, "")).status, 401);
}
const asset = await access(request("/favicon.svg", { headers: { "x-product-owner-id": "forged-owner" } }), env, "");
assert.ok(asset instanceof Request);
assert.equal(asset.headers.get("x-product-owner-id"), null);
for (const path of ["/manifest.webmanifest", "/sw.js", "/register-sw.js", "/app-icon-192.png", "/app-icon-512.png", "/app-icon-maskable-512.png", "/apple-touch-icon.png"]) {
  const publicAsset = await access(request(path), env, "");
  assert.ok(publicAsset instanceof Request, `${path} must load before sign-in`);
  assert.equal(publicAsset.headers.get("x-product-owner-id"), null);
}
const logout = await access(request("/api/auth/logout", { method: "POST", headers: { cookie, Origin: origin } }), env, "");
assert.equal(logout.status, 303);
assert.match(logout.headers.get("set-cookie"), /Max-Age=0/);
assert.equal(logout.headers.get("location"), "/login");
console.log("Product authentication checks passed: credential login, protected routes, owner continuity, forged/invalid sessions, origin checks, logout.");
