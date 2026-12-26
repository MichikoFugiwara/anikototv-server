"use strict";
/* An!kotoTv Chat v31 (stickers, pin, forward, saved) — based on v30 — original Telegram-inspired chat backend.
   Username+password accounts (Argon2id), hashed session tokens,
   DM/group/channel, messages, replies, edit/delete, read receipts,
   typing + presence via polling. MongoDB when available, memory for
   local tests. Old episode collection is never touched here. */
const crypto = require("crypto");

module.exports = function createChat(deps) {
  const { send, readJSON, hasBadKeys, isPlainObject, queryKeysOk,
          hashCode, verifyCode, withAuthSlot, cloudinarySign,
          cloudinaryOn, CLD_NAME, CLD_KEY, getDb } = deps;

  const mem = { users: [], sessions: [], chats: [], messages: [] };
  const typing = new Map(); // chatId -> Map(userId -> expiry)
  let cols = null;

  async function init() {
    const db = getDb && getDb();
    if (!db) return;
    cols = {
      users: db.collection("chat_users"),
      sessions: db.collection("chat_sessions"),
      chats: db.collection("chat_chats"),
      messages: db.collection("chat_messages")
    };
    await cols.users.createIndex({ username: 1 }, { unique: true });
    await cols.sessions.createIndex({ tokenHash: 1 }, { unique: true });
    await cols.chats.createIndex({ members: 1, updatedAt: -1 });
    await cols.messages.createIndex({ chatId: 1, createdAt: 1 });
    console.log("Chat collections ready");
  }

  const uid = (p) => p + crypto.randomBytes(12).toString("hex");
  const now = () => Date.now();
  const USER_RE = /^[a-z0-9_]{3,24}$/;
  const ID_RE = /^[a-z][a-f0-9]{24}$/;

  async function findUserByName(username) {
    if (cols) return cols.users.findOne({ username });
    return mem.users.find(u => u.username === username) || null;
  }
  async function findUserById(id) {
    if (cols) return cols.users.findOne({ _id: id });
    return mem.users.find(u => u._id === id) || null;
  }
  async function saveUser(u) {
    if (cols) await cols.users.insertOne(u); else mem.users.push(u);
  }
  async function updateUser(id, fields) {
    if (cols) await cols.users.updateOne({ _id: id }, { $set: fields });
    else Object.assign(mem.users.find(u => u._id === id) || {}, fields);
  }
  async function saveSession(s) {
    if (cols) await cols.sessions.insertOne(s); else mem.sessions.push(s);
  }
  async function findSession(tokenHash) {
    if (cols) return cols.sessions.findOne({ tokenHash });
    return mem.sessions.find(s => s.tokenHash === tokenHash) || null;
  }
  async function deleteSession(tokenHash) {
    if (cols) await cols.sessions.deleteOne({ tokenHash });
    else mem.sessions = mem.sessions.filter(s => s.tokenHash !== tokenHash);
  }
  async function saveChat(c) {
    if (cols) await cols.chats.insertOne(c); else mem.chats.push(c);
  }
  async function findChat(id) {
    if (cols) return cols.chats.findOne({ _id: id });
    return mem.chats.find(c => c._id === id) || null;
  }
  async function updateChat(id, fields) {
    if (cols) await cols.chats.updateOne({ _id: id }, { $set: fields });
    else Object.assign(mem.chats.find(c => c._id === id) || {}, fields);
  }
  async function chatsForUser(userId) {
    if (cols) return cols.chats.find({ members: userId })
      .sort({ updatedAt: -1 }).limit(200).toArray();
    return mem.chats.filter(c => c.members.includes(userId))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }
  async function discoverChats(q) {
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    if (cols) return cols.chats.find({ type: { $in: ["group", "channel"] },
      title: rx }).sort({ updatedAt: -1 }).limit(30).toArray();
    return mem.chats.filter(c => c.type !== "dm" && rx.test(c.title)).slice(0, 30);
  }
  async function saveMessage(m) {
    if (cols) await cols.messages.insertOne(m); else mem.messages.push(m);
  }
  async function findMessage(id) {
    if (cols) return cols.messages.findOne({ _id: id });
    return mem.messages.find(m => m._id === id) || null;
  }
  async function updateMessage(id, fields) {
    if (cols) await cols.messages.updateOne({ _id: id }, { $set: fields });
    else Object.assign(mem.messages.find(m => m._id === id) || {}, fields);
  }
  async function messagesIn(chatId, before, limit) {
    if (cols) {
      const q = { chatId };
      if (before) q.createdAt = { $lt: before };
      const rows = await cols.messages.find(q)
        .sort({ createdAt: -1 }).limit(limit).toArray();
      return rows.reverse();
    }
    return mem.messages.filter(m => m.chatId === chatId &&
      (!before || m.createdAt < before))
      .sort((a, b) => a.createdAt - b.createdAt).slice(-limit);
  }
  async function unreadCount(chatId, userId) {
    if (cols) return cols.messages.countDocuments({ chatId,
      senderId: { $ne: userId }, readBy: { $ne: userId }, deleted: { $ne: true } });
    return mem.messages.filter(m => m.chatId === chatId &&
      m.senderId !== userId && !m.readBy.includes(userId) && !m.deleted).length;
  }
  async function markRead(chatId, userId) {
    if (cols) await cols.messages.updateMany(
      { chatId, readBy: { $ne: userId } },
      { $addToSet: { readBy: userId } });
    else mem.messages.forEach(m => {
      if (m.chatId === chatId && !m.readBy.includes(userId)) m.readBy.push(userId);
    });
  }
  async function searchMessages(userId, q) {
    const mine = (await chatsForUser(userId)).map(c => c._id);
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    if (cols) return cols.messages.find({ chatId: { $in: mine },
      text: rx, deleted: { $ne: true } })
      .sort({ createdAt: -1 }).limit(50).toArray();
    return mem.messages.filter(m => mine.includes(m.chatId) &&
      rx.test(m.text || "") && !m.deleted)
      .sort((a, b) => b.createdAt - a.createdAt).slice(0, 50);
  }
  async function searchUsers(q, selfId) {
    const rx = new RegExp("^" + q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    let rows;
    if (cols) rows = await cols.users.find({ $or: [
      { username: rx }, { displayName: rx }] }).limit(30).toArray();
    else rows = mem.users.filter(u => rx.test(u.username) ||
      rx.test(u.displayName)).slice(0, 30);
    return rows.filter(u => u._id !== selfId);
  }

  function publicUser(u) {
    if (!u) return null;
    return { id: u._id, username: u.username, displayName: u.displayName,
      bio: u.bio || "", color: u.color || "#22b8f0",
      online: now() - (u.lastSeen || 0) < 60000, lastSeen: u.lastSeen || 0 };
  }
  async function chatView(c, userId) {
    const members = [];
    for (const id of c.members.slice(0, 100)) {
      const u = await findUserById(id);
      if (u) members.push(publicUser(u));
    }
    let title = c.title || "";
    let other = null;
    if (c.type === "dm") {
      other = members.find(m => m.id !== userId) || members[0] || null;
      title = other ? other.displayName : "Chat";
    }
    if (c.type === "saved") title = "Saved Messages";
    return { id: c._id, type: c.type, title, ownerId: c.ownerId,
      pinned: c.pinned || null,
      members, other, memberCount: c.members.length,
      isMember: c.members.includes(userId),
      canPost: c.type !== "channel" || c.ownerId === userId,
      lastMessage: c.lastMessage || null, updatedAt: c.updatedAt,
      unread: c.members.includes(userId) ? await unreadCount(c._id, userId) : 0 };
  }
  function messageView(m) {
    return { id: m._id, chatId: m.chatId, senderId: m.senderId,
      senderName: m.senderName || "", text: m.deleted ? "" : (m.text || ""),
      kind: m.deleted ? "deleted" : (m.kind || "text"),
      url: m.deleted ? "" : (m.url || ""), sticker: m.deleted ? "" : (m.sticker || ""),
      fileName: m.fileName || "",
      size: m.size || 0, replyTo: m.replyTo || null,
      forwardedFrom: m.deleted ? "" : (m.forwardedFrom || ""),
      edited: !!m.edited, deleted: !!m.deleted,
      readBy: m.readBy || [], createdAt: m.createdAt };
  }

  function bodyOk(b, fields) {
    return isPlainObject(b) && !hasBadKeys(b, 0) &&
      Object.keys(b).every(k => fields.includes(k));
  }
  function str(v, max) { return typeof v === "string" && v.length <= max; }

  async function authUser(req) {
    const h = String(req.headers.authorization || "");
    const m = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(h);
    if (!m) return null;
    const tokenHash = crypto.createHash("sha256").update(m[1]).digest("hex");
    const s = await findSession(tokenHash);
    if (!s || s.expiresAt < now()) return null;
    const u = await findUserById(s.userId);
    if (!u) return null;
    if (now() - (u.lastSeen || 0) > 20000) {
      u.lastSeen = now();
      updateUser(u._id, { lastSeen: u.lastSeen }).catch(() => {});
    }
    return { user: u, tokenHash };
  }
  async function newSession(userId) {
    const token = crypto.randomBytes(32).toString("base64url");
    const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
    await saveSession({ _id: uid("s"), tokenHash, userId,
      createdAt: now(), expiresAt: now() + 90 * 24 * 3600 * 1000 });
    return token;
  }
  const COLORS = ["#22b8f0", "#7c5cff", "#ff7ab6", "#ffb020",
                  "#2ed573", "#ff6b6b", "#00c2a8", "#5b8cff"];

  const STICKER_IDS = new Set(["faces_laugh", "faces_rofl", "faces_loveface", "faces_hearteyes", "faces_cool", "faces_pleading", "faces_cry", "faces_mindblown", "anime_sakura", "anime_blade", "anime_sparkle", "anime_fire", "anime_moon", "anime_star", "anime_ramen", "anime_dragon", "animals_cat", "animals_dog", "animals_bunny", "animals_panda", "animals_fox", "animals_frog", "animals_monkey", "animals_lion", "love_heart", "love_sparkheart", "love_cupid", "love_kiss", "love_hug", "love_rose", "love_letter", "love_hands", "funny_clown", "funny_poop", "funny_eyes", "funny_zany", "funny_upsidedown", "funny_smirk", "funny_suspicious", "funny_woozy", "party_party", "party_confetti", "party_partying", "party_cake", "party_gift", "party_trophy", "party_hundred", "party_rocket"]);

  function previewFor(kind, text) {
    return kind === "text" ? String(text || "").slice(0, 120)
      : ({ photo: "📷 Photo", video: "🎬 Video",
           audio: "🎤 Voice message", file: "📎 File",
           sticker: "🌟 Sticker" }[kind] || "Message");
  }
  async function ensureSaved(userId) {
    const mine = await chatsForUser(userId);
    let saved = mine.find(c => c.type === "saved");
    if (!saved) {
      saved = { _id: uid("c"), type: "saved", title: "Saved Messages",
        ownerId: userId, members: [userId], createdAt: now(),
        updatedAt: now(), lastMessage: null, pinned: null };
      await saveChat(saved);
    }
    return saved;
  }
  function canPin(chat, userId) {
    return chat.members.includes(userId) &&
      (chat.type !== "channel" || chat.ownerId === userId);
  }

  async function handle(req, res, url, p) {
    if (!p.startsWith("/api/chat/")) return false;
    try {
      /* ---- register / login ---- */
      if (req.method === "POST" &&
          (p === "/api/chat/register" || p === "/api/chat/login")) {
        const b = await readJSON(req).catch(() => null);
        if (!bodyOk(b, ["username", "password", "displayName"]))
          return send(req, res, 400, { error: "Invalid request" }), true;
        const username = String(b.username || "").trim().toLowerCase()
          .replace(/^@/, "");
        if (!USER_RE.test(username))
          return send(req, res, 400, { error:
            "Username must be 3-24 letters, numbers or _" }), true;
        if (!str(b.password, 128) || b.password.length < 6)
          return send(req, res, 400, { error:
            "Password must be at least 6 characters" }), true;
        if (p === "/api/chat/register") {
          if (await findUserByName(username))
            return send(req, res, 409, { error: "Username already taken" }), true;
          const displayName = str(b.displayName, 60) && b.displayName.trim()
            ? b.displayName.trim() : username;
          const passwordHash = await withAuthSlot(() => hashCode(b.password));
          const user = { _id: uid("u"), username, displayName, bio: "",
            passwordHash, color: COLORS[Math.floor(Math.random() * COLORS.length)],
            createdAt: now(), lastSeen: now() };
          try { await saveUser(user); }
          catch (e) {
            return send(req, res, 409, { error: "Username already taken" }), true;
          }
          const token = await newSession(user._id);
          return send(req, res, 201, { token, user: publicUser(user) }), true;
        }
        const user = await findUserByName(username);
        const ok = user && await withAuthSlot(
          () => verifyCode(b.password, user.passwordHash));
        if (!ok)
          return send(req, res, 401, { error: "Wrong username or password" }), true;
        user.lastSeen = now();
        await updateUser(user._id, { lastSeen: user.lastSeen });
        const token = await newSession(user._id);
        return send(req, res, 200, { token, user: publicUser(user) }), true;
      }

      const auth = await authUser(req);
      if (!auth) return send(req, res, 401, { error: "Please log in again" }), true;
      const me = auth.user;

      if (req.method === "POST" && p === "/api/chat/logout") {
        await deleteSession(auth.tokenHash);
        return send(req, res, 200, { ok: true }), true;
      }
      if (req.method === "GET" && p === "/api/chat/me") {
        return send(req, res, 200, { user: publicUser(me) }), true;
      }
      if (req.method === "PUT" && p === "/api/chat/me") {
        const b = await readJSON(req).catch(() => null);
        if (!bodyOk(b, ["displayName", "bio"]) ||
            (b.displayName !== undefined &&
             (!str(b.displayName, 60) || !b.displayName.trim())) ||
            (b.bio !== undefined && !str(b.bio, 160)))
          return send(req, res, 400, { error: "Invalid profile" }), true;
        const fields = {};
        if (b.displayName !== undefined) fields.displayName = b.displayName.trim();
        if (b.bio !== undefined) fields.bio = b.bio.trim();
        await updateUser(me._id, fields);
        Object.assign(me, fields);
        return send(req, res, 200, { user: publicUser(me) }), true;
      }
      if (req.method === "GET" && p === "/api/chat/users") {
        if (!queryKeysOk(url)) return send(req, res, 400, { error: "Invalid query" }), true;
        const q = String(url.searchParams.get("q") || "").trim()
          .replace(/^@/, "").slice(0, 40);
        if (q.length < 2) return send(req, res, 200, { users: [] }), true;
        const rows = await searchUsers(q, me._id);
        return send(req, res, 200, { users: rows.map(publicUser) }), true;
      }
      if (req.method === "GET" && p === "/api/chat/discover") {
        if (!queryKeysOk(url)) return send(req, res, 400, { error: "Invalid query" }), true;
        const q = String(url.searchParams.get("q") || "").trim().slice(0, 60);
        if (q.length < 2) return send(req, res, 200, { chats: [] }), true;
        const rows = await discoverChats(q);
        const chats = [];
        for (const c of rows) chats.push(await chatView(c, me._id));
        return send(req, res, 200, { chats }), true;
      }
      if (req.method === "GET" && p === "/api/chat/search") {
        if (!queryKeysOk(url)) return send(req, res, 400, { error: "Invalid query" }), true;
        const q = String(url.searchParams.get("q") || "").trim().slice(0, 80);
        if (q.length < 2) return send(req, res, 200, { messages: [] }), true;
        const rows = await searchMessages(me._id, q);
        return send(req, res, 200,
          { messages: rows.map(messageView) }), true;
      }
      if (req.method === "GET" && p === "/api/chat/chats") {
        await ensureSaved(me._id);
        const rows = await chatsForUser(me._id);
        rows.sort((a, b) => (b.type === "saved") - (a.type === "saved") ||
          b.updatedAt - a.updatedAt);
        const chats = [];
        for (const c of rows) chats.push(await chatView(c, me._id));
        return send(req, res, 200, { chats }), true;
      }
      if ((req.method === "GET" || req.method === "POST") &&
          p === "/api/chat/saved") {
        const saved = await ensureSaved(me._id);
        return send(req, res, 200,
          { chat: await chatView(saved, me._id) }), true;
      }
      if (req.method === "POST" && p === "/api/chat/chats") {
        const b = await readJSON(req).catch(() => null);
        if (!bodyOk(b, ["type", "title", "username", "usernames"]) ||
            !["dm", "group", "channel"].includes(b.type))
          return send(req, res, 400, { error: "Invalid chat" }), true;
        if (b.type === "dm") {
          const username = String(b.username || "").trim().toLowerCase()
            .replace(/^@/, "");
          if (!USER_RE.test(username))
            return send(req, res, 400, { error: "Invalid username" }), true;
          const other = await findUserByName(username);
          if (!other) return send(req, res, 404, { error: "User not found" }), true;
          if (other._id === me._id)
            return send(req, res, 400, { error: "That is your own username" }), true;
          const existing = (await chatsForUser(me._id)).find(c =>
            c.type === "dm" && c.members.includes(other._id));
          if (existing)
            return send(req, res, 200,
              { chat: await chatView(existing, me._id) }), true;
          const chat = { _id: uid("c"), type: "dm", title: "",
            ownerId: me._id, members: [me._id, other._id],
            createdAt: now(), updatedAt: now(), lastMessage: null };
          await saveChat(chat);
          return send(req, res, 201, { chat: await chatView(chat, me._id) }), true;
        }
        if (!str(b.title, 80) || !b.title.trim())
          return send(req, res, 400, { error: "Enter a name" }), true;
        const members = [me._id];
        if (b.usernames !== undefined) {
          if (!Array.isArray(b.usernames) || b.usernames.length > 50 ||
              b.usernames.some(x => typeof x !== "string"))
            return send(req, res, 400, { error: "Invalid members" }), true;
          for (const name of b.usernames) {
            const u = await findUserByName(
              name.trim().toLowerCase().replace(/^@/, ""));
            if (u && !members.includes(u._id)) members.push(u._id);
          }
        }
        const chat = { _id: uid("c"), type: b.type, title: b.title.trim(),
          ownerId: me._id, members, createdAt: now(), updatedAt: now(),
          lastMessage: null };
        await saveChat(chat);
        return send(req, res, 201, { chat: await chatView(chat, me._id) }), true;
      }

      /* signed Cloudinary upload for chat media (100 MB free limit) */
      if (req.method === "POST" && p === "/api/chat/sign-upload") {
        if (!cloudinaryOn) return send(req, res, 200, { mode: "local" }), true;
        const timestamp = Math.floor(Date.now() / 1000);
        const folder = "ankototv-chat";
        const signature = cloudinarySign({ folder, timestamp });
        return send(req, res, 200, { mode: "cloudinary",
          cloudName: CLD_NAME, apiKey: CLD_KEY, timestamp, folder,
          signature }), true;
      }

      const chatMatch = /^\/api\/chat\/chats\/([a-z][a-f0-9]{24})(\/[a-z]+)?$/.exec(p);
      if (chatMatch) {
        const chat = await findChat(chatMatch[1]);
        if (!chat) return send(req, res, 404, { error: "Chat not found" }), true;
        const sub = chatMatch[2] || "";
        const isMember = chat.members.includes(me._id);

        if (req.method === "POST" && sub === "/join") {
          if (chat.type === "dm" || chat.type === "saved")
            return send(req, res, 400, { error: "Cannot join a private chat" }), true;
          if (!isMember) {
            chat.members.push(me._id);
            await updateChat(chat._id, { members: chat.members });
          }
          return send(req, res, 200, { chat: await chatView(chat, me._id) }), true;
        }
        if (!isMember)
          return send(req, res, 403, { error: "Join this chat first" }), true;

        if (req.method === "POST" && (sub === "/pin" || sub === "/unpin")) {
          if (!canPin(chat, me._id))
            return send(req, res, 403,
              { error: "Only the channel owner can pin here" }), true;
          if (sub === "/unpin") {
            await updateChat(chat._id, { pinned: null });
            chat.pinned = null;
            return send(req, res, 200,
              { chat: await chatView(chat, me._id) }), true;
          }
          const b = await readJSON(req).catch(() => null);
          if (!bodyOk(b, ["messageId"]) ||
              typeof b.messageId !== "string" || !ID_RE.test(b.messageId))
            return send(req, res, 400, { error: "Invalid pin" }), true;
          const msg = await findMessage(b.messageId);
          if (!msg || msg.chatId !== chat._id || msg.deleted)
            return send(req, res, 400,
              { error: "Message not found in this chat" }), true;
          const pinned = { id: msg._id, senderName: msg.senderName || "",
            kind: msg.kind || "text",
            text: previewFor(msg.kind, msg.text),
            createdAt: msg.createdAt };
          await updateChat(chat._id, { pinned });
          chat.pinned = pinned;
          return send(req, res, 200,
            { chat: await chatView(chat, me._id) }), true;
        }
        if (req.method === "POST" && sub === "/members") {
          const b = await readJSON(req).catch(() => null);
          if (!bodyOk(b, ["username"]) || chat.type === "dm" || chat.type === "saved")
            return send(req, res, 400, { error: "Invalid request" }), true;
          const u = await findUserByName(String(b.username || "")
            .trim().toLowerCase().replace(/^@/, ""));
          if (!u) return send(req, res, 404, { error: "User not found" }), true;
          if (!chat.members.includes(u._id)) {
            chat.members.push(u._id);
            await updateChat(chat._id, { members: chat.members });
          }
          return send(req, res, 200, { chat: await chatView(chat, me._id) }), true;
        }
        if (req.method === "POST" && sub === "/read") {
          await markRead(chat._id, me._id);
          return send(req, res, 200, { ok: true }), true;
        }
        if (req.method === "POST" && sub === "/typing") {
          if (!typing.has(chat._id)) typing.set(chat._id, new Map());
          typing.get(chat._id).set(me._id, now() + 6000);
          return send(req, res, 200, { ok: true }), true;
        }
        if (req.method === "GET" && sub === "/messages") {
          if (!queryKeysOk(url))
            return send(req, res, 400, { error: "Invalid query" }), true;
          const rawBefore = url.searchParams.get("before");
          const rawLimit = url.searchParams.get("limit");
          if ((rawBefore !== null && !/^\d{1,16}$/.test(rawBefore)) ||
              (rawLimit !== null && !/^\d{1,3}$/.test(rawLimit)))
            return send(req, res, 400, { error: "Invalid paging" }), true;
          const limit = Math.min(100, Math.max(1,
            parseInt(rawLimit || "50", 10) || 50));
          const rows = await messagesIn(chat._id,
            rawBefore ? parseInt(rawBefore, 10) : null, limit);
          const tmap = typing.get(chat._id) || new Map();
          const typingUsers = [...tmap.entries()]
            .filter(([id, exp]) => exp > now() && id !== me._id)
            .map(([id]) => id);
          return send(req, res, 200, {
            chat: await chatView(chat, me._id),
            messages: rows.map(messageView), typing: typingUsers }), true;
        }
        if (req.method === "POST" && sub === "/messages") {
          if (chat.type === "channel" && chat.ownerId !== me._id)
            return send(req, res, 403,
              { error: "Only the channel owner can post here" }), true;
          const b = await readJSON(req).catch(() => null);
          if (!bodyOk(b, ["text", "kind", "url", "fileName", "size", "replyTo", "sticker"]))
            return send(req, res, 400, { error: "Invalid message" }), true;
          const kind = b.kind || "text";
          if (!["text", "photo", "video", "file", "audio", "sticker"].includes(kind))
            return send(req, res, 400, { error: "Invalid kind" }), true;
          const text = b.text === undefined ? "" : b.text;
          if (!str(text, 4000))
            return send(req, res, 400, { error: "Message too long" }), true;
          let msgUrl = "";
          let stickerId = "";
          if (kind === "sticker") {
            /* Built-in sticker: known id only. Custom sticker: https image
               url (uploaded to Cloudinary by the app) and no id. Anyone
               who can post in the chat may send stickers. */
            const hasId = b.sticker !== undefined && b.sticker !== null && b.sticker !== "";
            const hasUrl = b.url !== undefined && b.url !== null && b.url !== "";
            if (hasId === hasUrl)
              return send(req, res, 400,
                { error: "Send a sticker or a sticker image" }), true;
            if (hasId) {
              if (typeof b.sticker !== "string" || !STICKER_IDS.has(b.sticker))
                return send(req, res, 400, { error: "Unknown sticker" }), true;
              stickerId = b.sticker;
              if (!str(text, 16))
                return send(req, res, 400, { error: "Invalid sticker" }), true;
            }
          } else if (b.sticker !== undefined && b.sticker !== null && b.sticker !== "") {
            return send(req, res, 400, { error: "Invalid sticker" }), true;
          }
          if (kind !== "text" && !(kind === "sticker" && stickerId)) {
            if (!str(b.url, 2048)) return send(req, res, 400,
              { error: "File link missing" }), true;
            let parsed = null;
            try { parsed = new URL(b.url.trim()); } catch (e) {}
            if (!parsed || parsed.protocol !== "https:" ||
                parsed.username || parsed.password)
              return send(req, res, 400,
                { error: "Only https file links are allowed" }), true;
            msgUrl = parsed.toString();
          }
          if (!text.trim() && kind === "text")
            return send(req, res, 400, { error: "Write a message" }), true;
          if (b.fileName !== undefined && !str(b.fileName, 200))
            return send(req, res, 400, { error: "Invalid file name" }), true;
          if (b.size !== undefined && (typeof b.size !== "number" ||
              !Number.isFinite(b.size) || b.size < 0 || b.size > 104857600))
            return send(req, res, 400,
              { error: "File is over the 100 MB limit" }), true;
          let replyTo = null;
          if (b.replyTo !== undefined && b.replyTo !== null) {
            if (typeof b.replyTo !== "string" || !ID_RE.test(b.replyTo))
              return send(req, res, 400, { error: "Invalid reply" }), true;
            const orig = await findMessage(b.replyTo);
            if (!orig || orig.chatId !== chat._id)
              return send(req, res, 400, { error: "Invalid reply" }), true;
            replyTo = { id: orig._id, senderName: orig.senderName || "",
              text: (orig.text || orig.kind || "").slice(0, 120) };
          }
          const msg = { _id: uid("m"), chatId: chat._id, senderId: me._id,
            senderName: me.displayName, text: text.trim(), kind,
            url: msgUrl, sticker: stickerId,
            fileName: b.fileName || "", size: b.size || 0,
            replyTo, forwardedFrom: "", edited: false, deleted: false,
            readBy: [me._id], createdAt: now() };
          await saveMessage(msg);
          const preview = previewFor(kind, msg.text);
          await updateChat(chat._id, { updatedAt: msg.createdAt,
            lastMessage: { text: preview, senderId: me._id,
              senderName: me.displayName, createdAt: msg.createdAt } });
          const tmap = typing.get(chat._id);
          if (tmap) tmap.delete(me._id);
          return send(req, res, 201, { message: messageView(msg) }), true;
        }
        return send(req, res, 404, { error: "Route not found" }), true;
      }

      const msgMatch = /^\/api\/chat\/messages\/([a-z][a-f0-9]{24})(\/forward)?$/.exec(p);
      if (msgMatch && req.method === "POST" && msgMatch[2] === "/forward") {
        const msg = await findMessage(msgMatch[1]);
        if (!msg || msg.deleted)
          return send(req, res, 404, { error: "Message not found" }), true;
        const source = await findChat(msg.chatId);
        if (!source || !source.members.includes(me._id))
          return send(req, res, 403,
            { error: "You are not in that chat" }), true;
        const b = await readJSON(req).catch(() => null);
        if (!bodyOk(b, ["toChatId"]) || typeof b.toChatId !== "string" ||
            !ID_RE.test(b.toChatId))
          return send(req, res, 400, { error: "Choose a chat" }), true;
        const target = await findChat(b.toChatId);
        if (!target || !target.members.includes(me._id))
          return send(req, res, 403,
            { error: "Join that chat first" }), true;
        if (target.type === "channel" && target.ownerId !== me._id)
          return send(req, res, 403,
            { error: "Only the channel owner can post there" }), true;
        const copy = { _id: uid("m"), chatId: target._id, senderId: me._id,
          senderName: me.displayName, text: msg.text || "",
          kind: msg.kind || "text", url: msg.url || "",
          sticker: msg.sticker || "", fileName: msg.fileName || "",
          size: msg.size || 0, replyTo: null,
          forwardedFrom: msg.forwardedFrom || msg.senderName || "",
          edited: false, deleted: false, readBy: [me._id],
          createdAt: now() };
        await saveMessage(copy);
        await updateChat(target._id, { updatedAt: copy.createdAt,
          lastMessage: { text: previewFor(copy.kind, copy.text),
            senderId: me._id, senderName: me.displayName,
            createdAt: copy.createdAt } });
        return send(req, res, 201, { message: messageView(copy),
          chat: await chatView(target, me._id) }), true;
      }
      if (msgMatch && !msgMatch[2] &&
          (req.method === "PUT" || req.method === "DELETE")) {
        const msg = await findMessage(msgMatch[1]);
        if (!msg) return send(req, res, 404, { error: "Message not found" }), true;
        if (msg.senderId !== me._id)
          return send(req, res, 403,
            { error: "You can only change your own messages" }), true;
        if (req.method === "DELETE") {
          await updateMessage(msg._id,
            { deleted: true, text: "", url: "", sticker: "",
              forwardedFrom: "" });
          const owner = await findChat(msg.chatId);
          if (owner && owner.pinned && owner.pinned.id === msg._id)
            await updateChat(owner._id, { pinned: null });
          return send(req, res, 200, { ok: true }), true;
        }
        const b = await readJSON(req).catch(() => null);
        if (!bodyOk(b, ["text"]) || !str(b.text, 4000) || !b.text.trim())
          return send(req, res, 400, { error: "Invalid text" }), true;
        await updateMessage(msg._id, { text: b.text.trim(), edited: true });
        msg.text = b.text.trim(); msg.edited = true;
        const ownerChat = await findChat(msg.chatId);
        if (ownerChat && ownerChat.pinned &&
            ownerChat.pinned.id === msg._id) {
          ownerChat.pinned.text = previewFor(msg.kind, msg.text);
          await updateChat(ownerChat._id, { pinned: ownerChat.pinned });
        }
        return send(req, res, 200, { message: messageView(msg) }), true;
      }

      return send(req, res, 404, { error: "Route not found" }), true;
    } catch (e) {
      console.error("chat error", e && e.message);
      return send(req, res, 500,
        { error: "Server problem, please try again" }), true;
    }
  }

  return { init, handle };
};
