// Tiny static server for the demo fixtures and web-first dashboard (content scripts can't run on file://).
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, extname, join, resolve } from "node:path";

const root = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(root, "..");
const port = process.env.PORT ? Number(process.env.PORT) : 8797;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

function resolveRequestFile(reqPath) {
  let baseDir = root;
  let rel = reqPath;
  if (reqPath === "/") {
    rel = "index.html";
  } else if (reqPath === "/web/") {
    baseDir = join(repoRoot, "web");
    rel = "index.html";
  } else if (reqPath.startsWith("/web/")) {
    baseDir = join(repoRoot, "web");
    rel = reqPath.slice(5);
  } else if (reqPath.startsWith("/src/")) {
    baseDir = join(repoRoot, "src");
    rel = reqPath.slice(5);
  } else if (reqPath.startsWith("/demo/")) {
    baseDir = root;
    rel = reqPath.slice(6);
  } else if (reqPath.startsWith("/ext/")) {
    // /ext/* serves repo files so the demo can load the real content script + lib as modules
    baseDir = repoRoot;
    rel = reqPath.slice(5);
  } else {
    rel = reqPath.replace(/^\/+/, "");
  }
  const full = resolve(baseDir, rel);
  if (full !== baseDir && !full.startsWith(baseDir + "/")) return null;
  return full;
}

createServer(async (req, res) => {
  try {
    const reqPath = decodeURIComponent((req.url || "/").split("?")[0]);
    if (reqPath === "/web") {
      res.writeHead(302, { location: "/web/" });
      res.end();
      return;
    }
    const filePath = resolveRequestFile(reqPath);
    if (!filePath) {
      res.writeHead(403);
      res.end("forbidden");
      return;
    }
    const body = await readFile(filePath);
    const contentType = MIME[extname(filePath).toLowerCase()] || "application/octet-stream";
    res.writeHead(200, { "content-type": contentType });
    res.end(body);
  } catch {
    res.writeHead(404);
    res.end("not found");
  }
}).listen(port, () => console.log(`demo on http://127.0.0.1:${port}`));
