"use strict";
/*
 * An!kotoTv shared episode server.
 * - Episode list: MongoDB Atlas (MONGO_URI). Bina MONGO_URI ke in-memory (sirf local test).
 * - Video file: Cloudinary free (app seedha Cloudinary par upload karta hai,
 *   ye server sirf signature deta hai). Bina Cloudinary ke local-disk mode (sirf local test,
 *   Render free par disk mit jati hai isliye production me Cloudinary zaroori hai).
 * - Upload/delete sirf admin code (x-admin-code header) se. Dekhna sab ke liye khula.
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");

const PORT = process.env.PORT || 10000;
const ADMIN_CODE = process.env.ADMIN_CODE || "";
const MONGO_URI = process.env.MONGO_URI || "";
const CLD_NAME = process.env.CLOUDINARY_CLOUD_NAME || "";
const CLD_KEY = process.env.CLOUDINARY_API_KEY || "";
const CLD_SECRET = process.env.CLOUDINARY_API_SECRET || "";
const cloudinaryOn = !!(CLD_NAME && CLD_KEY && CLD_SECRET);
const REDIS_URL = process.env.REDIS_URL || "";
const CACHE_TTL_MS = 60 * 1000; // episode list cache: 60 second
const UPLOAD_DIR = path.join(__dirname, "uploads");
const MAX_LINK_LEN = 2048;

/* ---------------- storage (episodes metadata) ---------------- */
let memoryEpisodes = [];
let mongoColl = null;
let mongoError = null;

async function initMongo() {
  if (!MONGO_URI) return;
  try {
    const { MongoClient } = require("mongodb");
    const client = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 10000 });
    await client.connect();
    mongoColl = client.db("ankototv").collection("episodes");
    await mongoColl.createIndex({ createdAt: -1 });
    console.log("MongoDB connected");
  } catch (e) {
    mongoError = String(e && e.message || e);
    console.error("MongoDB connect fail:", mongoError);
  }
}

function cleanEpisode(e) {
  return {
    id: String(e._id || e.id),
    animeId: String(e.animeId || "custom"),
    animeTitle: String(e.animeTitle || ""),
    name: String(e.name || "Episode"),
    kind: e.kind || "video", // video | direct | telegram
    url: String(e.url || ""),
    publicId: e.publicId || null,
    size: e.size || 0,
    createdAt: e.createdAt || 0
  };
}

/* v15 pagination: ek hi Mongo query ($facet) me page + total —
   count ke liye alag query (N+1 jaisa extra round-trip) nahi. */
async function listEpisodesPage(animeId, limit, offset) {
  const q = animeId ? { animeId: String(animeId) } : {};
  if (mongoColl) {
    const [facet] = await mongoColl.aggregate([
      { $match: q },
      { $sort: { createdAt: -1 } },
      { $facet: {
          page: [{ $skip: offset }, { $limit: limit }],
          total: [{ $count: "n" }]
        } }
    ]).toArray();
    const total = facet && facet.total[0] ? facet.total[0].n : 0;
    return { episodes: (facet ? facet.page : []).map(cleanEpisode), total };
  }
  const all = memoryEpisodes
    .filter(e => !animeId || String(e.animeId) === String(animeId))
    .slice().sort((a, b) => b.createdAt - a.createdAt);
  return { episodes: all.slice(offset, offset + limit).map(cleanEpisode), total: all.length };
}
function pageParams(url) {
  let limit = parseInt(url.searchParams.get("limit"), 10);
  if (!Number.isFinite(limit) || limit < 1) limit = 50;   // default: purani app bhi chalegi
  if (limit > 100) limit = 100;                            // cap: sab ek saath nahi
  let offset = parseInt(url.searchParams.get("offset"), 10);
  if (!Number.isFinite(offset) || offset < 0) offset = 0;
  return { limit, offset };
}

async function addEpisode(ep) {
  ep.createdAt = Date.now();
  if (mongoColl) {
    const r = await mongoColl.insertOne(ep);
    ep._id = r.insertedId;
  } else {
    ep.id = "e" + Date.now() + Math.floor(Math.random() * 1e6);
    memoryEpisodes.push(ep);
  }
  return cleanEpisode(ep);
}

