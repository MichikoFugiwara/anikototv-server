"use strict";
/* An!kotoTv Chat v37 (Ghost Mode + AyuGram-style settings/history/filters,
   reactions, polls, scheduled, mute/archive, block/report, link preview,
   GIF stickers, stories, WebRTC calls) — original Telegram-inspired backend.
   Username+password accounts (Argon2id), hashed session tokens,
   DM/group/channel, messages, replies, edit/delete, read receipts,
   typing + presence via polling. MongoDB when available, memory for
   local tests. Old episode collection is never touched here. */
const crypto = require("crypto");

module.exports = function createChat(deps) {
  const { send, readJSON, hasBadKeys, isPlainObject, queryKeysOk,
          hashCode, verifyCode, withAuthSlot, cloudinarySign,
          cloudinaryOn, CLD_NAME, CLD_KEY, cloudinaryDestroy, getDb } = deps;

  const mem = { users: [], sessions: [], chats: [], messages: [], stories: [], reports: [], scheduled: [], calls: [], posts: [], gifts: [], history: [] };
  const typing = new Map(); // chatId -> Map(userId -> expiry)
  let cols = null;

  async function init() {
    const db = getDb && getDb();
    if (!db) return;
    cols = {
      users: db.collection("chat_users"),
      sessions: db.collection("chat_sessions"),
      chats: db.collection("chat_chats"),
      messages: db.collection("chat_messages"),
      stories: db.collection("chat_stories"),
      reports: db.collection("chat_reports"),
      scheduled: db.collection("chat_scheduled"),
      calls: db.collection("chat_calls"),
      posts: db.collection("chat_posts"),
      gifts: db.collection("chat_gifts"),
      history: db.collection("chat_history")
    };
    await cols.users.createIndex({ username: 1 }, { unique: true });
    await cols.sessions.createIndex({ tokenHash: 1 }, { unique: true });
    await cols.chats.createIndex({ members: 1, updatedAt: -1 });
    await cols.messages.createIndex({ chatId: 1, createdAt: 1 });
    await cols.stories.createIndex({ expiresAt: 1 });
    await cols.scheduled.createIndex({ sendAt: 1 });
    await cols.calls.createIndex({ toId: 1, status: 1 });
    await cols.posts.createIndex({ userId: 1, createdAt: -1 });
    await cols.history.createIndex({ userId: 1, savedAt: -1 });
    await cols.history.createIndex({ userId: 1, chatId: 1, savedAt: -1 });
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
  async function deleteMessageDoc(id) {
    if (cols) await cols.messages.deleteOne({ _id: id });
    else mem.messages = mem.messages.filter(m => m._id !== id);
  }
  async function deleteChatDoc(id) {
    if (cols) await cols.chats.deleteOne({ _id: id });
    else mem.chats = mem.chats.filter(c => c._id !== id);
  }
  const collOf = n => cols ? cols[n] : null;
  async function saveDoc(name, doc) {
    if (cols) await cols[name].insertOne(doc); else mem[name].push(doc);
  }
  async function findDoc(name, id) {
    if (cols) return cols[name].findOne({ _id: id });
    return mem[name].find(d => d._id === id) || null;
  }
  async function updateDoc(name, id, fields) {
    if (cols) await cols[name].updateOne({ _id: id }, { $set: fields });
    else Object.assign(mem[name].find(d => d._id === id) || {}, fields);
  }
  async function deleteDoc(name, id) {
    if (cols) await cols[name].deleteOne({ _id: id });
    else mem[name] = mem[name].filter(d => d._id !== id);
  }
  async function allDocs(name) {
    if (cols) return cols[name].find({}).limit(500).toArray();
    return mem[name].slice();
  }
  async function allMessagesIn(chatId) {
    if (cols) return cols.messages.find({ chatId }).toArray();
    return mem.messages.filter(m => m.chatId === chatId);
  }
  async function messagesIn(chatId, before, limit, userId, clearedBefore) {
    if (cols) {
      const q = { chatId, deletedFor: { $ne: userId } };
      const gt = clearedBefore || 0;
      if (before) q.createdAt = { $lt: before, $gt: gt };
      else if (gt) q.createdAt = { $gt: gt };
      const rows = await cols.messages.find(q)
        .sort({ createdAt: -1 }).limit(limit).toArray();
      return rows.reverse();
    }
    return mem.messages.filter(m => m.chatId === chatId &&
      !(m.deletedFor || []).includes(userId) &&
      m.createdAt > (clearedBefore || 0) &&
      (!before || m.createdAt < before))
      .sort((a, b) => a.createdAt - b.createdAt).slice(-limit);
  }
  async function unreadCount(chatId, userId, clearedBefore) {
    const gt = clearedBefore || 0;
    if (cols) return cols.messages.countDocuments({ chatId,
      senderId: { $ne: userId }, readBy: { $ne: userId },
      deletedFor: { $ne: userId }, createdAt: { $gt: gt } });
    return mem.messages.filter(m => m.chatId === chatId &&
      m.senderId !== userId && !m.readBy.includes(userId) &&
      !(m.deletedFor || []).includes(userId) && m.createdAt > gt).length;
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
    const myChats = await chatsForUser(userId);
    const mine = myChats.map(c => c._id);
    const cleared = {};
    myChats.forEach(c => { cleared[c._id] =
      (c.clearedBefore || {})[userId] || 0; });
    const rx = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    let rows;
    if (cols) rows = await cols.messages.find({ chatId: { $in: mine },
      text: rx, deletedFor: { $ne: userId } })
      .sort({ createdAt: -1 }).limit(200).toArray();
    else rows = mem.messages.filter(m => mine.includes(m.chatId) &&
      rx.test(m.text || "") && !(m.deletedFor || []).includes(userId))
      .sort((a, b) => b.createdAt - a.createdAt);
    return rows.filter(m => m.createdAt > (cleared[m.chatId] || 0))
      .slice(0, 50);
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

  /* ---- v37 AyuGram-style settings (original implementation) ---- */
  const GHOST_KEYS = ["dontRead","dontReadStories","dontSendOnline",
    "dontSendTyping","autoOffline","readOnInteract","alertBeforeStory",
    "scheduledDelay"];
  function defaultSettings() {
    return { ghost: { dontRead:false, dontReadStories:false,
        dontSendOnline:false, dontSendTyping:false, autoOffline:false,
        readOnInteract:false, alertBeforeStory:false, scheduledDelay:false },
      premiumLocal: { emojiStatus:"", profileColor:"" },
      filters: [], hideBlocked:false,
      notif: { enabled:true, sound:true, vibrate:true, preview:true },
      simpleReplies:false, hideCounters:false, hideAllChats:false,
      saveHistory:true, saveMedia:true };
  }
  function cleanFilter(f) {
    if (!isPlainObject(f) || hasBadKeys(f, 0)) return null;
    const keys = ["id","name","pattern","reversed","caseInsensitive",
      "scope","chatId","enabled"];
    if (!Object.keys(f).every(k => keys.includes(k))) return null;
    if (!str(f.pattern, 200) || !f.pattern.trim()) return null;
    if (f.name !== undefined && !str(f.name, 60)) return null;
    for (const k of ["reversed","caseInsensitive","enabled"])
      if (f[k] !== undefined && typeof f[k] !== "boolean") return null;
    const scope = f.scope === undefined ? "shared" : f.scope;
    if (!["shared","chat"].includes(scope)) return null;
    let chatId = "";
    if (scope === "chat") {
      if (typeof f.chatId !== "string" || !ID_RE.test(f.chatId)) return null;
      chatId = f.chatId;
    }
    try { new RegExp(f.pattern, f.caseInsensitive === false ? "" : "i"); }
    catch (e) { return null; }
    return { id: (typeof f.id === "string" && ID_RE.test(f.id)) ? f.id : uid("f"),
      name: (f.name || "").trim() || f.pattern.trim().slice(0, 40),
      pattern: f.pattern, reversed: !!f.reversed,
      caseInsensitive: f.caseInsensitive !== false,
      scope, chatId, enabled: f.enabled !== false };
  }
  /* Merge a partial settings object over current; null = invalid. */
  function mergeSettings(current, patch) {
    if (!isPlainObject(patch) || hasBadKeys(patch, 0)) return null;
    const out = JSON.parse(JSON.stringify(current));
    const topKeys = Object.keys(defaultSettings());
    if (!Object.keys(patch).every(k => topKeys.includes(k))) return null;
    if (patch.ghost !== undefined) {
      if (!isPlainObject(patch.ghost) ||
          !Object.keys(patch.ghost).every(k => GHOST_KEYS.includes(k)) ||
          Object.values(patch.ghost).some(v => typeof v !== "boolean"))
        return null;
      Object.assign(out.ghost, patch.ghost);
    }
    if (patch.premiumLocal !== undefined) {
      const pl = patch.premiumLocal;
      if (!isPlainObject(pl) ||
          !Object.keys(pl).every(k => ["emojiStatus","profileColor"].includes(k)) ||
          (pl.emojiStatus !== undefined && !str(pl.emojiStatus, 16)) ||
          (pl.profileColor !== undefined &&
           !(pl.profileColor === "" || /^#[0-9a-fA-F]{6}$/.test(pl.profileColor))))
        return null;
      if (pl.emojiStatus !== undefined) out.premiumLocal.emojiStatus = pl.emojiStatus.trim();
      if (pl.profileColor !== undefined) out.premiumLocal.profileColor = pl.profileColor;
    }
    if (patch.notif !== undefined) {
      const nf = patch.notif;
      if (!isPlainObject(nf) ||
          !Object.keys(nf).every(k => ["enabled","sound","vibrate","preview"].includes(k)) ||
          Object.values(nf).some(v => typeof v !== "boolean")) return null;
      Object.assign(out.notif, nf);
    }
    if (patch.filters !== undefined) {
      if (!Array.isArray(patch.filters) || patch.filters.length > 50) return null;
      const cleaned = patch.filters.map(cleanFilter);
      if (cleaned.some(f => !f)) return null;
      out.filters = cleaned;
    }
    for (const k of ["hideBlocked","simpleReplies","hideCounters",
                     "hideAllChats","saveHistory","saveMedia"]) {
      if (patch[k] !== undefined) {
        if (typeof patch[k] !== "boolean") return null;
        out[k] = patch[k];
      }
    }
    return out;
  }
  function settingsOf(u) {
    const merged = u && u.settings
      ? mergeSettings(defaultSettings(), u.settings) : null;
    return merged || defaultSettings();
  }
  function ghostOf(u) { return settingsOf(u).ghost; }
  function presenceHidden(u) {
    const g = ghostOf(u); return !!(g.dontSendOnline || g.autoOffline);
  }
  function numericIdOf(u) {
    return String(parseInt(crypto.createHash("sha256").update(u._id)
      .digest("hex").slice(0,10),16)%900000000+100000000);
  }
  async function allUsers() {
    if (cols) return cols.users.find({}).limit(5000).toArray();
    return mem.users.slice();
  }
  /* Save a deleted/edited snapshot for every member who keeps history.
     Returns true when someone also saves media (file must be kept). */
  async function saveHistorySnapshots(chat, msg, event, newText) {
    let keepMedia = false;
    for (const memberId of chat.members.slice(0, 200)) {
      const member = await findUserById(memberId);
      if (!member) continue;
      const st = settingsOf(member);
      if (!st.saveHistory) continue;
      if (st.saveMedia && msg.url) keepMedia = true;
      await saveDoc("history", { _id: uid("h"), userId: memberId,
        chatId: chat._id, messageId: msg._id, event,
        senderId: msg.senderId, senderName: msg.senderName || "",
        kind: msg.kind || "text", text: msg.text || "",
        newText: newText || "", url: st.saveMedia ? (msg.url || "") : "",
        sticker: msg.sticker || "", fileName: msg.fileName || "",
        forwardedFrom: msg.forwardedFrom || "",
        originalCreatedAt: msg.createdAt, savedAt: now() });
    }
    return keepMedia;
  }
  function historyView(h) {
    return { id: h._id, chatId: h.chatId, messageId: h.messageId,
      event: h.event, senderId: h.senderId, senderName: h.senderName,
      kind: h.kind, text: h.text, newText: h.newText || "",
      url: h.url || "", sticker: h.sticker || "",
      fileName: h.fileName || "", forwardedFrom: h.forwardedFrom || "",
      originalCreatedAt: h.originalCreatedAt, savedAt: h.savedAt };
  }

  function publicUser(u, forSelf) {
    if (!u) return null;
    const bd = u.birthday || "";
    return { id: u._id, username: u.username, displayName: u.displayName,
      bio: u.bio || "", color: u.color || "#22b8f0",
      avatarUrl: u.avatarUrl || "",
      birthday: bd && u.hideBirthYear && !forSelf ? bd.slice(5) : bd,
      hideBirthYear: !!u.hideBirthYear,
      lastName: u.lastName || "", music: u.music || "",
      mobile: (forSelf || !u.hideMobile) ? (u.mobile || "") : "",
      hideMobile: !!u.hideMobile,
      personalChannelId: u.personalChannelId || "",
      numericId: numericIdOf(u),
      emojiStatus: settingsOf(u).premiumLocal.emojiStatus,
      profileColor: settingsOf(u).premiumLocal.profileColor,
      settings: forSelf ? settingsOf(u) : undefined,
      autoReplyEnabled: forSelf ? !!u.autoReplyEnabled : undefined,
      autoReplyMessage: forSelf ? (u.autoReplyMessage || "") : undefined,
      online: !presenceHidden(u) && now() - (u.lastSeen || 0) < 60000,
      lastSeen: u.lastSeen || 0 };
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
    const clearedBefore = (c.clearedBefore || {})[userId] || 0;
    const last = c.lastMessage && c.lastMessage.createdAt > clearedBefore
      ? c.lastMessage : null;
    return { id: c._id, type: c.type, title, ownerId: c.ownerId,
      isOwner: c.ownerId === userId,
      avatarUrl: c.type === "dm" ? (other ? other.avatarUrl || "" : "")
        : (c.avatarUrl || ""),
      pinned: c.pinned || null,
      members, other, memberCount: c.members.length,
      isMember: c.members.includes(userId),
      canPost: c.type !== "channel" || c.ownerId === userId,
      lastMessage: last, updatedAt: c.updatedAt,
      muted: (c.mutedFor || []).includes(userId),
      archived: (c.archivedFor || []).includes(userId),
      unread: c.members.includes(userId)
        ? await unreadCount(c._id, userId, clearedBefore) : 0 };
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
      reactions: m.deleted ? {} : (m.reactions || {}),
      poll: m.deleted ? null : (m.poll || null),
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
    if (!presenceHidden(u) && now() - (u.lastSeen || 0) > 20000) {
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
           sticker: "🌟 Sticker", gif: "🎞️ GIF",
           poll: "📊 Poll" }[kind] || "Message");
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

  function validHttpsUrl(v) {
    if (!str(v, 2048)) return false;
    try { const u = new URL(v.trim());
      return u.protocol === "https:" && !u.username && !u.password;
    } catch (e) { return false; }
  }
  function validBirthday(v) {
    if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v))
      return false;
    const [y, m, d] = v.split("-").map(Number);
    if (y < 1900 || y > new Date().getFullYear()) return false;
    const dt = new Date(Date.UTC(y, m - 1, d));
    return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 &&
      dt.getUTCDate() === d && dt.getTime() <= now();
  }
  /* Own Cloudinary media cleanup: only our cloud, only when no other
     message still references the same url (forwards share the file). */
  async function cleanupMedia(url, exceptIds) {
    if (!url || !cloudinaryOn || !cloudinaryDestroy || !CLD_NAME) return;
    let u; try { u = new URL(url); } catch (e) { return; }
    if (u.hostname !== "res.cloudinary.com") return;
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts[0] !== CLD_NAME || parts[2] !== "upload") return;
    const resourceType = parts[1];
    if (!["image", "video", "raw"].includes(resourceType)) return;
    let rest = parts.slice(3);
    if (/^v\d+$/.test(rest[0] || "")) rest = rest.slice(1);
    if (!rest.length) return;
    let publicId = decodeURIComponent(rest.join("/"));
    if (resourceType !== "raw") publicId = publicId.replace(/\.[a-z0-9]+$/i, "");
    let refs = 0;
    if (cols) refs = await cols.messages.countDocuments(
      { url, _id: { $nin: exceptIds || [] } });
    else refs = mem.messages.filter(m => m.url === url &&
      !(exceptIds || []).includes(m._id)).length;
    if (refs > 0) return;
    await cloudinaryDestroy(publicId, resourceType).catch(() => {});
  }
  async function refreshLastMessage(chat) {
    const rows = (await allMessagesIn(chat._id))
      .sort((a, b) => b.createdAt - a.createdAt);
    const top = rows[0] || null;
    const lastMessage = top ? { text: previewFor(top.kind, top.text),
      senderId: top.senderId, senderName: top.senderName,
      createdAt: top.createdAt } : null;
    await updateChat(chat._id, { lastMessage,
      updatedAt: top ? top.createdAt : chat.createdAt || now() });
    chat.lastMessage = lastMessage;
  }
  function canDeleteEveryone(chat, msg, userId) {
    return msg.senderId === userId ||
      ((chat.type === "group" || chat.type === "channel") &&
       chat.ownerId === userId);
  }
  /* Hard-delete messages for everyone: DB row gone, pin cleared,
     reply quotes scrubbed, own Cloudinary media destroyed. */
  async function hardDeleteMessages(chat, msgs, opts) {
    const ids = msgs.map(m => m._id);
    for (const m of msgs) {
      let keepMedia = false;
      if (!(opts && opts.skipHistory) && !m.deleted)
        keepMedia = await saveHistorySnapshots(chat, m, "deleted")
          .catch(() => false);
      if (!keepMedia) await cleanupMedia(m.url, ids);
    }
    for (const m of msgs) await deleteMessageDoc(m._id);
    if (chat.pinned && ids.includes(chat.pinned.id)) {
      await updateChat(chat._id, { pinned: null }); chat.pinned = null;
    }
    const rest = await allMessagesIn(chat._id);
    for (const m of rest) {
      if (m.replyTo && ids.includes(m.replyTo.id)) {
        const replyTo = { id: m.replyTo.id,
          senderName: m.replyTo.senderName || "", text: "Message deleted" };
        await updateMessage(m._id, { replyTo }); m.replyTo = replyTo;
      }
    }
    await refreshLastMessage(chat);
  }
  const REACTIONS = ["❤️","👍","😂","😮","😢","🔥","👏","🙏"];
  const GIF_IDS = new Set(["gif_laugh","gif_dance","gif_party","gif_love","gif_clap","gif_fire","gif_wave","gif_thumbs","gif_cry","gif_wow","gif_sleep","gif_rocket"]);
  function isBlocked(a, b) {
    return !!a && !!b && ((a.blocked || []).includes(b._id) ||
      (b.blocked || []).includes(a._id));
  }
  async function deliverScheduled() {
    const due = (await allDocs("scheduled")).filter(x => x.sendAt <= now());
    for (const item of due) {
      await deleteDoc("scheduled", item._id);
      const chat = await findChat(item.chatId);
      const sender = await findUserById(item.senderId);
      if (!chat || !sender || !chat.members.includes(item.senderId)) continue;
      if (chat.type === "channel" && chat.ownerId !== item.senderId) continue;
      const msg = { _id: uid("m"), chatId: chat._id, senderId: sender._id,
        senderName: sender.displayName, text: item.text || "",
        kind: "text", url: "", sticker: "", fileName: "", size: 0,
        replyTo: null, forwardedFrom: "", edited: false, deleted: false,
        deletedFor: [], readBy: [sender._id], reactions: {}, poll: null,
        createdAt: now() };
      await saveMessage(msg);
      await updateChat(chat._id, { updatedAt: msg.createdAt, hiddenFor: [],
        lastMessage: { text: previewFor("text", msg.text),
          senderId: sender._id, senderName: sender.displayName,
          createdAt: msg.createdAt } });
    }
    return due.length;
  }
  function storyView(st, meId) {
    return { id: st._id, userId: st.userId, username: st.username || "",
      displayName: st.displayName || "", avatarUrl: st.avatarUrl || "",
      kind: st.kind, text: st.text || "", url: st.url || "",
      createdAt: st.createdAt, expiresAt: st.expiresAt,
      seenBy: st.seenBy || [], seen: (st.seenBy || []).includes(meId),
      mine: st.userId === meId };
  }
  function callView(c, meId) {
    return { id: c._id, fromId: c.fromId, toId: c.toId,
      fromName: c.fromName || "", toName: c.toName || "",
      mode: c.mode, status: c.status, offer: c.offer || null,
      answer: c.answer || null,
      iceFrom: c.iceFrom || [], iceTo: c.iceTo || [],
      createdAt: c.createdAt, updatedAt: c.updatedAt,
      mine: c.fromId === meId };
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
            avatarUrl: "", birthday: "", hideBirthYear: false, lastName:"", music:"", mobile:"", hideMobile:true, personalChannelId:"", autoReplyEnabled:false, autoReplyMessage:"",
            passwordHash, settings: defaultSettings(),
            color: COLORS[Math.floor(Math.random() * COLORS.length)],
            createdAt: now(), lastSeen: now() };
          try { await saveUser(user); }
          catch (e) {
            return send(req, res, 409, { error: "Username already taken" }), true;
          }
          const token = await newSession(user._id);
          return send(req, res, 201, { token, user: publicUser(user, true) }), true;
        }
        const user = await findUserByName(username);
        const ok = user && await withAuthSlot(
          () => verifyCode(b.password, user.passwordHash));
        if (!ok)
          return send(req, res, 401, { error: "Wrong username or password" }), true;
        if (!presenceHidden(user)) {
          user.lastSeen = now();
          await updateUser(user._id, { lastSeen: user.lastSeen });
        }
        const token = await newSession(user._id);
        return send(req, res, 200, { token, user: publicUser(user, true) }), true;
      }

      const auth = await authUser(req);
      if (!auth) return send(req, res, 401, { error: "Please log in again" }), true;
      const me = auth.user;

      if (req.method === "POST" && p === "/api/chat/logout") {
        await deleteSession(auth.tokenHash);
        return send(req, res, 200, { ok: true }), true;
      }
      if (req.method === "GET" && p === "/api/chat/me") {
        return send(req, res, 200, { user: publicUser(me, true) }), true;
      }
      if (req.method === "GET" && p === "/api/chat/settings") {
        return send(req, res, 200, { settings: settingsOf(me) }), true;
      }
      if (req.method === "PUT" && p === "/api/chat/settings") {
        const b = await readJSON(req).catch(() => null);
        const patch = b && b.settings !== undefined ? b.settings : b;
        if (!bodyOk(b, ["settings", ...Object.keys(defaultSettings())]))
          return send(req, res, 400, { error: "Invalid settings" }), true;
        const merged = mergeSettings(settingsOf(me), patch);
        if (!merged)
          return send(req, res, 400, { error: "Invalid settings" }), true;
        await updateUser(me._id, { settings: merged }); me.settings = merged;
        return send(req, res, 200,
          { settings: merged, user: publicUser(me, true) }), true;
      }
      if (p === "/api/chat/filters" || p.startsWith("/api/chat/filters/")) {
        const cur = settingsOf(me);
        const saveFilters = async (filters) => {
          const merged = Object.assign({}, cur, { filters });
          await updateUser(me._id, { settings: merged }); me.settings = merged;
          return merged;
        };
        if (req.method === "GET" && p === "/api/chat/filters")
          return send(req, res, 200, { filters: cur.filters }), true;
        if (req.method === "POST" && p === "/api/chat/filters/import") {
          const b = await readJSON(req).catch(() => null);
          if (!bodyOk(b, ["filters", "replace"]) ||
              !Array.isArray(b.filters) || b.filters.length > 50 ||
              (b.replace !== undefined && typeof b.replace !== "boolean"))
            return send(req, res, 400, { error: "Invalid filters" }), true;
          const cleaned = b.filters.map(cleanFilter);
          if (cleaned.some(f => !f))
            return send(req, res, 400,
              { error: "A filter pattern is not a valid regex" }), true;
          const next = (b.replace ? cleaned
            : [...cur.filters, ...cleaned]).slice(0, 50);
          await saveFilters(next);
          return send(req, res, 200, { filters: next }), true;
        }
        if (req.method === "POST" && p === "/api/chat/filters") {
          const b = await readJSON(req).catch(() => null);
          const f = b && bodyOk(b, ["filter"]) ? cleanFilter(b.filter) : null;
          if (!f) return send(req, res, 400,
            { error: "Invalid filter or regex" }), true;
          if (cur.filters.length >= 50)
            return send(req, res, 400, { error: "Filter limit reached" }), true;
          const next = [...cur.filters, f];
          await saveFilters(next);
          return send(req, res, 201, { filter: f, filters: next }), true;
        }
        const fm = /^\/api\/chat\/filters\/([a-z][a-f0-9]{24})$/.exec(p);
        if (fm && req.method === "PUT") {
          const b = await readJSON(req).catch(() => null);
          const f = b && bodyOk(b, ["filter"]) ? cleanFilter(b.filter) : null;
          if (!f) return send(req, res, 400,
            { error: "Invalid filter or regex" }), true;
          if (!cur.filters.some(x => x.id === fm[1]))
            return send(req, res, 404, { error: "Filter not found" }), true;
          f.id = fm[1];
          const next = cur.filters.map(x => x.id === fm[1] ? f : x);
          await saveFilters(next);
          return send(req, res, 200, { filter: f, filters: next }), true;
        }
        if (fm && req.method === "DELETE") {
          const next = cur.filters.filter(x => x.id !== fm[1]);
          await saveFilters(next);
          return send(req, res, 200, { ok: true, filters: next }), true;
        }
        return send(req, res, 404, { error: "Route not found" }), true;
      }
      if (p === "/api/chat/history" || p === "/api/chat/history/clear") {
        if (!queryKeysOk(url))
          return send(req, res, 400, { error: "Invalid query" }), true;
        let chatId = String(url.searchParams.get("chatId") || "");
        if (req.method === "POST" && p === "/api/chat/history/clear") {
          const b = await readJSON(req).catch(() => ({}));
          if (!bodyOk(b || {}, ["chatId"]))
            return send(req, res, 400, { error: "Invalid history" }), true;
          chatId = String(b.chatId || chatId);
        }
        if (chatId && !ID_RE.test(chatId))
          return send(req, res, 400, { error: "Invalid chat" }), true;
        if (req.method === "GET" && p === "/api/chat/history") {
          const rows = (await allDocs("history"))
            .filter(h => h.userId === me._id &&
              (!chatId || h.chatId === chatId))
            .sort((a, b) => b.savedAt - a.savedAt).slice(0, 200);
          return send(req, res, 200,
            { history: rows.map(historyView) }), true;
        }
        if ((req.method === "DELETE" && p === "/api/chat/history") ||
            (req.method === "POST" && p === "/api/chat/history/clear")) {
          const mine = (await allDocs("history")).filter(h =>
            h.userId === me._id && (!chatId || h.chatId === chatId));
          for (const h of mine) await deleteDoc("history", h._id);
          return send(req, res, 200,
            { ok: true, cleared: mine.length }), true;
        }
        return send(req, res, 404, { error: "Route not found" }), true;
      }

      if (req.method === "PUT" && p === "/api/chat/me") {
        const b = await readJSON(req).catch(() => null);
        if (!bodyOk(b, ["displayName", "bio", "avatarUrl",
                        "birthday", "hideBirthYear", "lastName", "music",
                        "mobile", "hideMobile", "personalChannelId",
                        "autoReplyEnabled", "autoReplyMessage"]) ||
            (b.lastName !== undefined && !str(b.lastName, 60)) ||
            (b.music !== undefined && !str(b.music, 120)) ||
            (b.mobile !== undefined && (typeof b.mobile!=="string" || !/^\+?[0-9 ]{0,18}$/.test(b.mobile))) ||
            (b.hideMobile !== undefined && typeof b.hideMobile!=="boolean") ||
            (b.personalChannelId !== undefined && b.personalChannelId!=="" && (typeof b.personalChannelId!=="string" || !ID_RE.test(b.personalChannelId))) ||
            (b.autoReplyEnabled !== undefined && typeof b.autoReplyEnabled!=="boolean") ||
            (b.autoReplyMessage !== undefined && !str(b.autoReplyMessage, 500)) ||
            (b.displayName !== undefined &&
             (!str(b.displayName, 60) || !b.displayName.trim())) ||
            (b.bio !== undefined && !str(b.bio, 160)) ||
            (b.avatarUrl !== undefined &&
             (b.avatarUrl !== "" && !validHttpsUrl(b.avatarUrl))) ||
            (b.birthday !== undefined &&
             (b.birthday !== "" && !validBirthday(b.birthday))) ||
            (b.hideBirthYear !== undefined &&
             typeof b.hideBirthYear !== "boolean"))
          return send(req, res, 400, { error: "Invalid profile" }), true;
        const fields = {};
        if (b.displayName !== undefined) fields.displayName = b.displayName.trim();
        if (b.bio !== undefined) fields.bio = b.bio.trim();
        if (b.avatarUrl !== undefined)
          fields.avatarUrl = b.avatarUrl ? b.avatarUrl.trim() : "";
        if (b.birthday !== undefined) fields.birthday = b.birthday;
        if (b.hideBirthYear !== undefined)
          fields.hideBirthYear = b.hideBirthYear;
        for (const k of ["lastName","music","mobile","personalChannelId","autoReplyMessage"])
          if (b[k] !== undefined) fields[k] = b[k].trim();
        if (b.hideMobile !== undefined) fields.hideMobile = b.hideMobile;
        if (b.autoReplyEnabled !== undefined) fields.autoReplyEnabled = b.autoReplyEnabled;
        if (fields.personalChannelId) {
          const pc = await findChat(fields.personalChannelId);
          if (!pc || pc.type!=="channel" || pc.ownerId!==me._id)
            return send(req,res,400,{error:"Pick your own channel"}),true;
        }
        await updateUser(me._id, fields);
        Object.assign(me, fields);
        return send(req, res, 200, { user: publicUser(me, true) }), true;
      }
      if (p === "/api/chat/me/posts" || p.startsWith("/api/chat/me/posts/")) {
        if (req.method === "GET" && p === "/api/chat/me/posts") {
          const rows=(await allDocs("posts")).filter(x=>x.userId===me._id).sort((a,b)=>b.createdAt-a.createdAt);
          return send(req,res,200,{posts:rows.map(x=>({id:x._id,url:x.url,text:x.text||"",archived:!!x.archived,createdAt:x.createdAt}))}),true;
        }
        if (req.method === "POST" && p === "/api/chat/me/posts") {
          const b=await readJSON(req).catch(()=>null);
          if(!bodyOk(b,["url","text"])||!validHttpsUrl(b.url||"")||(b.text!==undefined&&!str(b.text,300)))
            return send(req,res,400,{error:"Invalid post"}),true;
          const post={_id:uid("p"),userId:me._id,url:b.url.trim(),text:(b.text||"").trim(),archived:false,createdAt:now()};
          await saveDoc("posts",post);
          return send(req,res,201,{post:{id:post._id,url:post.url,text:post.text,archived:false,createdAt:post.createdAt}}),true;
        }
        const m=/^\/api\/chat\/me\/posts\/([a-z][a-f0-9]{24})$/.exec(p);
        if (m && (req.method==="PUT"||req.method==="DELETE")) {
          const post=await findDoc("posts",m[1]);
          if(!post||post.userId!==me._id) return send(req,res,404,{error:"Post not found"}),true;
          if(req.method==="DELETE"){ await deleteDoc("posts",m[1]); return send(req,res,200,{ok:true}),true; }
          const b=await readJSON(req).catch(()=>null);
          if(!bodyOk(b,["archived"])||typeof b.archived!=="boolean")
            return send(req,res,400,{error:"Invalid post"}),true;
          await updateDoc("posts",m[1],{archived:b.archived});
          return send(req,res,200,{ok:true,archived:b.archived}),true;
        }
        return send(req,res,404,{error:"Route not found"}),true;
      }
      if (req.method === "GET" && p === "/api/chat/me/gifts") {
        const rows=(await allDocs("gifts")).filter(x=>x.toId===me._id).sort((a,b)=>b.createdAt-a.createdAt);
        return send(req,res,200,{gifts:rows.map(x=>({id:x._id,name:x.name||"Gift",fromName:x.fromName||"",createdAt:x.createdAt}))}),true;
      }

      if (req.method === "GET" && p.startsWith("/api/chat/profile/id/")) {
        const nid = p.slice("/api/chat/profile/id/".length);
        if (!/^\d{9}$/.test(nid))
          return send(req, res, 400, { error: "Enter a 9-digit ID" }), true;
        const u = (await allUsers()).find(x => numericIdOf(x) === nid);
        if (!u) return send(req, res, 404, { error: "User not found" }), true;
        let channel = null;
        if (u.personalChannelId) { const c = await findChat(u.personalChannelId);
          if (c && c.type === "channel") channel = { id: c._id, title: c.title,
            avatarUrl: c.avatarUrl || "", subscribers: c.members.length,
            lastMessage: c.lastMessage || null, updatedAt: c.updatedAt }; }
        const posts = (await allDocs("posts"))
          .filter(x => x.userId === u._id && !x.archived)
          .sort((a, b) => b.createdAt - a.createdAt)
          .map(x => ({ id: x._id, url: x.url, text: x.text || "",
            createdAt: x.createdAt }));
        return send(req, res, 200,
          { user: publicUser(u, u._id === me._id), channel, posts }), true;
      }
      if (req.method === "GET" && p.startsWith("/api/chat/profile/")) {
        const uname=p.slice("/api/chat/profile/".length).toLowerCase();
        if(!USER_RE.test(uname)) return send(req,res,400,{error:"Invalid username"}),true;
        const u=await findUserByName(uname);
        if(!u) return send(req,res,404,{error:"User not found"}),true;
        let channel=null;
        if(u.personalChannelId){ const c=await findChat(u.personalChannelId);
          if(c&&c.type==="channel") channel={id:c._id,title:c.title,avatarUrl:c.avatarUrl||"",subscribers:c.members.length,lastMessage:c.lastMessage||null,updatedAt:c.updatedAt}; }
        const posts=(await allDocs("posts")).filter(x=>x.userId===u._id&&!x.archived).sort((a,b)=>b.createdAt-a.createdAt)
          .map(x=>({id:x._id,url:x.url,text:x.text||"",createdAt:x.createdAt}));
        return send(req,res,200,{user:publicUser(u,u._id===me._id),channel,posts}),true;
      }
      if (req.method === "GET" && p === "/api/chat/users") {
        if (!queryKeysOk(url)) return send(req, res, 400, { error: "Invalid query" }), true;
        const q = String(url.searchParams.get("q") || "").trim()
          .replace(/^@/, "").slice(0, 40);
        if (q.length < 2) return send(req, res, 200, { users: [] }), true;
        let rows = await searchUsers(q, me._id);
        if (/^\d{9}$/.test(q)) {
          const byId = (await allUsers())
            .filter(u => u._id !== me._id && numericIdOf(u) === q);
          rows = [...byId, ...rows.filter(u =>
            !byId.some(x => x._id === u._id))];
        }
        return send(req, res, 200,
          { users: rows.map(u => publicUser(u)) }), true;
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
        await deliverScheduled().catch(() => {});
        await ensureSaved(me._id);
        const rows = (await chatsForUser(me._id))
          .filter(c => !(c.hiddenFor || []).includes(me._id));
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
          if (isBlocked(me, other))
            return send(req, res, 403, { error: "This user is blocked" }), true;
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

      /* ---- v34: block / report / link preview / stories / calls ---- */
      if (req.method === "POST" && p === "/api/chat/block") {
        const b = await readJSON(req).catch(() => null);
        if (!bodyOk(b, ["username", "blocked"]) ||
            typeof b.blocked !== "boolean")
          return send(req, res, 400, { error: "Invalid block" }), true;
        const other = await findUserByName(String(b.username || "")
          .trim().toLowerCase().replace(/^@/, ""));
        if (!other) return send(req, res, 404, { error: "User not found" }), true;
        if (other._id === me._id)
          return send(req, res, 400, { error: "You cannot block yourself" }), true;
        let blocked = (me.blocked || []).filter(id => id !== other._id);
        if (b.blocked) blocked.push(other._id);
        await updateUser(me._id, { blocked }); me.blocked = blocked;
        return send(req, res, 200, { ok: true, blocked: b.blocked,
          username: other.username }), true;
      }
      if (req.method === "GET" && p === "/api/chat/blocked") {
        const out = [];
        for (const id of (me.blocked || [])) {
          const u = await findUserById(id);
          if (u) out.push(publicUser(u));
        }
        return send(req, res, 200, { users: out }), true;
      }
      if (req.method === "POST" && p === "/api/chat/report") {
        const b = await readJSON(req).catch(() => null);
        if (!bodyOk(b, ["targetType", "targetId", "reason"]) ||
            !["user", "chat", "message"].includes(b.targetType) ||
            typeof b.targetId !== "string" || !ID_RE.test(b.targetId) ||
            !str(b.reason, 500) || !b.reason.trim())
          return send(req, res, 400, { error: "Invalid report" }), true;
        const doc = { _id: uid("r"), reporterId: me._id,
          targetType: b.targetType, targetId: b.targetId,
          reason: b.reason.trim(), status: "open", createdAt: now() };
        await saveDoc("reports", doc);
        return send(req, res, 201, { ok: true, reportId: doc._id }), true;
      }
      if (req.method === "GET" && p === "/api/chat/link-preview") {
        if (!queryKeysOk(url))
          return send(req, res, 400, { error: "Invalid query" }), true;
        const raw = String(url.searchParams.get("url") || "").slice(0, 2048);
        let target = null;
        try { target = new URL(raw); } catch (e) {}
        const host = target ? target.hostname.toLowerCase() : "";
        const privateHost = !target || target.protocol !== "https:" ||
          target.username || target.password || host === "localhost" ||
          host.endsWith(".local") || host.endsWith(".internal") ||
          /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(":");
        if (privateHost)
          return send(req, res, 400, { error: "Only public https links" }), true;
        try {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 6000);
          const r = await fetch(target.toString(), { signal: ctrl.signal,
            redirect: "follow",
            headers: { "User-Agent": "AnKotoTv-LinkPreview/1.0" } });
          clearTimeout(timer);
          const finalHost = new URL(r.url).hostname.toLowerCase();
          if (/^\d+\.\d+\.\d+\.\d+$/.test(finalHost) ||
              finalHost === "localhost")
            return send(req, res, 400, { error: "Only public https links" }), true;
          const html = (await r.text()).slice(0, 200000);
          const pick = (re) => { const m = re.exec(html);
            return m ? m[1].replace(/&amp;/g, "&").replace(/&quot;/g, '"')
              .replace(/&#39;/g, "'").trim().slice(0, 300) : ""; };
          const title = pick(/<meta[^>]+property=["']og:title["'][^>]+content=["']([^"']+)["']/i) ||
            pick(/<title[^>]*>([^<]+)<\/title>/i);
          const description = pick(/<meta[^>]+property=["']og:description["'][^>]+content=["']([^"']+)["']/i) ||
            pick(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']+)["']/i);
          let image = pick(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i);
          if (image && !image.startsWith("https://")) image = "";
          return send(req, res, 200, { url: target.toString(),
            host, title: title || host, description, image }), true;
        } catch (e) {
          return send(req, res, 200, { url: target.toString(), host,
            title: host, description: "", image: "" }), true;
        }
      }
      if (req.method === "GET" && p === "/api/chat/stories") {
        const mine = await chatsForUser(me._id);
        const contacts = new Set([me._id]);
        mine.forEach(c => c.members.forEach(id => contacts.add(id)));
        const rows = (await allDocs("stories"))
          .filter(st => st.expiresAt > now() && contacts.has(st.userId) &&
            !(me.blocked || []).includes(st.userId))
          .sort((a, b) => b.createdAt - a.createdAt);
        return send(req, res, 200,
          { stories: rows.map(st => storyView(st, me._id)) }), true;
      }
      if (req.method === "POST" && p === "/api/chat/stories") {
        const b = await readJSON(req).catch(() => null);
        if (!bodyOk(b, ["text", "url", "kind"]) ||
            !["text", "photo"].includes(b.kind || "text") ||
            (b.text !== undefined && !str(b.text, 300)) ||
            (b.kind === "photo" && !validHttpsUrl(b.url || "")) ||
            (b.kind !== "photo" && !(b.text || "").trim()))
          return send(req, res, 400, { error: "Invalid story" }), true;
        const doc = { _id: uid("t"), userId: me._id,
          username: me.username, displayName: me.displayName,
          avatarUrl: me.avatarUrl || "", kind: b.kind || "text",
          text: (b.text || "").trim(),
          url: b.kind === "photo" ? b.url.trim() : "",
          seenBy: [me._id], createdAt: now(),
          expiresAt: now() + 24 * 3600 * 1000 };
        await saveDoc("stories", doc);
        return send(req, res, 201, { story: storyView(doc, me._id) }), true;
      }
      const storyMatch = /^\/api\/chat\/stories\/([a-z][a-f0-9]{24})(\/view)?$/.exec(p);
      if (storyMatch && req.method === "POST" && storyMatch[2] === "/view") {
        const st = await findDoc("stories", storyMatch[1]);
        if (!st || st.expiresAt <= now())
          return send(req, res, 404, { error: "Story not found" }), true;
        if (ghostOf(me).dontReadStories && st.userId !== me._id)
          return send(req, res, 200,
            { story: storyView(st, me._id), ghost: true }), true;
        const seenBy = [...new Set([...(st.seenBy || []), me._id])];
        await updateDoc("stories", st._id, { seenBy }); st.seenBy = seenBy;
        return send(req, res, 200, { story: storyView(st, me._id) }), true;
      }
      if (storyMatch && req.method === "DELETE" && !storyMatch[2]) {
        const st = await findDoc("stories", storyMatch[1]);
        if (!st || st.userId !== me._id)
          return send(req, res, 403, { error: "Only your own story" }), true;
        await deleteDoc("stories", st._id);
        return send(req, res, 200, { ok: true }), true;
      }
      if (req.method === "POST" && p === "/api/chat/calls") {
        const b = await readJSON(req).catch(() => null);
        if (!bodyOk(b, ["username", "mode", "offer"]) ||
            !["voice", "video"].includes(b.mode) ||
            !isPlainObject(b.offer) || typeof b.offer.sdp !== "string" ||
            b.offer.sdp.length > 30000 || b.offer.type !== "offer")
          return send(req, res, 400, { error: "Invalid call" }), true;
        const other = await findUserByName(String(b.username || "")
          .trim().toLowerCase().replace(/^@/, ""));
        if (!other) return send(req, res, 404, { error: "User not found" }), true;
        if (other._id === me._id)
          return send(req, res, 400, { error: "You cannot call yourself" }), true;
        if (isBlocked(me, other))
          return send(req, res, 403, { error: "This user is blocked" }), true;
        const doc = { _id: uid("k"), fromId: me._id, toId: other._id,
          fromName: me.displayName, toName: other.displayName,
          mode: b.mode, status: "ringing",
          offer: { type: "offer", sdp: b.offer.sdp }, answer: null,
          iceFrom: [], iceTo: [], createdAt: now(), updatedAt: now() };
        await saveDoc("calls", doc);
        return send(req, res, 201, { call: callView(doc, me._id) }), true;
      }
      if (req.method === "GET" && p === "/api/chat/calls/incoming") {
        const rows = (await allDocs("calls"))
          .filter(c => c.toId === me._id && c.status === "ringing" &&
            now() - c.createdAt < 90000)
          .sort((a, b) => b.createdAt - a.createdAt);
        return send(req, res, 200,
          { calls: rows.map(c => callView(c, me._id)) }), true;
      }
      const callMatch = /^\/api\/chat\/calls\/([a-z][a-f0-9]{24})(\/(answer|ice|end|reject))?$/.exec(p);
      if (callMatch) {
        const call = await findDoc("calls", callMatch[1]);
        if (!call || (call.fromId !== me._id && call.toId !== me._id))
          return send(req, res, 404, { error: "Call not found" }), true;
        const sub = callMatch[2] || "";
        if (req.method === "GET" && !sub)
          return send(req, res, 200, { call: callView(call, me._id) }), true;
        if (req.method === "POST" && sub === "/answer") {
          if (call.toId !== me._id)
            return send(req, res, 403, { error: "Only the receiver can answer" }), true;
          const b = await readJSON(req).catch(() => null);
          if (!bodyOk(b, ["answer"]) || !isPlainObject(b.answer) ||
              b.answer.type !== "answer" || typeof b.answer.sdp !== "string" ||
              b.answer.sdp.length > 30000)
            return send(req, res, 400, { error: "Invalid answer" }), true;
          const fields = { answer: { type: "answer", sdp: b.answer.sdp },
            status: "connected", updatedAt: now() };
          await updateDoc("calls", call._id, fields); Object.assign(call, fields);
          return send(req, res, 200, { call: callView(call, me._id) }), true;
        }
        if (req.method === "POST" && sub === "/ice") {
          const b = await readJSON(req).catch(() => null);
          if (!bodyOk(b, ["candidate"]) || !isPlainObject(b.candidate) ||
              typeof b.candidate.candidate !== "string" ||
              b.candidate.candidate.length > 2000)
            return send(req, res, 400, { error: "Invalid candidate" }), true;
          const key = call.fromId === me._id ? "iceFrom" : "iceTo";
          const list = [...(call[key] || []), {
            candidate: b.candidate.candidate,
            sdpMid: b.candidate.sdpMid || null,
            sdpMLineIndex: b.candidate.sdpMLineIndex ?? null }].slice(-100);
          await updateDoc("calls", call._id, { [key]: list, updatedAt: now() });
          call[key] = list;
          return send(req, res, 200, { ok: true }), true;
        }
        if (req.method === "POST" && (sub === "/end" || sub === "/reject")) {
          const status = sub === "/reject" ? "rejected" : "ended";
          await updateDoc("calls", call._id, { status, updatedAt: now() });
          call.status = status;
          return send(req, res, 200, { call: callView(call, me._id) }), true;
        }
      }
      if (req.method === "GET" && p === "/api/chat/scheduled") {
        const rows = (await allDocs("scheduled"))
          .filter(x => x.senderId === me._id)
          .sort((a, b) => a.sendAt - b.sendAt);
        return send(req, res, 200, { scheduled: rows.map(x => ({
          id: x._id, chatId: x.chatId, text: x.text, sendAt: x.sendAt })) }), true;
      }
      const schedMatch = /^\/api\/chat\/scheduled\/([a-z][a-f0-9]{24})$/.exec(p);
      if (schedMatch && req.method === "DELETE") {
        const item = await findDoc("scheduled", schedMatch[1]);
        if (!item || item.senderId !== me._id)
          return send(req, res, 404, { error: "Scheduled message not found" }), true;
        await deleteDoc("scheduled", item._id);
        return send(req, res, 200, { ok: true }), true;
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

        if (req.method === "POST" && sub === "/avatar") {
          if ((chat.type !== "group" && chat.type !== "channel") ||
              chat.ownerId !== me._id)
            return send(req, res, 403,
              { error: "Only the owner can change this picture" }), true;
          const b = await readJSON(req).catch(() => null);
          if (!bodyOk(b, ["avatarUrl"]) ||
              (b.avatarUrl !== "" && !validHttpsUrl(b.avatarUrl)))
            return send(req, res, 400, { error: "Invalid picture" }), true;
          const avatarUrl = b.avatarUrl ? b.avatarUrl.trim() : "";
          await updateChat(chat._id, { avatarUrl }); chat.avatarUrl = avatarUrl;
          return send(req, res, 200,
            { chat: await chatView(chat, me._id) }), true;
        }
        if (req.method === "POST" && sub === "/leave") {
          if (chat.type !== "group" && chat.type !== "channel")
            return send(req, res, 400,
              { error: "You cannot leave this chat" }), true;
          if (chat.ownerId === me._id)
            return send(req, res, 400, { error:
              "You are the owner — delete the " + chat.type + " instead" }), true;
          chat.members = chat.members.filter(id => id !== me._id);
          await updateChat(chat._id, { members: chat.members });
          return send(req, res, 200, { ok: true, left: true }), true;
        }
        if (req.method === "POST" && sub === "/clear") {
          const b = await readJSON(req).catch(() => ({}));
          if (!bodyOk(b || {}, ["scope"]) ||
              (b.scope !== undefined && !["me", "everyone"].includes(b.scope)))
            return send(req, res, 400, { error: "Invalid clear" }), true;
          if (b.scope === "everyone") {
            const allowed = chat.type === "dm" || chat.type === "saved" ||
              chat.ownerId === me._id;
            if (!allowed) return send(req, res, 403,
              { error: "Only the owner can clear for everyone" }), true;
            const all = await allMessagesIn(chat._id);
            await hardDeleteMessages(chat, all, { skipHistory: true });
            await updateChat(chat._id, { clearedBefore: {}, pinned: null });
            return send(req, res, 200,
              { ok: true, cleared: all.length, scope: "everyone" }), true;
          }
          const clearedBefore = Object.assign({}, chat.clearedBefore || {});
          clearedBefore[me._id] = now();
          await updateChat(chat._id, { clearedBefore });
          return send(req, res, 200, { ok: true, scope: "me" }), true;
        }
        if ((req.method === "POST" && sub === "/deletechat") ||
            (req.method === "DELETE" && sub === "")) {
          const b = req.method === "POST"
            ? await readJSON(req).catch(() => ({})) : { scope: "everyone" };
          if (!bodyOk(b || {}, ["scope"]) ||
              (b.scope !== undefined && !["me", "everyone"].includes(b.scope)))
            return send(req, res, 400, { error: "Invalid delete" }), true;
          const scope = b.scope || "me";
          if (chat.type === "saved")
            return send(req, res, 400,
              { error: "Saved Messages cannot be deleted — clear it instead" }), true;
          if (scope === "everyone") {
            if ((chat.type === "group" || chat.type === "channel") &&
                chat.ownerId !== me._id)
              return send(req, res, 403,
                { error: "Only the owner can delete this " + chat.type }), true;
            const all = await allMessagesIn(chat._id);
            const ids = all.map(m => m._id);
            for (const m of all) await cleanupMedia(m.url, ids);
            for (const m of all) await deleteMessageDoc(m._id);
            await deleteChatDoc(chat._id);
            return send(req, res, 200,
              { ok: true, deleted: true, scope: "everyone" }), true;
          }
          const hiddenFor = [...new Set([...(chat.hiddenFor || []), me._id])];
          const clearedBefore = Object.assign({}, chat.clearedBefore || {});
          clearedBefore[me._id] = now();
          await updateChat(chat._id, { hiddenFor, clearedBefore });
          return send(req, res, 200, { ok: true, scope: "me" }), true;
        }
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
        if (req.method === "POST" && sub === "/prefs") {
          const b = await readJSON(req).catch(() => null);
          if (!bodyOk(b, ["muted", "archived"]) ||
              (b.muted !== undefined && typeof b.muted !== "boolean") ||
              (b.archived !== undefined && typeof b.archived !== "boolean"))
            return send(req, res, 400, { error: "Invalid preferences" }), true;
          const fields = {};
          if (b.muted !== undefined) {
            fields.mutedFor = b.muted
              ? [...new Set([...(chat.mutedFor || []), me._id])]
              : (chat.mutedFor || []).filter(id => id !== me._id);
          }
          if (b.archived !== undefined) {
            fields.archivedFor = b.archived
              ? [...new Set([...(chat.archivedFor || []), me._id])]
              : (chat.archivedFor || []).filter(id => id !== me._id);
          }
          await updateChat(chat._id, fields); Object.assign(chat, fields);
          return send(req, res, 200,
            { chat: await chatView(chat, me._id) }), true;
        }
        if (req.method === "POST" && sub === "/schedule") {
          if (chat.type === "channel" && chat.ownerId !== me._id)
            return send(req, res, 403,
              { error: "Only the channel owner can post here" }), true;
          const b = await readJSON(req).catch(() => null);
          if (!bodyOk(b, ["text", "sendAt"]) || !str(b.text, 4000) ||
              !b.text.trim() || typeof b.sendAt !== "number" ||
              b.sendAt < now() + 3000 || b.sendAt > now() + 366 * 24 * 3600 * 1000)
            return send(req, res, 400,
              { error: "Pick a future time for the message" }), true;
          const doc = { _id: uid("q"), chatId: chat._id,
            senderId: me._id, text: b.text.trim(), sendAt: b.sendAt,
            createdAt: now() };
          await saveDoc("scheduled", doc);
          return send(req, res, 201, { scheduled: { id: doc._id,
            chatId: doc.chatId, text: doc.text, sendAt: doc.sendAt } }), true;
        }
        if (req.method === "POST" && sub === "/read") {
          const b = await readJSON(req).catch(() => ({}));
          const interact = !!(b && b.interact === true);
          const g = ghostOf(me);
          if (g.dontRead && !(interact && g.readOnInteract) &&
              !(b && b.force === true))
            return send(req, res, 200,
              { ok: true, ghost: true, marked: false }), true;
          await markRead(chat._id, me._id);
          return send(req, res, 200, { ok: true, marked: true }), true;
        }
        if (req.method === "POST" && sub === "/typing") {
          if (ghostOf(me).dontSendTyping)
            return send(req, res, 200, { ok: true, ghost: true }), true;
          if (!typing.has(chat._id)) typing.set(chat._id, new Map());
          typing.get(chat._id).set(me._id, now() + 6000);
          return send(req, res, 200, { ok: true }), true;
        }
        if (req.method === "GET" && sub === "/messages") {
          await deliverScheduled().catch(() => {});
          if (!queryKeysOk(url))
            return send(req, res, 400, { error: "Invalid query" }), true;
          const rawBefore = url.searchParams.get("before");
          const rawLimit = url.searchParams.get("limit");
          if ((rawBefore !== null && !/^\d{1,16}$/.test(rawBefore)) ||
              (rawLimit !== null && !/^\d{1,3}$/.test(rawLimit)))
            return send(req, res, 400, { error: "Invalid paging" }), true;
          const limit = Math.min(100, Math.max(1,
            parseInt(rawLimit || "50", 10) || 50));
          if (url.searchParams.get("read") === "1")
            await markRead(chat._id, me._id);
          const rows = await messagesIn(chat._id,
            rawBefore ? parseInt(rawBefore, 10) : null, limit, me._id,
            (chat.clearedBefore || {})[me._id] || 0);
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
          if (chat.type === "dm") {
            const otherId = chat.members.find(id => id !== me._id);
            const other = otherId ? await findUserById(otherId) : null;
            if (other && isBlocked(me, other))
              return send(req, res, 403, { error: "This user is blocked" }), true;
          }
          const b = await readJSON(req).catch(() => null);
          if (!bodyOk(b, ["text", "kind", "url", "fileName", "size", "replyTo", "sticker", "pollQuestion", "pollOptions"]))
            return send(req, res, 400, { error: "Invalid message" }), true;
          const kind = b.kind || "text";
          if (!["text", "photo", "video", "file", "audio", "sticker", "gif", "poll"].includes(kind))
            return send(req, res, 400, { error: "Invalid kind" }), true;
          const text = b.text === undefined ? "" : b.text;
          if (!str(text, 4000))
            return send(req, res, 400, { error: "Message too long" }), true;
          let msgUrl = "";
          let stickerId = "";
          let poll = null;
          if (kind === "poll") {
            if (chat.type === "dm" || chat.type === "saved")
              return send(req, res, 400,
                { error: "Polls are for groups and channels" }), true;
            if (!str(b.pollQuestion, 300) || !b.pollQuestion.trim() ||
                !Array.isArray(b.pollOptions) || b.pollOptions.length < 2 ||
                b.pollOptions.length > 10 ||
                b.pollOptions.some(x => !str(x, 100) || !x.trim()))
              return send(req, res, 400, { error: "Invalid poll" }), true;
            poll = { question: b.pollQuestion.trim(),
              options: b.pollOptions.map(x => ({ text: x.trim(), votes: [] })),
              closed: false };
          }
          if (kind === "gif") {
            if (typeof b.sticker !== "string" || !GIF_IDS.has(b.sticker))
              return send(req, res, 400, { error: "Unknown GIF" }), true;
            stickerId = b.sticker;
          }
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
          } else if (kind !== "gif" && b.sticker !== undefined && b.sticker !== null && b.sticker !== "") {
            return send(req, res, 400, { error: "Invalid sticker" }), true;
          }
          if (kind !== "text" && kind !== "poll" && !(kind === "sticker" && stickerId) && kind !== "gif") {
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
            replyTo, forwardedFrom: "", edited: false, deleted: false, deletedFor: [],
            reactions: {}, poll,
            readBy: [me._id], createdAt: now() };
          await saveMessage(msg);
          if (ghostOf(me).readOnInteract)
            await markRead(chat._id, me._id).catch(() => {});
          const preview = previewFor(kind, msg.text);
          await updateChat(chat._id, { updatedAt: msg.createdAt, hiddenFor: [],
            lastMessage: { text: preview, senderId: me._id,
              senderName: me.displayName, createdAt: msg.createdAt } });
          const tmap = typing.get(chat._id);
          if (tmap) tmap.delete(me._id);
          if (chat.type==="dm") {
            const otherId=chat.members.find(id=>id!==me._id);
            const other=otherId?await findUserById(otherId):null;
            if(other&&other.autoReplyEnabled&&other.autoReplyMessage&&!msg.autoReply){
              const auto={_id:uid("m"),chatId:chat._id,senderId:other._id,
                senderName:other.displayName,text:other.autoReplyMessage,kind:"text",
                url:"",sticker:"",fileName:"",size:0,replyTo:null,forwardedFrom:"",
                edited:false,deleted:false,deletedFor:[],reactions:{},poll:null,
                autoReply:true,readBy:[other._id],createdAt:now()+1};
              await saveMessage(auto);
              await updateChat(chat._id,{updatedAt:auto.createdAt,
                lastMessage:{text:previewFor("text",auto.text),senderId:other._id,
                  senderName:other.displayName,createdAt:auto.createdAt}});
            }
          }
          return send(req, res, 201, { message: messageView(msg) }), true;
        }
        return send(req, res, 404, { error: "Route not found" }), true;
      }

      if (req.method === "POST" && p === "/api/chat/messages/delete") {
        const b = await readJSON(req).catch(() => null);
        if (!bodyOk(b, ["ids", "scope"]) || !Array.isArray(b.ids) ||
            b.ids.length < 1 || b.ids.length > 100 ||
            b.ids.some(x => typeof x !== "string" || !ID_RE.test(x)) ||
            !["me", "everyone"].includes(b.scope))
          return send(req, res, 400, { error: "Invalid delete" }), true;
        const ids = [...new Set(b.ids)];
        let deleted = 0, skipped = 0;
        const byChat = new Map();
        for (const id of ids) {
          const msg = await findMessage(id);
          if (!msg) { skipped++; continue; }
          const chat = await findChat(msg.chatId);
          if (!chat || !chat.members.includes(me._id)) { skipped++; continue; }
          if (b.scope === "everyone") {
            if (!canDeleteEveryone(chat, msg, me._id)) { skipped++; continue; }
            if (!byChat.has(chat._id)) byChat.set(chat._id, { chat, msgs: [] });
            byChat.get(chat._id).msgs.push(msg); deleted++;
          } else {
            const deletedFor = [...new Set([...(msg.deletedFor || []), me._id])];
            await updateMessage(msg._id, { deletedFor }); deleted++;
          }
        }
        for (const { chat, msgs } of byChat.values())
          await hardDeleteMessages(chat, msgs);
        return send(req, res, 200,
          { ok: true, deleted, skipped, scope: b.scope }), true;
      }
      const msgMatch = /^\/api\/chat\/messages\/([a-z][a-f0-9]{24})(\/forward|\/delete|\/react|\/vote|\/closepoll)?$/.exec(p);
      if (msgMatch && req.method === "POST" &&
          ["/react", "/vote", "/closepoll"].includes(msgMatch[2])) {
        const msg = await findMessage(msgMatch[1]);
        if (!msg || msg.deleted)
          return send(req, res, 404, { error: "Message not found" }), true;
        const chat = await findChat(msg.chatId);
        if (!chat || !chat.members.includes(me._id))
          return send(req, res, 403, { error: "You are not in that chat" }), true;
        const b = await readJSON(req).catch(() => null);
        if (msgMatch[2] === "/react") {
          if (!bodyOk(b, ["emoji"]) || !REACTIONS.includes(b.emoji))
            return send(req, res, 400, { error: "Invalid reaction" }), true;
          const reactions = Object.assign({}, msg.reactions || {});
          const list = reactions[b.emoji] || [];
          reactions[b.emoji] = list.includes(me._id)
            ? list.filter(id => id !== me._id) : [...list, me._id];
          if (!reactions[b.emoji].length) delete reactions[b.emoji];
          await updateMessage(msg._id, { reactions }); msg.reactions = reactions;
          if (ghostOf(me).readOnInteract)
            await markRead(chat._id, me._id).catch(() => {});
          return send(req, res, 200, { message: messageView(msg) }), true;
        }
        if (!msg.poll)
          return send(req, res, 400, { error: "This is not a poll" }), true;
        if (msgMatch[2] === "/closepoll") {
          if (msg.senderId !== me._id && chat.ownerId !== me._id)
            return send(req, res, 403,
              { error: "Only the poll creator or owner can close it" }), true;
          const poll = Object.assign({}, msg.poll, { closed: true });
          await updateMessage(msg._id, { poll }); msg.poll = poll;
          return send(req, res, 200, { message: messageView(msg) }), true;
        }
        if (!bodyOk(b, ["optionIndex"]) ||
            !Number.isInteger(b.optionIndex) ||
            b.optionIndex < 0 || b.optionIndex >= msg.poll.options.length)
          return send(req, res, 400, { error: "Invalid vote" }), true;
        if (msg.poll.closed)
          return send(req, res, 400, { error: "This poll is closed" }), true;
        const poll = { question: msg.poll.question, closed: false,
          options: msg.poll.options.map((o, i) => ({ text: o.text,
            votes: i === b.optionIndex
              ? [...new Set([...(o.votes || []), me._id])]
              : (o.votes || []).filter(id => id !== me._id) })) };
        await updateMessage(msg._id, { poll }); msg.poll = poll;
        return send(req, res, 200, { message: messageView(msg) }), true;
      }
      if (msgMatch && req.method === "POST" && msgMatch[2] === "/forward") {
        const msg = await findMessage(msgMatch[1]);
        if (!msg || msg.deleted)
          return send(req, res, 404, { error: "Message not found" }), true;
        const source = await findChat(msg.chatId);
        if (!source || !source.members.includes(me._id))
          return send(req, res, 403,
            { error: "You are not in that chat" }), true;
        const b = await readJSON(req).catch(() => null);
        if (!bodyOk(b, ["toChatId", "hideAuthor", "hideCaption"]) ||
            typeof b.toChatId !== "string" || !ID_RE.test(b.toChatId) ||
            (b.hideAuthor !== undefined && typeof b.hideAuthor !== "boolean") ||
            (b.hideCaption !== undefined && typeof b.hideCaption !== "boolean"))
          return send(req, res, 400, { error: "Choose a chat" }), true;
        const target = await findChat(b.toChatId);
        if (!target || !target.members.includes(me._id))
          return send(req, res, 403,
            { error: "Join that chat first" }), true;
        if (target.type === "channel" && target.ownerId !== me._id)
          return send(req, res, 403,
            { error: "Only the channel owner can post there" }), true;
        const hideCaption = !!b.hideCaption &&
          ["photo","video","file","audio","sticker","gif"].includes(msg.kind);
        const copy = { _id: uid("m"), chatId: target._id, senderId: me._id,
          senderName: me.displayName,
          text: hideCaption ? "" : (msg.text || ""),
          kind: msg.kind || "text", url: msg.url || "",
          sticker: msg.sticker || "", fileName: msg.fileName || "",
          size: msg.size || 0, replyTo: null,
          forwardedFrom: b.hideAuthor ? ""
            : (msg.forwardedFrom || msg.senderName || ""),
          edited: false, deleted: false, deletedFor: [], readBy: [me._id],
          reactions: {}, poll: msg.poll ? { question: msg.poll.question,
            options: msg.poll.options.map(o => ({ text: o.text, votes: [] })),
            closed: false } : null,
          createdAt: now() };
        await saveMessage(copy);
        await updateChat(target._id, { updatedAt: copy.createdAt, hiddenFor: [],
          lastMessage: { text: previewFor(copy.kind, copy.text),
            senderId: me._id, senderName: me.displayName,
            createdAt: copy.createdAt } });
        return send(req, res, 201, { message: messageView(copy),
          chat: await chatView(target, me._id) }), true;
      }
      if (msgMatch && req.method === "POST" && msgMatch[2] === "/delete") {
        const msg = await findMessage(msgMatch[1]);
        if (!msg) return send(req, res, 404, { error: "Message not found" }), true;
        const chat = await findChat(msg.chatId);
        if (!chat || !chat.members.includes(me._id))
          return send(req, res, 403, { error: "You are not in that chat" }), true;
        const b = await readJSON(req).catch(() => ({}));
        if (!bodyOk(b || {}, ["scope"]) ||
            (b.scope !== undefined && !["me", "everyone"].includes(b.scope)))
          return send(req, res, 400, { error: "Invalid delete" }), true;
        const scope = b.scope || "everyone";
        if (scope === "me") {
          const deletedFor = [...new Set([...(msg.deletedFor || []), me._id])];
          await updateMessage(msg._id, { deletedFor });
          return send(req, res, 200, { ok: true, scope: "me" }), true;
        }
        if (!canDeleteEveryone(chat, msg, me._id))
          return send(req, res, 403,
            { error: "You can only delete your own messages for everyone" }), true;
        await hardDeleteMessages(chat, [msg]);
        return send(req, res, 200, { ok: true, scope: "everyone",
          permanent: true }), true;
      }
      if (msgMatch && !msgMatch[2] &&
          (req.method === "PUT" || req.method === "DELETE")) {
        const msg = await findMessage(msgMatch[1]);
        if (!msg) return send(req, res, 404, { error: "Message not found" }), true;
        if (req.method === "DELETE") {
          const chat = await findChat(msg.chatId);
          if (!chat || !chat.members.includes(me._id) ||
              !canDeleteEveryone(chat, msg, me._id))
            return send(req, res, 403,
              { error: "You can only delete your own messages for everyone" }), true;
          await hardDeleteMessages(chat, [msg]);
          return send(req, res, 200, { ok: true, permanent: true }), true;
        }
        if (msg.senderId !== me._id)
          return send(req, res, 403,
            { error: "You can only change your own messages" }), true;
        const b = await readJSON(req).catch(() => null);
        if (!bodyOk(b, ["text"]) || !str(b.text, 4000) || !b.text.trim())
          return send(req, res, 400, { error: "Invalid text" }), true;
        const editChat = await findChat(msg.chatId);
        if (editChat && msg.text !== b.text.trim())
          await saveHistorySnapshots(editChat, msg, "edited", b.text.trim())
            .catch(() => {});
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
