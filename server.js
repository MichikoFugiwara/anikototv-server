"use strict";
/*
 * An!kotoTv shared episode server.
 * - Episode list: MongoDB Atlas (MONGO_URI). Bina MONGO_URI ke in-memory (sirf local test).
 * - Video file: Cloudinary free (app seedha Cloudinary par upload karta hai,
 *   ye server sirf signature deta hai). Bina Cloudinary ke local-disk mode (sirf local test,
 *   Render free par disk mit jati hai isliye production me Cloudinary zaroori hai).
 * - Upload/delete sirf admin code (x-admin-code header) se. Dekhna sab ke liye khula.
 * v19 security: koi SQL nahi (MongoDB/NoSQL), koi user password/login nahi.
 *   Admin/uploader code Argon2id hash se verify hota hai (ADMIN_CODE_HASH /
 *   UPLOADER_CODE_HASH preferred; purana ADMIN_CODE/UPLOADER_CODE startup par
 *   memory me hash ho jata hai, plaintext compare/store nahi hota).
 *   RBAC: viewer=dekhna, uploader=upload (delete nahi), admin=upload+delete.
 *   NoSQL injection rok: $/dot wale key, galat type, object query me kabhi nahi.
 * v20 rate limiting: per-IP fixed window (Redis ho to wahi, warna memory).
 *   reads 300/min, auth role check 10/min, mutations 30/min, video files
 *   600/min; 5 galat code / 10 min par auth 10 min block; Argon2 verify
 *   ek saath max 2 (CPU mehenga hai). 429 + Retry-After + RateLimit headers.
 */
const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");

const PORT = process.env.PORT || 10000;
/* v19: code env se padho, phir process.env se hata do taaki plaintext
   kahin bacha na rahe. Hash initAuth() me banta hai (neeche). */
let ADMIN_CODE_PLAIN = process.env.ADMIN_CODE || "";
let ADMIN_CODE_HASH_ENV = (process.env.ADMIN_CODE_HASH || "").trim();
let UPLOADER_CODE_PLAIN = process.env.UPLOADER_CODE || "";
let UPLOADER_CODE_HASH_ENV = (process.env.UPLOADER_CODE_HASH || "").trim();
delete process.env.ADMIN_CODE;
delete process.env.UPLOADER_CODE;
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
let mongoDb = null;
let mongoError = null;