async function deleteEpisode(id) {
  if (mongoColl) {
    const { ObjectId } = require("mongodb");
    let oid;
    try { oid = new ObjectId(id); } catch (e) { return null; }
    const doc = await mongoColl.findOne({ _id: oid });
    if (!doc) return null;
    await mongoColl.deleteOne({ _id: oid });
    return cleanEpisode(doc);
  }
  const i = memoryEpisodes.findIndex(e => e.id === id);
  if (i < 0) return null;
  return cleanEpisode(memoryEpisodes.splice(i, 1)[0]);
}

/* ---------------- cache (Redis ya memory) ----------------
 * REDIS_URL set ho to Redis (Upstash free rediss:// bhi chalega),
 * warna in-memory cache — dono ka TTL 60s, bina signup ke bhi fast.
 * Redis band/galat ho to server kabhi rukega nahi: memory/Mongo fallback.
 */
const memoryCache = new Map(); // key -> { value, expiresAt }
let redisClient = null;
let redisReady = false;

function initRedis() {
  if (!REDIS_URL) return;
  try {
    const Redis = require("ioredis");
    redisClient = new Redis(REDIS_URL, {
      lazyConnect: true,
      connectTimeout: 3000,
      commandTimeout: 1000,
      maxRetriesPerRequest: 1,
      retryStrategy: (times) => (times > 3 ? null : Math.min(times * 500, 2000)),
      enableOfflineQueue: false
    });
    redisClient.on("ready", () => { redisReady = true; console.log("Redis connected"); });
    redisClient.on("error", (e) => { redisReady = false; console.error("Redis error (fallback chalega):", e.message); });
    redisClient.on("end", () => { redisReady = false; });
    redisClient.connect().catch(() => { redisReady = false; });
  } catch (e) {
    console.error("Redis init fail (memory cache chalega):", e.message);
    redisClient = null;
  }
}
function cacheMode() { return (redisClient && redisReady) ? "redis" : "memory"; }
function withTimeout(promise, ms) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error("cache timeout")), ms))
  ]);
}
async function cacheGet(key) {
  if (redisClient && redisReady) {
    try {
      const raw = await withTimeout(redisClient.get(key), 800);
      if (raw) return JSON.parse(raw);
    } catch (e) { /* memory fallback */ }
  }
  const hit = memoryCache.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.value;
  if (hit) memoryCache.delete(key);
  return null;
}
async function cacheSet(key, value) {
  memoryCache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
  if (redisClient && redisReady) {
    try { await withTimeout(redisClient.set(key, JSON.stringify(value), "PX", CACHE_TTL_MS), 800); }
    catch (e) { /* memory me hai hi */ }
  }
}
async function cacheInvalidateEpisodes() {
  for (const key of [...memoryCache.keys()]) {
    if (key.startsWith("ankototv:episodes:")) memoryCache.delete(key);
  }
  if (redisClient && redisReady) {
    try {
      const keys = await withTimeout(redisClient.keys("ankototv:episodes:*"), 800);
      if (keys.length) await withTimeout(redisClient.del(...keys), 800);
    } catch (e) { /* TTL 60s me khud saaf ho jayega */ }
  }
}

/* ---------------- helpers ---------------- */
/* v16 Brotli/gzip compression (sirf JSON responses ke liye).
   Accept-Encoding: br -> Brotli (quality 5), warna gzip, warna identity.
   Chhoti body (<256 B) ya compression se badi ho jaye to identity hi bhejo.
   Video file streaming (/files/) isse bilkul alag hai — range responses
   kabhi compress nahi hote. */
