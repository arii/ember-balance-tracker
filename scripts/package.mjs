// Repeatable release package: a clean copy of exactly what ships as the
// unpacked extension (manifest + src + NOTICE), plus a sha256 file manifest.
// Usage: npm run package   (output: dist/ember-balance-tracker-<version>/)
// Rollback is a previous versioned directory: keep it, Load unpacked on it.
import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(await readFile(join(root, "manifest.json"), "utf8"));
const out = join(root, "dist", `ember-balance-tracker-${manifest.version}`);

const sha256 = async (p) => createHash("sha256").update(await readFile(p)).digest("hex");
const files = ["manifest.json", "NOTICE"];
for (const d of ["src"]) {
  const walk = async (dir) => {
    for (const e of await readdir(join(root, dir), { withFileTypes: true })) {
      const rel = join(dir, e.name);
      if (e.isDirectory()) await walk(rel);
      else files.push(rel);
    }
  };
  await walk(d);
}

let exists = false;
try { await readdir(out); exists = true; } catch {}
if (exists) {
  console.error(`refusing to overwrite ${out}: bump manifest version first (rollback keeps old dirs)`);
  process.exit(2);
}
await mkdir(join(out, "src"), { recursive: true });
for (const f of files) {
  await mkdir(join(out, dirname(f)), { recursive: true });
  await cp(join(root, f), join(out, f));
}
const lines = [];
for (const f of files.sort()) lines.push(`${await sha256(join(out, f))}  ${f}`);
await writeFile(join(out, "FILES.sha256"), lines.join("\n") + "\n");
console.log(`packaged ${files.length} files to ${out}`);
console.log(`install: chrome://extensions > Developer mode > Load unpacked > ${out}`);