async function initMongo() {
  if (!MONGO_URI) return;
  try {
    const { MongoClient } = require("mongodb");
    const client = new MongoClient(MONGO_URI, { serverSelectionTimeoutMS: 10000 });
    await client.connect();
    mongoDb = client.db("ankototv");
    mongoColl = mongoDb.collection("episodes");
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
/* ---------- v19 input validation (NoSQL injection rok) ----------
 * User ka bheja object kabhi seedha Mongo query me nahi jata.
 * $ se shuru / dot wale / __proto__ type key har jagah reject.
 * Har field ka type + length alag se check hota hai. */
function hasBadKeys(v, depth) {
  if (depth > 6) return true;
  if (Array.isArray(v)) return v.some(x => hasBadKeys(x, depth + 1));
  if (v && typeof v === "object") {
    for (const k of Object.keys(v)) {
      if (k.startsWith("$") || k.includes(".") || k.includes("\0") ||
          k === "__proto__" || k === "constructor" || k === "prototype") return true;
      if (hasBadKeys(v[k], depth + 1)) return true;
    }
  }
  return false;
}
function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v) &&
    Object.getPrototypeOf(v) === Object.prototype;
}
/* Query string ke key bhi saaf rakho: animeId[$ne] jaisi chaal reject. */
function queryKeysOk(url) {
  const seen = new Set();
  for (const k of url.searchParams.keys()) {
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(k)) return false;
    if (seen.has(k)) return false; // duplicate param bhi nahi
    seen.add(k);
  }
  return true;
}
/* animeId: sirf number (Kitsu id) ya app ka fixed "custom". Object/array kabhi nahi. */
function validAnimeId(v) {
  if (typeof v === "number") return Number.isSafeInteger(v) && v >= 0 ? String(v) : null;
  if (typeof v !== "string") return null;
  if (v === "custom") return "custom";
  return /^\d{1,20}$/.test(v) ? v : null;
}
function pageParams(url) {
  const rawLimit = url.searchParams.get("limit");
  const rawOffset = url.searchParams.get("offset");
  // Strict int: "10abc", "1e3", "-5", {"$gt":..} sab reject (null = galat input)
  if (rawLimit !== null && !/^\d{1,9}$/.test(rawLimit)) return null;
  if (rawOffset !== null && !/^\d{1,9}$/.test(rawOffset)) return null;
  let limit = rawLimit === null ? 50 : parseInt(rawLimit, 10);
  if (limit < 1) limit = 50;          // default: purani app bhi chalegi
  if (limit > 100) limit = 100;       // cap: sab ek saath nahi
  let offset = rawOffset === null ? 0 : parseInt(rawOffset, 10);
  if (offset > 1000000) offset = 1000000;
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


/* ---------------- v20 rate limiting (bots rok) ----------------
 * Per-IP fixed window. Redis ready ho to counter Redis me (restart par bhi
 * bacha rehta hai, free Upstash par har request 1 chhoti command), warna
 * in-memory. IP seedha store/log nahi hota — sirf uska chhota hash key me.
 * Limits env se badal sakte hain (test ke liye bhi): RL_READ_PER_MIN,
 * RL_AUTH_PER_MIN, RL_MUTATE_PER_MIN, RL_FILES_PER_MIN.
 * Dhyaan: ek hi ghar/office/NAT ke peeche kai log ek IP share karte hain,
 * isliye read limit jaan-bujh kar generous (300/min) rakhi hai. */
function rlLimit(name, def) {
  const n = parseInt(process.env[name] || "", 10);
  return Number.isFinite(n) && n > 0 ? n : def;
}
const RL = {
  read:   { limit: rlLimit("RL_READ_PER_MIN", 300),   windowMs: 60 * 1000 },
  auth:   { limit: rlLimit("RL_AUTH_PER_MIN", 10),    windowMs: 60 * 1000 },
  mutate: { limit: rlLimit("RL_MUTATE_PER_MIN", 30),  windowMs: 60 * 1000 },
  files:  { limit: rlLimit("RL_FILES_PER_MIN", 600),  windowMs: 60 * 1000 }
};
const AUTH_FAIL_MAX = rlLimit("RL_AUTH_FAIL_MAX", 5);        // galat code
const AUTH_FAIL_WINDOW_MS = 10 * 60 * 1000;                  // 10 minute me
const rlMemory = new Map(); // key -> { count, resetAt }
function clientIp(req) {
  /* Render proxy ke peeche asli IP X-Forwarded-For ke pehle hop me aata hai.
     Sirf valid IP shape hi lo; warna socket address. (Server seedha expose
     ho to XFF spoof ho sakta hai — Render par proxy hi ekmatra rasta hai.) */
  const xff = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(xff) || /^[0-9a-fA-F:]{2,45}$/.test(xff)) return xff;
  return String((req.socket && req.socket.remoteAddress) || "unknown");
}
function rlKey(bucket, ip, windowMs) {
  const win = Math.floor(Date.now() / windowMs);
  const h = crypto.createHash("sha256").update(ip).digest("hex").slice(0, 16);
  return "ankototv:rl:" + bucket + ":" + h + ":" + win;
}
const RL_LUA = "local c=redis.call('INCR',KEYS[1]) " +
  "if c==1 then redis.call('PEXPIRE',KEYS[1],ARGV[1]) end " +
  "return {c, redis.call('PTTL',KEYS[1])}";