const COMPRESS_MIN_BYTES = 256;
function acceptedEncoding(req) {
  const ae = String((req && req.headers && req.headers["accept-encoding"]) || "").toLowerCase();
  const ok = (name) => {
    const m = new RegExp("(?:^|,)\\s*" + name + "\\s*(?:;\\s*q=([0-9.]+))?").exec(ae);
    return !!m && (m[1] === undefined || parseFloat(m[1]) > 0);
  };
  if (ok("br")) return "br";
  if (ok("gzip")) return "gzip";
  return null;
}
function send(req, res, code, obj, extraHeaders) {
  let body = Buffer.from(JSON.stringify(obj), "utf8");
  const headers = Object.assign({
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "Content-Type, x-admin-code",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Vary": "Accept-Encoding"
  }, extraHeaders || {});
  const enc = body.length >= COMPRESS_MIN_BYTES ? acceptedEncoding(req) : null;
  if (enc) {
    try {
      const packed = enc === "br"
        ? zlib.brotliCompressSync(body, { params: {
            [zlib.constants.BROTLI_PARAM_QUALITY]: 5,
            [zlib.constants.BROTLI_PARAM_SIZE_HINT]: body.length } })
        : zlib.gzipSync(body, { level: 6 });
      if (packed.length < body.length) {
        body = packed;
        headers["Content-Encoding"] = enc;
      }
    } catch (e) { /* compression fail ho to identity hi sahi */ }
  }
  headers["Content-Length"] = body.length;
  res.writeHead(code, headers);
  res.end(body);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []; let total = 0;
    req.on("data", c => {
      total += c.length;
      if (limit && total > limit) { reject(new Error("body too large")); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
async function readJSON(req) {
  const buf = await readBody(req, 1024 * 1024);
  if (!buf.length) return {};
  return JSON.parse(buf.toString("utf8"));
}
function isAdmin(req) {
  if (!ADMIN_CODE) return false;
  const given = String(req.headers["x-admin-code"] || "");
  const a = Buffer.from(given), b = Buffer.from(ADMIN_CODE);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function requireAdmin(req, res) {
  if (!ADMIN_CODE) { send(req, res, 503, { error: "Server par ADMIN_CODE set nahi hai" }); return false; }
  if (!isAdmin(req)) { send(req, res, 401, { error: "Admin code galat hai" }); return false; }
  return true;
}
function cloudinarySign(params) {
  const toSign = Object.keys(params).sort()
    .map(k => k + "=" + params[k]).join("&") + CLD_SECRET;
  return crypto.createHash("sha1").update(toSign).digest("hex");
}
async function cloudinaryDestroy(publicId) {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = cloudinarySign({ public_id: publicId, timestamp });
  const form = new URLSearchParams({
    public_id: publicId, timestamp: String(timestamp),
    api_key: CLD_KEY, signature
  });
  const r = await fetch(
    "https://api.cloudinary.com/v1_1/" + CLD_NAME + "/video/destroy",
    { method: "POST", body: form });
  return r.json().catch(() => ({}));
}

/* ---------------- server ---------------- */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const p = url.pathname;
  try {
    if (req.method === "OPTIONS") return send(req, res, 200, { ok: true });

    if (req.method === "GET" && p === "/") {
      return send(req, res, 200, {
        ok: true, app: "An!kotoTv server",
        db: mongoColl ? "mongodb" : (MONGO_URI ? "mongodb-error" : "memory-test-mode"),
        mongoError: mongoError || undefined,
        videoStorage: cloudinaryOn ? "cloudinary" : "local-test-mode",
        cache: cacheMode(),
        adminConfigured: !!ADMIN_CODE
      });
    }

    if (req.method === "GET" && p === "/api/episodes") {
      const animeId = url.searchParams.get("animeId");
      const { limit, offset } = pageParams(url);
      // Har page ka alag cache key; upload/delete par saare page saaf
      // (cacheInvalidateEpisodes prefix se sab hata deta hai).
      const cacheKey = "ankototv:episodes:" + (animeId ? String(animeId) : "all") +
        ":" + limit + ":" + offset;
      const cached = await cacheGet(cacheKey);
      if (cached) return send(req, res, 200, cached, { "X-Cache": "HIT" });
      const { episodes, total } = await listEpisodesPage(animeId, limit, offset);
      const body = { episodes, total, limit, offset,
                     hasMore: offset + episodes.length < total };
      // Mongo fail hone par khaali list ko sach maan kar cache mat karo.
      if (!(MONGO_URI && !mongoColl && episodes.length === 0)) {
        await cacheSet(cacheKey, body);
      }
      return send(req, res, 200, body, { "X-Cache": "MISS" });
    }

    // App ko Cloudinary par seedha upload karne ki permission (signature).
    if (req.method === "POST" && p === "/api/sign-upload") {
      if (!requireAdmin(req, res)) return;
      if (!cloudinaryOn) return send(req, res, 200, { mode: "local" });
      const timestamp = Math.floor(Date.now() / 1000);
      const folder = "ankototv";
      const signature = cloudinarySign({ folder, timestamp });
      return send(req, res, 200, {
        mode: "cloudinary", cloudName: CLD_NAME, apiKey: CLD_KEY,
        timestamp, folder, signature
      });
    }

    // Local test mode: raw file body. Production (Render) me Cloudinary use hota hai.
    if (req.method === "PUT" && p === "/api/local-upload") {
      if (!requireAdmin(req, res)) return;
      if (cloudinaryOn) return send(req, res, 400, { error: "Cloudinary mode on hai" });
      const name = (url.searchParams.get("name") || "video.mp4")
        .replace(/[^A-Za-z0-9._-]/g, "_").slice(-80);
      fs.mkdirSync(UPLOAD_DIR, { recursive: true });
      const file = Date.now() + "_" + name;
      const buf = await readBody(req, 512 * 1024 * 1024);
      fs.writeFileSync(path.join(UPLOAD_DIR, file), buf);
      const host = req.headers.host || ("localhost:" + PORT);
      const proto = req.headers["x-forwarded-proto"] || "http";
      return send(req, res, 200, {
        url: proto + "://" + host + "/files/" + file,
        publicId: "local:" + file, size: buf.length
      });
    }

    if (req.method === "GET" && p.startsWith("/files/")) {
      const file = path.basename(decodeURIComponent(p.slice(7)));
      const fp = path.join(UPLOAD_DIR, file);
      if (!fs.existsSync(fp)) return send(req, res, 404, { error: "file nahi mili" });
      const stat = fs.statSync(fp);
      const type = file.endsWith(".webm") ? "video/webm" : "video/mp4";
      const range = req.headers.range;
      if (range) {
        const m = /bytes=(\d*)-(\d*)/.exec(range);
        const start = m && m[1] ? parseInt(m[1]) : 0;
        const end = m && m[2] ? parseInt(m[2]) : stat.size - 1;
        res.writeHead(206, {
          "Content-Type": type, "Accept-Ranges": "bytes",
          "Content-Range": "bytes " + start + "-" + end + "/" + stat.size,
          "Content-Length": end - start + 1, "Access-Control-Allow-Origin": "*"
        });
        return fs.createReadStream(fp, { start, end }).pipe(res);
      }
      res.writeHead(200, {
        "Content-Type": type, "Content-Length": stat.size,
        "Accept-Ranges": "bytes", "Access-Control-Allow-Origin": "*"
      });
      return fs.createReadStream(fp).pipe(res);
    }

    if (req.method === "POST" && p === "/api/episodes") {
      if (!requireAdmin(req, res)) return;
      const b = await readJSON(req);
      const kind = ["video", "direct", "telegram"].includes(b.kind) ? b.kind : "direct";
      const epUrl = String(b.url || "").trim();
      if (!/^https?:\/\//i.test(epUrl) || epUrl.length > MAX_LINK_LEN) {
        return send(req, res, 400, { error: "Sahi link daalo (https:// se shuru)" });
      }
      if (kind === "telegram" && !/(t\.me|telegram\.me)/i.test(epUrl)) {
        return send(req, res, 400, { error: "Ye Telegram link nahi lag raha" });
      }
      const ep = await addEpisode({
        animeId: String(b.animeId || "custom").slice(0, 64),
        animeTitle: String(b.animeTitle || "").slice(0, 200),
        name: String(b.name || "Episode").slice(0, 200),
        kind, url: epUrl,
        publicId: b.publicId ? String(b.publicId).slice(0, 300) : null,
        size: Number(b.size) || 0
      });
      await cacheInvalidateEpisodes(); // naya episode turant dikhe
      return send(req, res, 201, { episode: ep });
    }

    const del = /^\/api\/episodes\/([A-Za-z0-9_-]+)$/.exec(p);
    if (req.method === "DELETE" && del) {
      if (!requireAdmin(req, res)) return;
      const ep = await deleteEpisode(del[1]);
      if (!ep) return send(req, res, 404, { error: "Episode nahi mila" });
      if (ep.publicId && cloudinaryOn && !ep.publicId.startsWith("local:")) {
        cloudinaryDestroy(ep.publicId).catch(() => {});
      }
      if (ep.publicId && ep.publicId.startsWith("local:")) {
        try { fs.unlinkSync(path.join(UPLOAD_DIR, path.basename(ep.publicId.slice(6)))); } catch (e) {}
      }
      await cacheInvalidateEpisodes(); // delete turant dikhe
      return send(req, res, 200, { ok: true, deleted: ep.id });
    }

    return send(req, res, 404, { error: "Rasta nahi mila" });
  } catch (e) {
    console.error(e);
    return send(req, res, 500, { error: "Server problem: " + (e.message || e) });
  }
});

initRedis();
initMongo().then(() => {
  server.listen(PORT, () => {
    console.log("An!kotoTv server port " + PORT +
      " | db=" + (mongoColl ? "mongodb" : "memory") +
      " | video=" + (cloudinaryOn ? "cloudinary" : "local"));
  });
});
