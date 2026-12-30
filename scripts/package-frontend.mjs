import {
  readFileSync,
  writeFileSync,
  copyFileSync,
  readdirSync,
} from "node:fs";
import { build } from "vite";
import { join } from "node:path";
const backend = "host-migration-backup-2026-05-14/backend";
const dir = join(backend, "public");
await build();
const html = readFileSync("dist/index.html", "utf8");
if (!html.includes('type="module"') || !html.includes("/assets/index-"))
  throw Error("Missing entry point");
const template = readFileSync(join(dir, "index.html"), "utf8");
const scripts = html
  .split("\n")
  .filter(
    (s) =>
      s.includes('type="module"') ||
      s.includes('rel="modulepreload"') ||
      (s.includes('rel="stylesheet"') && s.includes("/assets/")),
  );
const kept = template
  .split("\n")
  .filter(
    (s) =>
      !s.includes('type="module"') &&
      !s.includes('rel="modulepreload"') &&
      !(s.includes('rel="stylesheet"') && s.includes("/assets/")),
  );
for (const file of readdirSync("dist/assets"))
  copyFileSync(join("dist/assets", file), join(dir, "assets", file));
writeFileSync(
  join(dir, "index.html"),
  kept.join("\n").replace("</head>", scripts.join("\n") + "\n</head>"),
);
