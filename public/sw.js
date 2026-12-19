// Keep all authenticated pages and database responses on the network. No records,
// credentials or session responses are cached by the installed application.
self.addEventListener("install", (event) => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  if (event.request.mode !== "navigate" || new URL(event.request.url).origin !== self.location.origin) return;
  event.respondWith(fetch(event.request).catch(() => new Response(
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#102e34"><title>Product Database · Offline</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#f3f6f7;color:#182b35;font:16px/1.6 system-ui,sans-serif}main{max-width:30rem;padding:2rem}h1{font-size:1.8rem;line-height:1.2}a{display:inline-block;padding:.65rem 1.2rem;background:#17665d;border-radius:.5rem;color:#fff;text-decoration:none}</style><main><h1>You’re offline</h1><p>Connect to the internet to sign in and view your Product Database reports.</p><a href="/#reports">Try again</a></main></html>',
    { status: 503, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
  )));
});