async function rlHit(bucket, ip, limit, windowMs) {
  const key = rlKey(bucket, ip, windowMs);
  const resetAt = (Math.floor(Date.now() / windowMs) + 1) * windowMs;
  let count = null, ttlMs = resetAt - Date.now();
  if (redisClient && redisReady) {
    try {
      const r = await withTimeout(redisClient.eval(RL_LUA, 1, key, windowMs), 800);
      count = Number(r[0]); if (Number(r[1]) > 0) ttlMs = Number(r[1]);
    } catch (e) { count = null; /* memory fallback */ }
  }
  if (count === null) {
    const now = Date.now();
    let e = rlMemory.get(key);
    if (!e || e.resetAt <= now) { e = { count: 0, resetAt }; rlMemory.set(key, e); }
    e.count++; count = e.count; ttlMs = e.resetAt - now;
    if (rlMemory.size > 10000) { // purane window saaf, memory na phoole
      for (const [k, v] of rlMemory) if (v.resetAt <= now) rlMemory.delete(k);
    }
  }
  return { count, limit, remaining: Math.max(0, limit - count),
           resetSec: Math.max(1, Math.ceil(ttlMs / 1000)),
           allowed: count <= limit };
}
async function rlPeek(bucket, ip, windowMs) {
  const key = rlKey(bucket, ip, windowMs);
  const resetAt = (Math.floor(Date.now() / windowMs) + 1) * windowMs;
  if (redisClient && redisReady) {
    try {
      const r = await withTimeout(redisClient.eval(
        "return {redis.call('GET',KEYS[1]) or '0', redis.call('PTTL',KEYS[1])}", 1, key), 800);
      return { count: Number(r[0]) || 0,
               resetSec: Math.max(1, Math.ceil((Number(r[1]) > 0 ? Number(r[1]) : resetAt - Date.now()) / 1000)) };
    } catch (e) { /* memory fallback */ }
  }
  const e = rlMemory.get(key);
  if (!e || e.resetAt <= Date.now()) return { count: 0, resetSec: Math.ceil((resetAt - Date.now()) / 1000) };
  return { count: e.count, resetSec: Math.max(1, Math.ceil((e.resetAt - Date.now()) / 1000)) };
}
async function rlClear(bucket, ip, windowMs) {
  const key = rlKey(bucket, ip, windowMs);
  rlMemory.delete(key);
  if (redisClient && redisReady) {
    try { await withTimeout(redisClient.del(key), 800); } catch (e) {}
  }
}
function rlHeaders(r) {
  return { "RateLimit-Limit": String(r.limit),
           "RateLimit-Remaining": String(r.remaining),
           "RateLimit-Reset": String(r.resetSec) };
}
function send429(req, res, r) {
  res._rlHeaders = Object.assign(rlHeaders(r), { "Retry-After": String(r.resetSec) });
  return send(req, res, 429, {
    error: "Too many requests, please wait a bit", retryAfter: r.resetSec
  });
}
/* Request ke type ke hisaab se bucket chuno. OPTIONS (CORS preflight) aur
   video range streaming par sakht limit nahi. */
function rlBucketFor(req, p) {
  if (req.method === "OPTIONS") return null;
  if (req.method === "GET" && p.startsWith("/files/")) return "files";
  if (req.method === "POST" && (p === "/api/auth/role" || p === "/api/chat/login" || p === "/api/chat/register")) return "auth";
  if (["POST", "PUT", "DELETE"].includes(req.method)) return "mutate";
  return "read";
}
/* Galat code ki ginti: AUTH_FAIL_MAX galti / 10 min = auth block.
   Sahi code par ginti saaf ho jati hai (asli user phas nahi jata). */
async function authBlocked(req) {
  const peek = await rlPeek("authfail", clientIp(req), AUTH_FAIL_WINDOW_MS);
  return peek.count >= AUTH_FAIL_MAX ? peek : null;
}
async function noteAuthFailure(req) {
  await rlHit("authfail", clientIp(req), AUTH_FAIL_MAX, AUTH_FAIL_WINDOW_MS);
}
async function noteAuthSuccess(req) {
  await rlClear("authfail", clientIp(req), AUTH_FAIL_WINDOW_MS);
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
    "Access-Control-Allow-Headers": "Content-Type, x-admin-code, Authorization",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Vary": "Accept-Encoding"
  }, (res && res._rlHeaders) || {}, extraHeaders || {});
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
/* ---------- v19 Argon2id + RBAC ----------
 * hash-wasm: pure WebAssembly Argon2id, native build nahi chahiye,
 * isliye Render free Node par npm install bina compile ke ho jata hai.
 * Params OWASP ke aas-paas: m=19MiB, t=2, p=1 (free server par halka). */
