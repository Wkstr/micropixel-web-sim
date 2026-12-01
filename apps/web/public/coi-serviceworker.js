// SPDX-License-Identifier: Apache-2.0
// Optional Cross-Origin Isolation ServiceWorker for static hosts (e.g. GitHub Pages)
// that do not allow custom COOP/COEP HTTP headers.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.cache === "only-if-cached" && req.mode !== "same-origin") return;
  // Never intercept cross-origin requests (e.g. CDN/Release wamrc-riscv32.wasm or cloud packager API);
  // let the browser handle CORS / CORP headers from the remote host natively.
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  event.respondWith(
    fetch(req)
      .then((response) => {
        if (response.status === 0) return response;
        const headers = new Headers(response.headers);
        headers.set("Cross-Origin-Embedder-Policy", "require-corp");
        headers.set("Cross-Origin-Opener-Policy", "same-origin");
        headers.set("Cross-Origin-Resource-Policy", "same-origin");
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers,
        });
      })
      .catch((err) => {
        console.error(err);
        throw err;
      }),
  );
});
