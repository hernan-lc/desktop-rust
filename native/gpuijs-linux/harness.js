import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../..");
const dist = path.join(root, "out/vite-dist");
const gpuijsRepo = process.env.GPUIJS_REPO ?? path.resolve(root, "../gpuijs");
const moduleAt = (...parts) => pathToFileURL(path.join(...parts)).href;
const html = readFileSync(path.join(dist, "index.html"), "utf8");
const entry = html.match(/<script[^>]+src="\.\/(assets\/[^"]+\.js)"/)?.[1];
const css = html.match(/<link[^>]+href="\.\/(assets\/[^"]+\.css)"/)?.[1];
if (!entry || !existsSync(path.join(dist, entry))) throw new Error(`renderer entry not found in ${dist}`);
if (css) process.env.GPUIJS_CSS ??= path.join(dist, css);
process.env.GPUIJS_PUBLIC ??= dist;
process.env.GPUIJS_APP_NAME ??= "GitHub Desktop";

await import(moduleAt(gpuijsRepo, "js/src/env.js"));
if (process.env.GPUIJS_DEBUG_LISTENERS) {
  const add = document.addEventListener.bind(document);
  document.addEventListener = (type, listener, options) => {
    console.log("[harness] document listener", type, options);
    return add(type, listener, options);
  };
}
await import("fake-indexeddb/auto");
const { Window } = await import(moduleAt(gpuijsRepo, "js/src/index.js"));

location.href = `http://127.0.0.1:9418/#token=${process.env.GPUIJS_DESKTOP_TOKEN ?? ""}`;
new Window({ width: 1180, height: 760, title: "GitHub Desktop (gpuijs native)" });

process.on("uncaughtException", (error) => console.error("[harness] uncaught", error));
process.on("unhandledRejection", (error) => console.error("[harness] unhandled", error));
if (process.env.GPUIJS_DEBUG_EVENTS) {
  for (const type of ["input", "change"]) {
    document.addEventListener(type, (event) => console.log("[harness]", type, event.target?.type, JSON.stringify(event.target?.value), Object.keys(event.target ?? {}).filter((k) => k.startsWith("__react")).map((k) => `${k}:${typeof event.target[k]?.onChange}`)), true);
  }
}

const container = document.createElement("div");
container.id = "desktop-app-container";
document.body.appendChild(container);

await import(moduleAt(dist, entry));
