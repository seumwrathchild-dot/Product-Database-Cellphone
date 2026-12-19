import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";

const manifest = JSON.parse(await readFile("public/manifest.webmanifest", "utf8"));
assert.equal(manifest.display, "standalone");
assert.equal(manifest.start_url, "/#reports");
assert.equal(manifest.scope, "/");
assert.ok(manifest.name);
for (const size of [192, 512]) {
  const icon = manifest.icons.find((icon) => icon.sizes === `${size}x${size}` && icon.purpose === "any");
  assert.ok(icon);
  const png = await readFile(`public${icon.src}`);
  assert.equal(png.readUInt32BE(16), size);
  assert.equal(png.readUInt32BE(20), size);
}
const loginPage = await readFile("lib/product-login.html", "utf8");
assert.match(loginPage, /rel="manifest" href="\/manifest.webmanifest"/);
assert.match(loginPage, /src="\/register-sw.js"/);

const events = {};
let network = async () => new Response("Requires sign-in", { status: 401 });
vm.runInNewContext(await readFile("public/sw.js", "utf8"), {
  self: { location: { origin: "https://product.test" }, addEventListener: (name, handler) => { events[name] = handler; } },
  URL, Response, fetch: (...args) => network(...args),
});
let response;
const apiEvent = { request: { mode: "cors", url: "https://product.test/api/repairs" }, respondWith: () => assert.fail("The worker must not intercept database API traffic") };
events.fetch(apiEvent);
const navigation = { request: { mode: "navigate", url: "https://product.test/" }, respondWith: (promise) => { response = promise; } };
events.fetch(navigation);
assert.equal((await response).status, 401, "Authentication failures must pass through unchanged");
network = async () => { throw new Error("Offline"); };
events.fetch(navigation);
const offline = await response;
assert.equal(offline.status, 503);
assert.equal(offline.headers.get("cache-control"), "no-store");
assert.match(await offline.text(), /You’re offline/);
console.log("PWA checks passed: manifest, icon dimensions, login-page discovery, network-only data and offline fallback.");
