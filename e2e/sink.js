// A small Splunk HEC receiver. It runs inside the Cribl container and keeps every event in one file.
const { appendFileSync, existsSync, readFileSync } = require("fs");
const { createServer } = require("http");
const { gunzipSync } = require("zlib");

const FILE = "/tmp/hec.ndjson";

createServer((req, res) => {
  const parts = [];
  req.on("data", (part) => parts.push(part));
  req.on("end", () => {
    if (req.method === "GET") return res.end(existsSync(FILE) ? readFileSync(FILE) : "");
    let body = Buffer.concat(parts);
    if (req.headers["content-encoding"] === "gzip") body = gunzipSync(body);
    // HEC sends JSON objects back to back. Put one on each line.
    if (body.length) appendFileSync(FILE, body.toString().replace(/\}\s*\{"/g, '}\n{"') + "\n");
    res.setHeader("content-type", "application/json");
    res.end('{"text":"Success","code":0}');
  });
}).listen(18088);
