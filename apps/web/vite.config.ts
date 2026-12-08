// SPDX-License-Identifier: Apache-2.0
import fs from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";

const repoRoot = path.resolve(__dirname, "../..");
const artifactsDir = path.join(repoRoot, "artifacts");

/** Serves micropixel-core.wasm & built-in app bundles during dev, and copies them on build. */
function micropixelArtifactsPlugin(): Plugin {
  const sendFile = (res: import("node:http").ServerResponse, filePath: string, contentType: string): boolean => {
    if (!fs.existsSync(filePath)) return false;
    res.setHeader("Content-Type", contentType);
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Cache-Control", "no-store");
    fs.createReadStream(filePath).pipe(res);
    return true;
  };

  return {
    name: "micropixel-sim-artifacts",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const url = (req.url ?? "").split("?")[0];
        if (url === "/artifacts/micropixel-core.wasm") {
          if (sendFile(res, path.join(artifactsDir, "micropixel-core.wasm"), "application/wasm")) return;
        }
        if (url === "/artifacts/micropixel-sysui.wasm") {
          if (sendFile(res, path.join(artifactsDir, "micropixel-sysui.wasm"), "application/wasm")) return;
        }
        if (url === "/artifacts/pocket-lua.wasm") {
          if (sendFile(res, path.join(artifactsDir, "pocket-lua.wasm"), "application/wasm")) return;
        }
        if (url === "/artifacts/pocket-codecraft-sdk.json") {
          if (sendFile(res, path.join(artifactsDir, "pocket-codecraft-sdk.json"), "application/json")) return;
        }
        if (url.startsWith("/artifacts/pocket-apps/")) {
          const rel = url.slice("/artifacts/pocket-apps/".length);
          const candidate = path.resolve(artifactsDir, "pocket-apps", rel);
          if (candidate.startsWith(path.join(artifactsDir, "pocket-apps"))) {
            const ct = rel.endsWith(".json") ? "application/json" : "application/octet-stream";
            if (sendFile(res, candidate, ct)) return;
          }
        }
        if (url.startsWith("/artifacts/apps/")) {
          const rel = url.slice("/artifacts/apps/".length);
          const candidate = path.resolve(artifactsDir, "apps", rel);
          if (candidate.startsWith(path.join(artifactsDir, "apps"))) {
            const ct = rel.endsWith(".json")
              ? "application/json"
              : rel.endsWith(".wasm")
                ? "application/wasm"
                : rel.endsWith(".png")
                  ? "image/png"
                  : rel.endsWith(".jpg") || rel.endsWith(".jpeg")
                    ? "image/jpeg"
                    : rel.endsWith(".webp")
                      ? "image/webp"
                      : "application/octet-stream";
            if (sendFile(res, candidate, ct)) return;
          }
        }
        if (url.startsWith("/artifacts/fonts/")) {
          const rel = url.slice("/artifacts/fonts/".length);
          const candidate = path.resolve(artifactsDir, "fonts", rel);
          if (candidate.startsWith(path.join(artifactsDir, "fonts"))) {
            const ct = rel.endsWith(".json")
              ? "application/json"
              : rel.endsWith(".ttf")
                ? "font/ttf"
                : "application/octet-stream";
            if (sendFile(res, candidate, ct)) return;
          }
        }
        if (url.startsWith("/artifacts/wamrc/")) {
          const rel = url.slice("/artifacts/wamrc/".length);
          const candidate = path.resolve(artifactsDir, "wamrc", rel);
          if (candidate.startsWith(path.join(artifactsDir, "wamrc"))) {
            const ct = rel.endsWith(".wasm")
              ? "application/wasm"
              : rel.endsWith(".mjs") || rel.endsWith(".js")
                ? "application/javascript; charset=utf-8"
                : rel.endsWith(".json")
                  ? "application/json"
                  : "application/octet-stream";
            if (sendFile(res, candidate, ct)) return;
          }
        }
        next();
      });
    },
    closeBundle() {
      const distArtifacts = path.resolve(__dirname, "dist", "artifacts");
      fs.mkdirSync(distArtifacts, { recursive: true });
      const coreSrc = path.join(artifactsDir, "micropixel-core.wasm");
      if (fs.existsSync(coreSrc)) {
        fs.copyFileSync(coreSrc, path.join(distArtifacts, "micropixel-core.wasm"));
      }
      const sysuiSrc = path.join(artifactsDir, "micropixel-sysui.wasm");
      if (fs.existsSync(sysuiSrc)) {
        fs.copyFileSync(sysuiSrc, path.join(distArtifacts, "micropixel-sysui.wasm"));
      }
      const pocketLuaSrc = path.join(artifactsDir, "pocket-lua.wasm");
      if (fs.existsSync(pocketLuaSrc)) {
        fs.copyFileSync(pocketLuaSrc, path.join(distArtifacts, "pocket-lua.wasm"));
      }
      const pocketSdkSrc = path.join(artifactsDir, "pocket-codecraft-sdk.json");
      if (fs.existsSync(pocketSdkSrc)) {
        fs.copyFileSync(pocketSdkSrc, path.join(distArtifacts, "pocket-codecraft-sdk.json"));
      }
      const pocketAppsSrc = path.join(artifactsDir, "pocket-apps");
      if (fs.existsSync(pocketAppsSrc)) {
        fs.cpSync(pocketAppsSrc, path.join(distArtifacts, "pocket-apps"), { recursive: true });
      }
      const appsSrc = path.join(artifactsDir, "apps");
      if (fs.existsSync(appsSrc)) {
        fs.cpSync(appsSrc, path.join(distArtifacts, "apps"), { recursive: true });
      }
      const fontsSrc = path.join(artifactsDir, "fonts");
      if (fs.existsSync(fontsSrc)) {
        fs.cpSync(fontsSrc, path.join(distArtifacts, "fonts"), { recursive: true });
      }
      const wamrcSrc = path.join(artifactsDir, "wamrc");
      if (fs.existsSync(wamrcSrc) && process.env.VITE_OMIT_LOCAL_WAMRC !== "1") {
        fs.cpSync(wamrcSrc, path.join(distArtifacts, "wamrc"), { recursive: true });
      }
    },
  };
}

const isolationHeaders = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
  "Cross-Origin-Resource-Policy": "same-origin",
};

export default defineConfig({
  base: "./",
  server: {
    headers: isolationHeaders,
  },
  preview: {
    headers: isolationHeaders,
  },
  worker: {
    format: "es",
  },
  plugins: [micropixelArtifactsPlugin()],
});