const ARGON_PARAMS = { parallelism: 1, iterations: 2, memorySize: 19456, hashLength: 32 };
const PHC_RE = /^\$argon2id\$v=19\$m=(\d+),t=(\d+),p=(\d+)\$[A-Za-z0-9+/]+={0,2}\$[A-Za-z0-9+/]+={0,2}$/;
let adminHash = null;     // Argon2id PHC string, ya null (set nahi)
let uploaderHash = null;
function validPhc(h) {
  const m = PHC_RE.exec(String(h || ""));
  if (!m) return false;
  // Env trusted hai, phir bhi absurd params se server hang na ho
  return +m[1] <= 262144 && +m[2] <= 10 && +m[3] <= 8;
}
async function hashCode(code) {
  const { argon2id } = require("hash-wasm");
  return argon2id(Object.assign({}, ARGON_PARAMS, {
    password: code, salt: crypto.randomBytes(16), outputType: "encoded"
  }));
}
async function initAuth() {
  if (ADMIN_CODE_HASH_ENV) {
    if (validPhc(ADMIN_CODE_HASH_ENV)) adminHash = ADMIN_CODE_HASH_ENV;
    else console.error("ADMIN_CODE_HASH is not a valid Argon2id PHC string — admin stays disabled (fail-closed)");
  } else if (ADMIN_CODE_PLAIN) {
    adminHash = await hashCode(ADMIN_CODE_PLAIN); // legacy: startup par hash, plaintext khatam
  }
  if (UPLOADER_CODE_HASH_ENV) {
    if (validPhc(UPLOADER_CODE_HASH_ENV)) uploaderHash = UPLOADER_CODE_HASH_ENV;
    else console.error("UPLOADER_CODE_HASH is not a valid Argon2id PHC string — uploader stays disabled");
  } else if (UPLOADER_CODE_PLAIN) {
    uploaderHash = await hashCode(UPLOADER_CODE_PLAIN);
  }
  ADMIN_CODE_PLAIN = ""; UPLOADER_CODE_PLAIN = "";
  ADMIN_CODE_HASH_ENV = ""; UPLOADER_CODE_HASH_ENV = "";
  console.log("Auth: Argon2id | admin=" + (adminHash ? "set" : "not set") +
    " | uploader=" + (uploaderHash ? "set" : "not set"));
}
async function verifyCode(code, hash) {
  if (!hash || typeof code !== "string" || !code || code.length > 256) return false;
  try {
    const { argon2Verify } = require("hash-wasm");
    return await argon2Verify({ password: code, hash });
  } catch (e) { return false; }
}
/* Role: admin (upload+delete) > uploader (sirf upload) > viewer (sirf dekhna).
   Bina code / galat code = viewer. Code kabhi log/response me nahi jata. */
/* Argon2id verify CPU-mehenga hai (19MiB): ek saath max 2, queue max 8,
   usse zyada par 429 — bot CPU kha kar server band nahi kar sakta. */
let authActive = 0;
const authQueue = [];
function withAuthSlot(fn) {
  return new Promise((resolve, reject) => {
    const run = () => {
      authActive++;
      Promise.resolve().then(fn).then(resolve, reject).finally(() => {
        authActive--;
        const next = authQueue.shift();
        if (next) next();
      });
    };
    if (authActive < 2) run();
    else if (authQueue.length < 8) authQueue.push(run);
    else { const e = new Error("auth busy"); e.rateLimited = true; reject(e); }
  });
}
async function roleForCode(code) {
  if (typeof code !== "string" || !code || code.length > 256) return "viewer";
  return withAuthSlot(async () => {
    if (await verifyCode(code, adminHash)) return "admin";
    if (await verifyCode(code, uploaderHash)) return "uploader";
    return "viewer";
  });
}
function requestCode(req) {
  const h = req.headers["x-admin-code"];
  return typeof h === "string" && h.length <= 256 ? h : "";
}
async function requireRole(req, res, allowed) {
  const configured = allowed.includes("admin") && adminHash ||
    allowed.includes("uploader") && uploaderHash;
  if (!configured) {
    send(req, res, 503, { error: "Admin code is not set on the server" });
    return null;
  }
  const blocked = await authBlocked(req);
  if (blocked) {
    send429(req, res, { limit: AUTH_FAIL_MAX, remaining: 0, resetSec: blocked.resetSec });
    return null;
  }
  let role;
  try { role = await roleForCode(requestCode(req)); }
  catch (e) {
    if (e && e.rateLimited) {
      send429(req, res, { limit: RL.auth.limit, remaining: 0, resetSec: 5 });
      return null;
    }
    throw e;
  }
  if (!allowed.includes(role)) {
    if (role === "viewer") await noteAuthFailure(req);
    send(req, res, role === "viewer" ? 401 : 403,
      { error: role === "viewer" ? "Wrong code" : "This role does not have permission for that" });
    return null;
  }
  await noteAuthSuccess(req);
  return role;
}
function cloudinarySign(params) {
  const toSign = Object.keys(params).sort()
    .map(k => k + "=" + params[k]).join("&") + CLD_SECRET;
  return crypto.createHash("sha1").update(toSign).digest("hex");
}
async function cloudinaryDestroy(publicId, resourceType) {
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = cloudinarySign({ public_id: publicId, timestamp });
  const form = new URLSearchParams({
    public_id: publicId, timestamp: String(timestamp),
    api_key: CLD_KEY, signature
  });
  const r = await fetch(
    "https://api.cloudinary.com/v1_1/" + CLD_NAME + "/" +
    (["image","video","raw"].includes(resourceType) ? resourceType : "video") +
    "/destroy",
    { method: "POST", body: form });
  return r.json().catch(() => ({}));
}

