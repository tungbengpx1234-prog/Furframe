import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { handleApi } from "./api.ts";

const root = resolve("dist");
const port = Number(process.env.PORT || 4173);
const host = "0.0.0.0";

const types: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".wasm": "application/wasm",
  ".onnx": "application/octet-stream",
  ".webmanifest": "application/manifest+json",
  ".ico": "image/x-icon",
};

function isolation(headers: Headers, pathname: string) {
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "credentialless");
  headers.set("Origin-Agent-Cluster", "?1");
  if (pathname.startsWith("/models/") || pathname.startsWith("/ort/")) {
    headers.set("cache-control", "public, max-age=31536000, immutable");
  }
}

function fileFor(pathname: string): string | null {
  const decoded = decodeURIComponent(pathname);
  const cleaned = normalize(decoded).replace(/^(\.\.(\/|\\|$))+/, "");
  const full = resolve(join(root, cleaned));
  if (full !== root && !full.startsWith(root + sep)) return null;
  return full;
}

function sendFile(pathname: string, file: string): Response {
  const stat = statSync(file);
  const headers = new Headers();
  isolation(headers, pathname);
  headers.set("content-type", types[extname(file)] || "application/octet-stream");
  headers.set("content-length", String(stat.size));
  const body = Readable.toWeb(createReadStream(file)) as ReadableStream;
  return new Response(body, { status: 200, headers });
}

async function handle(request: Request): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname.startsWith("/api/")) return handleApi(request);
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Not found.", { status: 404 });
  }
  let pathname = url.pathname;
  if (pathname.endsWith("/")) pathname += "index.html";
  const full = fileFor(pathname);
  if (full && existsSync(full) && statSync(full).isFile()) {
    if (request.method === "HEAD") {
      const headers = new Headers();
      isolation(headers, pathname);
      headers.set("content-type", types[extname(full)] || "application/octet-stream");
      headers.set("content-length", String(statSync(full).size));
      return new Response(null, { status: 200, headers });
    }
    return sendFile(pathname, full);
  }
  if (!pathname.includes(".")) {
    const index = join(root, "index.html");
    if (existsSync(index)) return sendFile("/", index);
  }
  return new Response("Not found.", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
}

const server = createServer(async (req, res) => {
  try {
    const hostHeader = req.headers.host || `127.0.0.1:${port}`;
    const chunks: Buffer[] = [];
    if (req.method !== "GET" && req.method !== "HEAD") {
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const request = new Request(`http://${hostHeader}${req.url || "/"}`, {
      method: req.method,
      headers: req.headers as HeadersInit,
      body: chunks.length ? Buffer.concat(chunks) : undefined,
      duplex: "half",
    } as RequestInit);
    const response = await handle(request);
    res.statusCode = response.status;
    response.headers.forEach((value, key) => {
      if (key === "transfer-encoding") return;
      res.setHeader(key, value);
    });
    if (!response.body) {
      res.end();
      return;
    }
    const reader = response.body.getReader();
    while (true) {
      const part = await reader.read();
      if (part.done) break;
      res.write(part.value);
    }
    res.end();
  } catch (error) {
    res.statusCode = 500;
    res.setHeader("content-type", "text/plain; charset=utf-8");
    res.end(error instanceof Error ? error.message : "Server error");
  }
});

server.listen(port, host, () => {
  console.log(`FurFrame listening on http://${host}:${port}`);
});
