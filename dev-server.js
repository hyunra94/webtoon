// 로컬에서 화면 보기: node dev-server.js → http://localhost:4199
// 서버는 ../apk-hub 에서: npx wrangler dev --var APP_PASSWORD:test --var DEV_ORIGIN:http://localhost:4199
const http = require("http"), fs = require("fs"), path = require("path");
const T = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json" };
http.createServer((q, r) => {
  const f = path.join(__dirname, path.normalize(new URL(q.url, "http://x").pathname).replace(/[\\/]$/, "/index.html"));
  if (!f.startsWith(__dirname + path.sep)) return r.writeHead(403).end();
  fs.readFile(f, (e, b) => (e ? r.writeHead(404).end() : r.writeHead(200, { "Content-Type": (T[path.extname(f)] || "application/octet-stream") + "; charset=utf-8", "Cache-Control": "no-store" }).end(b)));
}).listen(4199, "localhost");