/* v34 chat module (username accounts, DM/group/channel). */
const chatApp = require("./chat")({
  send, readJSON, hasBadKeys, isPlainObject, queryKeysOk,
  hashCode, verifyCode, withAuthSlot, cloudinarySign,
  cloudinaryOn, CLD_NAME, CLD_KEY, cloudinaryDestroy, getDb: () => mongoDb
});

/* ---------------- server ---------------- */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const p = url.pathname;
  try {
    if (req.method === "OPTIONS") return send(req, res, 200, { ok: true });

    // v20 rate limit: har bucket per-IP. Limit cross = 429 + Retry-After.
    const bucket = rlBucketFor(req, p);
    if (bucket) {
      const conf = RL[bucket];
      const r = await rlHit(bucket, clientIp(req), conf.limit, conf.windowMs);
      res._rlHeaders = rlHeaders(r);
      if (!r.allowed) return send429(req, res, r);
    }

    if (req.method === "GET" && p === "/") {
      return send(req, res, 200, {
        ok: true, app: "An!kotoTv server",
        db: mongoColl ? "mongodb" : (MONGO_URI ? "mongodb-error" : "memory-test-mode"),
        mongoError: mongoError || undefined,
        videoStorage: cloudinaryOn ? "cloudinary" : "local-test-mode",
        cache: cacheMode(),
        adminConfigured: !!adminHash,
        uploaderConfigured: !!uploaderHash,
        auth: "argon2id",
        roles: ["viewer", "uploader", "admin"],
        chat: true, version: "37.0", stickers: true, delete: true, profiles: true, ghost: true,
        features: { reactions: true, polls: true, scheduled: true, stories: true, calls: true, gif: true, profile: true, posts: true, gifts: true, autoReply: true, ghostMode: true, messageHistory: true, filters: true, forwardOptions: true, peek: true, emojiStatus: true },
        rateLimit: { read: RL.read.limit, auth: RL.auth.limit,
                     mutate: RL.mutate.limit, perMinute: true }
      });
    }

    if (req.method === "GET" && p === "/api/episodes") {
      if (!queryKeysOk(url)) return send(req, res, 400, { error: "Invalid query" });
      const rawAnimeId = url.searchParams.get("animeId");
      const animeId = rawAnimeId === null ? null : validAnimeId(rawAnimeId);
      if (rawAnimeId !== null && animeId === null)
        return send(req, res, 400, { error: "Invalid animeId" });
      const pp = pageParams(url);
      if (!pp) return send(req, res, 400, { error: "Invalid limit/offset" });
      const { limit, offset } = pp;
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

    // RBAC: code bhejo, role pao. Galat/bina code = viewer. Kuch leak nahi hota.
    if (req.method === "POST" && p === "/api/auth/role") {
      const b = await readJSON(req).catch(() => null);
      if (!isPlainObject(b) || hasBadKeys(b, 0) ||
          Object.keys(b).some(k => k !== "code") ||
          (b.code !== undefined && typeof b.code !== "string"))
        return send(req, res, 400, { error: "Invalid request" });
      const code = b.code || "";
      if (code) {
        const blocked = await authBlocked(req);
        if (blocked) return send429(req, res,
          { limit: AUTH_FAIL_MAX, remaining: 0, resetSec: blocked.resetSec });
      }
      let role;
      try { role = await roleForCode(code); }
      catch (e) {
        if (e && e.rateLimited) return send429(req, res,
          { limit: RL.auth.limit, remaining: 0, resetSec: 5 });
        throw e;
      }
      if (code) {
        if (role === "viewer") await noteAuthFailure(req);
        else await noteAuthSuccess(req);
      }
      return send(req, res, 200, {
        role,
        permissions: { upload: role !== "viewer", delete: role === "admin" }
      });
    }

    // App ko Cloudinary par seedha upload karne ki permission (signature).
    if (req.method === "POST" && p === "/api/sign-upload") {
      if (!await requireRole(req, res, ["admin", "uploader"])) return;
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
      if (!await requireRole(req, res, ["admin", "uploader"])) return;
      if (!queryKeysOk(url)) return send(req, res, 400, { error: "Invalid query" });
      if (cloudinaryOn) return send(req, res, 400, { error: "Cloudinary mode is on" });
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
      if (!fs.existsSync(fp)) return send(req, res, 404, { error: "File not found" });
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
      if (!await requireRole(req, res, ["admin", "uploader"])) return;
      const b = await readJSON(req).catch(() => null);
      const FIELDS = ["animeId", "animeTitle", "name", "kind", "url", "publicId", "size"];
      if (!isPlainObject(b) || hasBadKeys(b, 0) ||
          Object.keys(b).some(k => !FIELDS.includes(k)))
        return send(req, res, 400, { error: "Invalid data" });
      const animeId = b.animeId === undefined ? "custom" : validAnimeId(b.animeId);
      if (animeId === null) return send(req, res, 400, { error: "Invalid animeId" });
      if (b.kind !== undefined && !["video", "direct", "telegram"].includes(b.kind))
        return send(req, res, 400, { error: "Invalid kind" });
      const kind = b.kind || "direct";
      if (typeof b.url !== "string" || b.url.length > MAX_LINK_LEN)
        return send(req, res, 400, { error: "Enter a valid link (starting with https://)" });
      const epUrl = b.url.trim();
      let parsedUrl = null;
      try { parsedUrl = new URL(epUrl); } catch (e) { /* neeche reject */ }
      if (!parsedUrl || !["http:", "https:"].includes(parsedUrl.protocol) ||
          !parsedUrl.hostname || parsedUrl.username || parsedUrl.password) {
        return send(req, res, 400, { error: "Enter a valid link (starting with https://)" });
      }
      if (kind === "telegram" &&
          !/(^|\.)(t\.me|telegram\.me)$/i.test(parsedUrl.hostname)) {
        return send(req, res, 400, { error: "This does not look like a Telegram link" });
      }
      for (const f of ["animeTitle", "name"]) {
        if (b[f] !== undefined && (typeof b[f] !== "string" || b[f].length > 200))
          return send(req, res, 400, { error: "Invalid " + f });
      }
      if (b.publicId !== undefined && b.publicId !== null &&
          (typeof b.publicId !== "string" || b.publicId.length > 300 ||
           !/^[A-Za-z0-9_:\/.\-]+$/.test(b.publicId)))
        return send(req, res, 400, { error: "Invalid publicId" });
      if (b.size !== undefined &&
          (typeof b.size !== "number" || !Number.isFinite(b.size) ||
           b.size < 0 || b.size > 10737418240))
        return send(req, res, 400, { error: "Invalid size" });
      const ep = await addEpisode({
        animeId,
        animeTitle: b.animeTitle || "",
        name: b.name || "Episode",
        kind, url: epUrl,
        publicId: b.publicId || null,
        size: b.size || 0
      });
      await cacheInvalidateEpisodes(); // naya episode turant dikhe
      return send(req, res, 201, { episode: ep });
    }

    const del = /^\/api\/episodes\/([A-Za-z0-9_-]+)$/.exec(p);
    if (req.method === "DELETE" && del) {
      if (!await requireRole(req, res, ["admin"])) return; // delete sirf admin
      const ep = await deleteEpisode(del[1]);
      if (!ep) return send(req, res, 404, { error: "Episode not found" });
      if (ep.publicId && cloudinaryOn && !ep.publicId.startsWith("local:")) {
        cloudinaryDestroy(ep.publicId).catch(() => {});
      }
      if (ep.publicId && ep.publicId.startsWith("local:")) {
        try { fs.unlinkSync(path.join(UPLOAD_DIR, path.basename(ep.publicId.slice(6)))); } catch (e) {}
      }
      await cacheInvalidateEpisodes(); // delete turant dikhe
      return send(req, res, 200, { ok: true, deleted: ep.id });
    }

    if (await chatApp.handle(req, res, url, p)) return;
    return send(req, res, 404, { error: "Route not found" });
  } catch (e) {
    console.error(e);
    return send(req, res, 500, { error: "Server problem, please try again" });
  }
});

initRedis();
Promise.all([initAuth(), initMongo()]).then(async () => {
  try { await chatApp.init(); } catch (e) { console.error("Chat init fail:", e.message); }
  server.listen(PORT, () => {
    console.log("An!kotoTv server port " + PORT +
      " | db=" + (mongoColl ? "mongodb" : "memory") +
      " | video=" + (cloudinaryOn ? "cloudinary" : "local"));
  });
});
