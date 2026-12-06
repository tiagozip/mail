import * as openpgp from "openpgp";
import {
  authenticate,
  clearCookie,
  createSession,
  destroySession,
  requireOrigin,
  sessionCookie,
  sha256Hex,
} from "./auth.js";
import {
  byodIngest,
  checkRelayHealth,
  decryptRelaySecret,
  encryptSecret,
  generateRelaySecret,
  RELAY_DEPLOY_URL,
  relayConfigToken,
  sendVerifyProbe,
  verifyRelay,
} from "./byod.js";
import { calendarFeed, dueReminder, routeCalendar } from "./calendar.js";
import { encryptBytes, encryptText, tryDecryptBytes, tryDecryptText } from "./crypto.js";
import { checkOwnership, checkSendingDns, lookupMx } from "./domains.js";
import {
  filterMatches,
  loadFilters,
  MAX_FILTERS,
  messageFields,
  validateFilter,
} from "./filters.js";
import { brandLogo, gravatarFace, proxyImage, proxyUrl } from "./img.js";
import { handleMcp } from "./mcp.js";
import {
  authorizeUrl,
  challengeFor,
  endSessionUrl,
  exchangeCode,
  randomVerifier,
  userInfo,
  verifyIdToken,
} from "./oidc.js";
import { isAllowedPushEndpoint } from "./push.js";
import { clientIp, consume, enforce, tooMany, withRateLimitHeaders } from "./ratelimit.js";
import { sanitizeEmailHtml, stripTrackers } from "./sanitize.js";
import { sendMessage } from "./send.js";
import {
  attKey,
  bumpContact,
  deleteMessageRow,
  FOLDERS,
  htmlKey,
  insertMessage,
  recordChange,
  recordChanges,
  updateStorage,
  userStorageQuota,
  validateLabelRule,
} from "./store.js";
import { opensFor } from "./track.js";
import {
  chunk,
  clampInt,
  error,
  isValidEmail,
  json,
  normalizeAddr,
  now,
  parseCookies,
  randomToken,
  snippetFrom,
  uuid,
} from "./util.js";

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return {};
  }
}

function isSecure(request) {
  return new URL(request.url).protocol === "https:";
}

const SQL_VARS = 90;

const AVATAR_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
  "image/avif",
]);

const INLINE_SAFE_TYPES = new Set([
  ...AVATAR_TYPES,
  "image/bmp",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "application/pdf",
]);

function listItem(row) {
  return {
    id: row.id,
    threadId: row.thread_id,
    folder: row.folder,
    folderId: row.folder_id || null,
    deliveredTo: row.delivered_to || null,
    from: { address: row.from_addr, name: row.from_name },
    to: JSON.parse(row.to_json || "[]"),
    subject: row.subject,
    snippet: row.snippet,
    snippetEnc: row.snippet_enc || null,
    date: row.date,
    isRead: !!row.is_read,
    isStarred: !!row.is_starred,
    isDraft: !!row.is_draft,
    hasAttachments: !!row.has_attachments,
    pgp: !!row.pgp,
    authStatus: row.auth_status || "none",
    snoozeUntil: row.snooze_until || null,
  };
}

async function withLabels(env, userId, items) {
  if (!items.length) return items;
  const byMsg = {};
  for (const ids of chunk(
    items.map((i) => i.id),
    SQL_VARS,
  )) {
    const ph = ids.map(() => "?").join(",");
    const res = await env.DB.prepare(
      `SELECT ml.message_id, l.id, l.name, l.color FROM message_labels ml JOIN labels l ON l.id = ml.label_id WHERE l.user_id = ? AND ml.message_id IN (${ph})`,
    )
      .bind(userId, ...ids)
      .all();
    for (const r of res.results || []) {
      (byMsg[r.message_id] ||= []).push({ id: r.id, name: r.name, color: r.color });
    }
  }
  for (const i of items) i.labels = byMsg[i.id] || [];
  return items;
}

async function attachSenderAvatars(env, items) {
  const list = (items || []).filter(Boolean);
  const addrs = [...new Set(list.map((i) => i.from?.address?.toLowerCase()).filter(Boolean))];
  if (!addrs.length) return items;
  const map = {};
  for (const batch of chunk(addrs, SQL_VARS)) {
    const ph = batch.map(() => "?").join(",");
    const res = await env.DB.prepare(
      `SELECT a.address, COALESCE(a.avatar_url, u.avatar_url) AS avatar_url FROM addresses a JOIN users u ON u.id = a.user_id WHERE lower(a.address) IN (${ph}) AND COALESCE(a.avatar_url, u.avatar_url) IS NOT NULL`,
    )
      .bind(...batch)
      .all();
    for (const r of res.results || []) map[r.address.toLowerCase()] = r.avatar_url;
  }
  const hashes = {};
  await Promise.all(
    addrs.map(async (a) => {
      const buf = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(a.trim().toLowerCase()),
      );
      hashes[a] = [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
    }),
  );
  for (const i of list) {
    if (!i.from?.address) continue;
    const a = i.from.address.toLowerCase();
    if (map[a]) i.from.avatar = map[a];
    i.from.hash = hashes[a];
  }
  return items;
}

function redirectTo(dest, extraHeaders) {
  const headers = extraHeaders instanceof Headers ? extraHeaders : new Headers(extraHeaders || {});
  headers.set("location", dest);
  return new Response(null, { status: 302, headers });
}

function oidcFlowCookie(state, secure) {
  const attrs = [`oidcflow=${state}`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=600"];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

function clearOidcFlowCookie(secure) {
  const attrs = ["oidcflow=", "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (secure) attrs.push("Secure");
  return attrs.join("; ");
}

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function oidcLogin(request, env) {
  const url = new URL(request.url);
  const native = url.searchParams.get("native") === "1";
  const redirectUri = `${url.origin}/api/auth/callback`;
  const state = randomToken(16);
  const nonce = randomToken(16);
  const verifier = randomVerifier();
  const challenge = await challengeFor(verifier);
  await env.KV.put(`oauthflow:${state}`, JSON.stringify({ verifier, nonce, redirectUri, native }), {
    expirationTtl: 600,
  });
  const dest = await authorizeUrl(env, { redirectUri, state, nonce, challenge });
  return redirectTo(dest, { "set-cookie": oidcFlowCookie(state, isSecure(request)) });
}

async function oidcCallback(request, env) {
  const url = new URL(request.url);
  const home = `${url.origin}/`;
  const params = url.searchParams;
  const secure = isSecure(request);
  const clearFlow = clearOidcFlowCookie(secure);
  const fail = (reason) => redirectTo(`${home}?auth_error=${reason}`, { "set-cookie": clearFlow });
  const errParam = params.get("error");
  if (errParam)
    return redirectTo(`${home}?auth_error=${encodeURIComponent(errParam)}`, {
      "set-cookie": clearFlow,
    });
  const state = params.get("state");
  const code = params.get("code");
  if (!state || !code) return fail("invalid_request");
  const flowCookie = parseCookies(request).oidcflow;
  if (!flowCookie || !safeEqual(flowCookie, state)) return fail("invalid_request");
  const raw = await env.KV.get(`oauthflow:${state}`);
  if (!raw) return fail("expired");
  await env.KV.delete(`oauthflow:${state}`);
  const flow = JSON.parse(raw);
  try {
    const tokens = await exchangeCode(env, {
      code,
      redirectUri: flow.redirectUri,
      verifier: flow.verifier,
    });
    const verified = await verifyIdToken(env, tokens.id_token, flow.nonce);
    let claims = verified;
    if (tokens.access_token) {
      try {
        const info = await userInfo(env, tokens.access_token);
        if (String(info.sub) === String(verified.sub)) claims = { ...verified, ...info };
      } catch (infoErr) {
        console.error("oidc userinfo error (non-fatal)", infoErr?.message || infoErr);
      }
    }
    const user = await upsertOidcUser(env, { ...claims, sub: verified.sub });
    const token = await createSession(env, user.id, { idToken: tokens.id_token || null });
    if (flow.native) {
      const oneTime = randomToken(32);
      await env.KV.put(`nativeauth:${oneTime}`, JSON.stringify({ userId: user.id }), {
        expirationTtl: 120,
      });
      return redirectTo(`${url.origin}/app/auth?code=${oneTime}`, { "set-cookie": clearFlow });
    }
    const headers = new Headers();
    headers.append("set-cookie", clearFlow);
    headers.append("set-cookie", sessionCookie(token, secure));
    return redirectTo(home, headers);
  } catch (e) {
    console.error("oidc callback error", e?.stack || e);
    const detail = encodeURIComponent(String(e?.message || e).slice(0, 200));
    return redirectTo(`${home}?auth_error=signin_failed&detail=${detail}`, {
      "set-cookie": clearFlow,
    });
  }
}

async function nativeExchange(request, env) {
  const body = await readJson(request);
  const code = String(body.code || "");
  if (!code) return error(400, "missing code");
  const raw = await env.KV.get(`nativeauth:${code}`);
  if (!raw) return error(400, "invalid or expired code");
  await env.KV.delete(`nativeauth:${code}`);
  const { userId } = JSON.parse(raw);
  const user = await env.DB.prepare("SELECT id, address FROM users WHERE id = ?")
    .bind(userId)
    .first();
  if (!user) return error(400, "user not found");
  const key = `emk_${randomToken(20)}`;
  const prefix = key.slice(0, 12);
  const keyHash = await sha256Hex(key);
  await env.DB.prepare(
    "INSERT INTO api_keys (id, user_id, name, key_hash, prefix, created_at) VALUES (?,?,?,?,?,?)",
  )
    .bind(uuid(), userId, "Android app", keyHash, prefix, now())
    .run();
  return json({ apiKey: key, address: user.address });
}

async function upsertOidcUser(env, claims) {
  const sub = String(claims.sub);
  const base = claims.preferred_username || claims.email?.split("@")[0] || sub;
  const requested = normalizeAddr(base).replace(/[^a-z0-9._-]/g, "") || `user${sub.slice(0, 8)}`;
  const displayName = String(claims.name || requested).slice(0, 80);
  const email = claims.email || "";
  const picture = typeof claims.picture === "string" ? claims.picture : "";
  const groups = Array.isArray(claims.groups) ? claims.groups : [];
  const adminFromGroup = !!env.ADMIN_GROUP && groups.includes(env.ADMIN_GROUP);

  const existing = await env.DB.prepare("SELECT * FROM users WHERE oidc_sub = ?").bind(sub).first();
  if (existing) {
    const isAdmin = adminFromGroup ? 1 : 0;
    const uploaded = existing.avatar_url?.startsWith("/api/avatar");
    const avatar = (uploaded ? existing.avatar_url : picture || existing.avatar_url) || null;
    await env.DB.prepare(
      "UPDATE users SET display_name = ?, email = ?, is_admin = ?, avatar_url = ?, last_login = ? WHERE id = ?",
    )
      .bind(displayName, email, isAdmin, avatar, now(), existing.id)
      .run();
    return { ...existing, display_name: displayName, email, is_admin: isAdmin, avatar_url: avatar };
  }

  const countRow = await env.DB.prepare("SELECT COUNT(*) AS n FROM users").first();
  const firstUser = (countRow?.n || 0) === 0;
  const isAdmin = adminFromGroup || firstUser ? 1 : 0;
  const username =
    !isAdmin && isReservedLocalPart(requested) ? `user${sub.slice(0, 8)}` : requested;
  const address = `${username}@${env.MAIL_DOMAIN}`;
  const id = uuid();
  const ts = now();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO users (id, oidc_sub, username, address, email, display_name, is_admin, avatar_url, created_at, last_login) VALUES (?,?,?,?,?,?,?,?,?,?)",
    ).bind(id, sub, username, address, email, displayName, isAdmin, picture || null, ts, ts),
    env.DB.prepare(
      "INSERT INTO addresses (address, user_id, is_primary, created_at) VALUES (?,?,1,?)",
    ).bind(address, id, ts),
  ]);
  return env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(id).first();
}

const ALIAS_RE = /^[a-z0-9](?:[a-z0-9._-]{0,62}[a-z0-9])?$/;
const RESERVED_LOCAL_PARTS = new Set([
  "abuse",
  "admin",
  "administrator",
  "billing",
  "dmarc",
  "do-not-reply",
  "donotreply",
  "ftp",
  "hostmaster",
  "info",
  "mailer-daemon",
  "marketing",
  "news",
  "no-reply",
  "noc",
  "noreply",
  "postmaster",
  "root",
  "sales",
  "security",
  "support",
  "usenet",
  "uucp",
  "verify",
  "webmaster",
  "www",
]);
const isReservedLocalPart = (localPart) =>
  RESERVED_LOCAL_PARTS.has(localPart) || localPart.startsWith("estrogen-verify-");
const isReservedFor = async (env, user, localPart, domain) => {
  if (user.is_admin || !isReservedLocalPart(localPart)) return false;
  if (domain === String(env.MAIL_DOMAIN).toLowerCase()) return true;
  const own = await env.DB.prepare(
    "SELECT 1 FROM domains WHERE domain = ? AND owner_id = ? AND verified = 1",
  )
    .bind(domain, user.id)
    .first();
  return !own;
};
const ALIAS_LIMIT = 100;
const DRAFT_LIMIT = 500;
const DRAFT_RECIPIENT_LIMIT = 100;
const HIDDEN_LIMIT = 500;
const HIDDEN_ADJ = [
  "amber",
  "brave",
  "calm",
  "clever",
  "cosmic",
  "cozy",
  "crimson",
  "dapper",
  "eager",
  "fuzzy",
  "gentle",
  "golden",
  "happy",
  "jolly",
  "lucky",
  "lunar",
  "mellow",
  "merry",
  "misty",
  "noble",
  "plucky",
  "quiet",
  "rapid",
  "royal",
  "sandy",
  "shiny",
  "snowy",
  "solar",
  "sunny",
  "swift",
  "tidy",
  "witty",
];
const HIDDEN_NOUN = [
  "otter",
  "fox",
  "finch",
  "maple",
  "comet",
  "river",
  "pebble",
  "willow",
  "sparrow",
  "cedar",
  "lark",
  "heron",
  "badger",
  "marten",
  "hazel",
  "robin",
  "lynx",
  "moth",
  "fern",
  "dawn",
  "dune",
  "reef",
  "cove",
  "vale",
  "brook",
  "glade",
  "thorn",
  "quartz",
  "opal",
  "ember",
  "wren",
  "koi",
];

function genHiddenLocal() {
  const r = crypto.getRandomValues(new Uint8Array(3));
  const adj = HIDDEN_ADJ[r[0] % HIDDEN_ADJ.length];
  const noun = HIDDEN_NOUN[r[1] % HIDDEN_NOUN.length];
  return `${adj}-${noun}-${10 + (r[2] % 90)}`;
}
const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

async function verifiedDomainSet(env, userId) {
  const set = new Set([String(env.MAIL_DOMAIN || "").toLowerCase()]);
  const res = await env.DB.prepare(
    "SELECT domain FROM domains WHERE verified = 1 AND (owner_id = ? OR public = 1)",
  )
    .bind(userId || "")
    .all();
  for (const r of res.results || []) set.add(String(r.domain).toLowerCase());
  set.delete("");
  return set;
}

async function notifyAdminsPublicRequest(env, domain, requester) {
  const admins = await env.DB.prepare("SELECT address FROM users WHERE is_admin = 1").all();
  for (const a of admins.results || []) {
    if (!a.address) continue;
    try {
      await env.EMAIL.send({
        to: a.address,
        from: { email: `noreply@${env.MAIL_DOMAIN}`, name: "estrogen.mail" },
        subject: `Domain publish request: ${domain}`,
        text: `${requester.username || requester.address} requested to list ${domain} in the public directory. Approve or reject it in Admin, Public domains.`,
      });
    } catch {}
  }
}

async function listAddresses(env, userId) {
  const res = await env.DB.prepare(
    "SELECT address, is_primary, display_name, signature, avatar_url FROM addresses WHERE user_id = ? AND kind = 'standard' ORDER BY is_primary DESC, address",
  )
    .bind(userId)
    .all();
  return (res.results || []).map((r) => ({
    address: r.address,
    isPrimary: !!r.is_primary,
    displayName: r.display_name || "",
    signature: r.signature || "",
    avatar: r.avatar_url || null,
  }));
}

async function listShared(env, userId) {
  const res = await env.DB.prepare(
    "SELECT a.address, a.display_name, a.signature, a.avatar_url, u.display_name AS owner_name, u.username AS owner FROM address_members m JOIN addresses a ON a.address = m.address JOIN users u ON u.id = a.user_id WHERE m.user_id = ? AND a.enabled = 1 ORDER BY a.address",
  )
    .bind(userId)
    .all();
  return (res.results || []).map((r) => ({
    address: r.address,
    isPrimary: false,
    shared: true,
    owner: r.owner_name || r.owner,
    displayName: r.display_name || "",
    signature: r.signature || "",
    avatar: r.avatar_url || null,
  }));
}

async function listSendableHidden(env, userId) {
  const res = await env.DB.prepare(
    "SELECT address, label, display_name, signature, avatar_url FROM addresses WHERE user_id = ? AND kind = 'hidden' AND enabled = 1 ORDER BY created_at DESC",
  )
    .bind(userId)
    .all();
  return (res.results || []).map((r) => ({
    address: r.address,
    isPrimary: false,
    hidden: true,
    label: r.label || "",
    displayName: r.display_name || "",
    signature: r.signature || "",
    avatar: r.avatar_url || null,
  }));
}

function publicUser(u) {
  return {
    id: u.id,
    username: u.username,
    address: u.address,
    email: u.email || "",
    displayName: u.display_name,
    isAdmin: !!u.is_admin,
    signature: u.signature || "",
    settings: JSON.parse(u.settings_json || "{}"),
    storageUsed: u.storage_used || 0,
    avatarUrl: u.avatar_url || null,
    pgpEnabled: !!u.pgp_enabled,
  };
}

async function folderCounts(env, userId) {
  const res = await env.DB.prepare(
    "SELECT folder, COUNT(*) AS total, SUM(CASE WHEN is_read = 0 THEN 1 ELSE 0 END) AS unread FROM messages WHERE user_id = ? GROUP BY folder",
  )
    .bind(userId)
    .all();
  const counts = {};
  for (const f of FOLDERS) counts[f] = { total: 0, unread: 0 };
  for (const r of res.results || []) counts[r.folder] = { total: r.total, unread: r.unread || 0 };
  const starred = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM messages WHERE user_id = ? AND is_starred = 1 AND folder != 'trash'",
  )
    .bind(userId)
    .first();
  counts.starred = { total: starred?.n || 0, unread: 0 };
  return counts;
}

async function listMessages(request, env, user) {
  const url = new URL(request.url);
  const folder = url.searchParams.get("folder") || "inbox";
  const q = (url.searchParams.get("q") || "").trim();
  const labelId = url.searchParams.get("label");
  const folderParam = url.searchParams.get("folderId");
  const starred = url.searchParams.get("starred") === "1";
  const limit = clampInt(url.searchParams.get("limit"), 1, 100, 50);
  const cursor = url.searchParams.get("cursor");

  const where = ["m.user_id = ?"];
  const binds = [user.id];

  const nowTs = now();
  if (q) {
    const ops = { is: [] };
    const opRe = /(\w+):("[^"]+"|[^\s]+)/g;
    let mt;
    while ((mt = opRe.exec(q))) {
      const key = mt[1].toLowerCase();
      const val = mt[2].replace(/^"|"$/g, "");
      if (key === "is") ops.is.push(val.toLowerCase());
      else ops[key] = val;
    }
    const text = q.replace(opRe, " ").replace(/\s+/g, " ").trim();
    const like = (s) => `%${String(s).replace(/[%_\\]/g, "\\$&")}%`;
    const FOLDERS_OK = new Set([
      "inbox",
      "sent",
      "drafts",
      "archive",
      "spam",
      "trash",
      "snoozed",
      "screener",
      "newsletters",
    ]);

    if (ops.from) {
      where.push("(m.from_addr LIKE ? ESCAPE '\\' OR m.from_name LIKE ? ESCAPE '\\')");
      binds.push(like(ops.from), like(ops.from));
    }
    if (ops.to) {
      where.push("(m.to_json LIKE ? ESCAPE '\\' OR m.cc_json LIKE ? ESCAPE '\\')");
      binds.push(like(ops.to), like(ops.to));
    }
    if (ops.subject) {
      where.push("m.subject LIKE ? ESCAPE '\\'");
      binds.push(like(ops.subject));
    }
    if (ops.has && /attach/.test(ops.has.toLowerCase())) where.push("m.has_attachments = 1");
    for (const v of ops.is) {
      if (v === "unread") where.push("m.is_read = 0");
      else if (v === "read") where.push("m.is_read = 1");
      else if (v === "starred" || v === "star") where.push("m.is_starred = 1");
    }
    const parseDay = (s) => {
      const t = Date.parse(String(s).replace(/\//g, "-"));
      return Number.isNaN(t) ? null : t;
    };
    if (ops.after) {
      const t = parseDay(ops.after);
      if (t !== null) {
        where.push("m.date >= ?");
        binds.push(t);
      }
    }
    if (ops.before) {
      const t = parseDay(ops.before);
      if (t !== null) {
        where.push("m.date < ?");
        binds.push(t);
      }
    }
    if (ops.label) {
      where.push(
        "m.id IN (SELECT ml.message_id FROM message_labels ml JOIN labels l ON l.id = ml.label_id WHERE l.user_id = ? AND lower(l.name) = ?)",
      );
      binds.push(user.id, ops.label.toLowerCase());
    }
    const inFolder = (ops.in || "").toLowerCase();
    if (FOLDERS_OK.has(inFolder)) {
      where.push("m.folder = ?");
      binds.push(inFolder);
    } else {
      where.push("m.folder NOT IN ('trash', 'spam')");
    }

    if (text) {
      const term = text.replace(/[^\w\s@.-]/g, " ").trim();
      if (!term) return json({ messages: [], nextCursor: null });
      where.push("m.id IN (SELECT mid FROM messages_fts WHERE uid = ? AND messages_fts MATCH ?)");
      binds.push(user.id, `"${term}"*`);
    } else if (where.length === 1) {
      return json({ messages: [], nextCursor: null });
    }
  } else if (folder === "snoozed") {
    where.push("m.snooze_until > ?");
    binds.push(nowTs);
  } else {
    if (folderParam) {
      where.push("m.folder_id = ? AND m.folder NOT IN ('trash', 'spam', 'drafts')");
      binds.push(folderParam);
    } else if (starred) {
      where.push("m.is_starred = 1 AND m.folder != 'trash'");
    } else if (labelId) {
      where.push("m.id IN (SELECT message_id FROM message_labels WHERE label_id = ?)");
      binds.push(labelId);
    } else {
      if (folder === "inbox") {
        where.push(
          "((m.folder = 'inbox' AND (m.folder_id IS NULL OR m.folder_id NOT IN (SELECT id FROM folders WHERE user_id = ? AND skip_inbox = 1))) OR (m.folder = 'sent' AND m.thread_id IN (SELECT thread_id FROM messages WHERE user_id = ? AND folder = 'inbox')))",
        );
        binds.push(user.id, user.id);
      } else {
        where.push("m.folder = ?");
        binds.push(folder);
      }
    }
    where.push("(m.snooze_until IS NULL OR m.snooze_until <= ?)");
    binds.push(nowTs);
  }

  if (cursor) {
    const [cd, cid] = cursor.split("_");
    where.push("(m.date < ? OR (m.date = ? AND m.id < ?))");
    binds.push(Number.parseInt(cd, 10), Number.parseInt(cd, 10), cid);
  }

  const sql = `SELECT m.* FROM messages m WHERE ${where.join(" AND ")} ORDER BY m.date DESC, m.id DESC LIMIT ?`;
  const res = await env.DB.prepare(sql)
    .bind(...binds, limit + 1)
    .all();
  const rows = res.results || [];
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const items = await withLabels(env, user.id, page.map(listItem));
  await attachSenderAvatars(env, items);
  const last = page[page.length - 1];
  return json({
    messages: items,
    nextCursor: hasMore && last ? `${last.date}_${last.id}` : null,
  });
}

async function getMessage(env, user, id, allowRemote) {
  const row = await env.DB.prepare("SELECT * FROM messages WHERE id = ? AND user_id = ?")
    .bind(id, user.id)
    .first();
  if (!row) return null;
  const atts = await env.DB.prepare(
    "SELECT id, filename, mime, size, is_inline, content_id, status FROM attachments WHERE message_id = ? AND user_id = ?",
  )
    .bind(id, user.id)
    .all();
  const opens =
    row.folder === "sent" ? (await opensFor(env, user.id, [row.id])).get(row.id) || null : null;
  const unsub = await env.DB.prepare(
    "SELECT http_url, mailto, one_click, done_at FROM list_unsubscribe WHERE message_id = ?",
  )
    .bind(id)
    .first();
  const unsubscribe = unsub ? { oneClick: !!unsub.one_click, done: !!unsub.done_at } : null;
  if (row.pgp) {
    let armored = "";
    if (row.html_key) {
      const obj = await env.R2.get(row.html_key);
      if (obj) armored = await tryDecryptText(env, await obj.arrayBuffer());
    }
    return {
      ...listItem(row),
      cc: JSON.parse(row.cc_json || "[]"),
      bcc: JSON.parse(row.bcc_json || "[]"),
      replyTo: row.reply_to,
      rfcMessageId: row.rfc_message_id,
      inReplyTo: row.in_reply_to,
      references: row.refs ? row.refs.split(" ") : [],
      authDetail: row.auth_detail ? JSON.parse(row.auth_detail) : null,
      bodyText: armored,
      bodyHtml: null,
      hasHtml: !!row.has_html,
      opens,
      unsubscribe,
      pgp: true,
      attachments: (atts.results || [])
        .filter((a) => !a.is_inline && a.status === "stored")
        .map((a) => ({ id: a.id, filename: a.filename, mime: a.mime, size: a.size, pgp: true })),
    };
  }

  let bodyHtml = null;
  let trackersBlocked = 0;
  let trackerNames = [];
  if (row.html_key) {
    const obj = await env.R2.get(row.html_key);
    if (obj) {
      const html = await tryDecryptText(env, await obj.arrayBuffer());
      if (row.folder === "drafts") {
        bodyHtml = html;
      } else {
        const tr = stripTrackers(html);
        trackersBlocked = tr.count;
        trackerNames = tr.names;
        bodyHtml = sanitizeEmailHtml(tr.html, { allowRemote, toProxy: proxyUrl });
      }
    }
  }
  return {
    ...listItem(row),
    cc: JSON.parse(row.cc_json || "[]"),
    bcc: JSON.parse(row.bcc_json || "[]"),
    replyTo: row.reply_to,
    rfcMessageId: row.rfc_message_id,
    inReplyTo: row.in_reply_to,
    references: row.refs ? row.refs.split(" ") : [],
    authDetail: row.auth_detail ? JSON.parse(row.auth_detail) : null,
    bodyText: row.body_text,
    bodyHtml,
    trackersBlocked,
    trackerNames,
    opens,
    unsubscribe,
    hasHtml: !!row.has_html,
    attachments: (atts.results || [])
      .filter((a) => !a.is_inline && a.status === "stored")
      .map((a) => ({ id: a.id, filename: a.filename, mime: a.mime, size: a.size })),
  };
}

async function currentCursor(env, userId) {
  const row = await env.DB.prepare("SELECT MAX(seq) AS seq FROM mailbox_changes WHERE user_id = ?")
    .bind(userId)
    .first();
  return row?.seq || 0;
}

async function syncChanges(env, user, since, limit) {
  const lim = clampInt(limit, 1, 500, 200);
  const res = await env.DB.prepare(
    "SELECT seq, message_id, kind FROM mailbox_changes WHERE user_id = ? AND seq > ? ORDER BY seq LIMIT ?",
  )
    .bind(user.id, since, lim + 1)
    .all();
  let rows = res.results || [];
  const more = rows.length > lim;
  if (more) rows = rows.slice(0, lim);
  if (!rows.length) return json({ upserts: [], deletes: [], cursor: since, more: false });

  const cursor = rows[rows.length - 1].seq;
  const finalKind = new Map();
  for (const r of rows) finalKind.set(r.message_id, r.kind);
  const upsertIds = [];
  const deletes = [];
  for (const [id, kind] of finalKind) {
    if (kind === "delete") deletes.push(id);
    else upsertIds.push(id);
  }

  let upserts = [];
  if (upsertIds.length) {
    const found = [];
    for (const ids of chunk(upsertIds, SQL_VARS)) {
      const ph = ids.map(() => "?").join(",");
      const r = await env.DB.prepare(`SELECT * FROM messages WHERE user_id = ? AND id IN (${ph})`)
        .bind(user.id, ...ids)
        .all();
      found.push(...(r.results || []));
    }
    upserts = found.map(listItem);
    await withLabels(env, user.id, upserts);
    await attachSenderAvatars(env, upserts);
    const foundIds = new Set(found.map((x) => x.id));
    for (const id of upsertIds) if (!foundIds.has(id)) deletes.push(id);
  }
  return json({ upserts, deletes, cursor, more });
}

async function backfill(env, user, before, limit) {
  const lim = clampInt(limit, 1, 500, 500);
  const res = await env.DB.prepare(
    "SELECT rowid AS rid, * FROM messages WHERE user_id = ? AND rowid < ? ORDER BY rowid DESC LIMIT ?",
  )
    .bind(user.id, before || Number.MAX_SAFE_INTEGER, lim)
    .all();
  const rows = res.results || [];
  const items = await withLabels(env, user.id, rows.map(listItem));
  await attachSenderAvatars(env, items);
  const seq = before
    ? null
    : ((
        await env.DB.prepare("SELECT MAX(seq) AS s FROM mailbox_changes WHERE user_id = ?")
          .bind(user.id)
          .first()
      )?.s ?? 0);
  return json({
    messages: items,
    before: rows.length === lim ? rows[rows.length - 1].rid : null,
    seq,
  });
}

async function markRead(env, user, ids, read) {
  for (const batch of chunk(ids, SQL_VARS)) {
    const ph = batch.map(() => "?").join(",");
    await env.DB.prepare(`UPDATE messages SET is_read = ? WHERE user_id = ? AND id IN (${ph})`)
      .bind(read ? 1 : 0, user.id, ...batch)
      .run();
    if (!read) continue;
    const t = now();
    await env.DB.prepare(
      `UPDATE tracking SET opens = 1, first_open_at = ?, last_open_at = ?, last_kind = 'read'
       WHERE opens = 0 AND message_id IN (
         SELECT s.id FROM messages r
         JOIN addresses a ON a.address = lower(r.from_addr)
         JOIN messages s INDEXED BY idx_messages_rfc ON s.user_id = a.user_id AND s.rfc_message_id = r.rfc_message_id
         WHERE s.folder = 'sent' AND s.user_id != r.user_id AND r.user_id = ? AND r.id IN (${ph}))`,
    )
      .bind(t, t, user.id, ...batch)
      .run()
      .catch((e) => console.error("native read", e?.stack || e));
  }
  await recordChanges(env, user.id, ids, "upsert");
}

async function buildThread(env, user, threadId, read = false) {
  const rows = await env.DB.prepare(
    "SELECT * FROM messages WHERE user_id = ? AND thread_id = ? ORDER BY date ASC",
  )
    .bind(user.id, threadId)
    .all();
  const out = [];
  for (const r of rows.results || []) out.push(await getMessage(env, user, r.id, false));
  const msgs = out.filter(Boolean);
  await attachSenderAvatars(env, msgs);
  if (!read) return msgs;
  const unreadIds = (rows.results || [])
    .filter((r) => !r.is_read && r.folder !== "sent")
    .map((r) => r.id);
  if (!unreadIds.length) return msgs;
  await markRead(env, user, unreadIds, true);
  for (const msg of msgs) if (unreadIds.includes(msg.id)) msg.isRead = true;
  return msgs;
}

async function uploadAttachment(request, env, user) {
  const max = Number.parseInt(env.MAX_ATTACHMENT_BYTES || "26214400", 10);
  const form = await request.formData();
  const file = form.get("file");
  if (!file || typeof file === "string") return error(400, "no file");
  const size = file.size;
  if (size > max) return error(413, `file too large (max ${Math.floor(max / 1048576)} MiB)`);
  if ((user.storage_used || 0) + size > (await userStorageQuota(env))) {
    return error(413, "mailbox is full");
  }

  const id = uuid();
  const key = attKey(user.id, id, file.name || "file");
  const plain = new Uint8Array(await file.arrayBuffer());
  await env.R2.put(key, await encryptBytes(env, plain), {
    httpMetadata: { contentType: file.type || "application/octet-stream" },
  });
  await env.DB.prepare(
    "INSERT INTO attachments (id, message_id, user_id, filename, mime, size, r2_key, is_inline, status, created_at) VALUES (?,NULL,?,?,?,?,?,0,'pending',?)",
  )
    .bind(
      id,
      user.id,
      file.name || "file",
      file.type || "application/octet-stream",
      size,
      key,
      now(),
    )
    .run();
  await updateStorage(env, user.id, size);
  return json({ id, filename: file.name || "file", mime: file.type, size });
}

async function downloadAttachment(env, user, id, inline) {
  const row = await env.DB.prepare("SELECT * FROM attachments WHERE id = ? AND user_id = ?")
    .bind(id, user.id)
    .first();
  if (!row || row.status === "skipped") return error(404, "not found");
  const obj = await env.R2.get(row.r2_key);
  if (!obj) return error(404, "not found");
  const bytes = await tryDecryptBytes(env, await obj.arrayBuffer());
  const mime = (row.mime || "application/octet-stream").toLowerCase().split(";")[0].trim();
  const inlineOk = inline && INLINE_SAFE_TYPES.has(mime);
  const headers = new Headers();
  headers.set(
    "content-type",
    inlineOk ? mime : inline ? "application/octet-stream" : row.mime || "application/octet-stream",
  );
  headers.set("content-length", String(bytes.byteLength));
  headers.set("cache-control", "private, max-age=31536000, immutable");
  const dispo = inlineOk ? "inline" : "attachment";
  const safeName = String(row.filename || "file")
    .replace(/[\r\n";\\]+/g, "_")
    .slice(0, 200);
  headers.set("content-disposition", `${dispo}; filename="${safeName}"`);
  return new Response(bytes, { headers });
}

async function saveDraft(request, env, user, draftId) {
  const body = await readJson(request);
  const recipients = (list) =>
    (Array.isArray(list) ? list : [])
      .map(normalizeAddr)
      .filter((a) => a.length <= 254 && isValidEmail(a));
  const to = recipients(body.to);
  const cc = recipients(body.cc);
  const bcc = recipients(body.bcc);
  if (Math.max(to.length, cc.length, bcc.length) > DRAFT_RECIPIENT_LIMIT) {
    return error(400, `too many recipients (${DRAFT_RECIPIENT_LIMIT} per field)`);
  }
  const subject = String(body.subject || "").slice(0, 988);
  const text = String(body.text || "").slice(0, 200000);
  const html = String(body.html || "").slice(0, 1_000_000);
  const snippet = snippetFrom(text || html.replace(/<[^>]+>/g, " "));
  const toJson = JSON.stringify(to.map((a) => ({ address: a, name: "" })));
  const ccJson = JSON.stringify(cc.map((a) => ({ address: a, name: "" })));
  const bccJson = JSON.stringify(bcc.map((a) => ({ address: a, name: "" })));
  const encoder = new TextEncoder();
  const size = [toJson, ccJson, bccJson, subject, text, html, snippet].reduce(
    (sum, field) => sum + encoder.encode(field).byteLength,
    0,
  );
  const ts = now();
  const existing = draftId
    ? await env.DB.prepare(
        "SELECT id, html_key, size FROM messages WHERE id = ? AND user_id = ? AND folder = 'drafts'",
      )
        .bind(draftId, user.id)
        .first()
    : null;
  if ((user.storage_used || 0) + size - (existing?.size || 0) > (await userStorageQuota(env))) {
    return error(413, "mailbox is full");
  }

  if (existing) {
    const hKey = html ? htmlKey(user.id, draftId) : null;
    if (hKey) {
      await env.R2.put(hKey, await encryptText(env, html), {
        httpMetadata: { contentType: "text/html; charset=utf-8" },
      });
    } else if (existing.html_key) {
      await env.R2.delete(existing.html_key).catch(() => {});
    }
    await env.DB.prepare(
      "UPDATE messages SET to_json=?, cc_json=?, bcc_json=?, subject=?, body_text=?, snippet=?, has_html=?, html_key=?, size=?, date=? WHERE id = ? AND user_id = ?",
    )
      .bind(
        toJson,
        ccJson,
        bccJson,
        subject,
        text,
        snippet,
        hKey ? 1 : 0,
        hKey,
        size,
        ts,
        draftId,
        user.id,
      )
      .run();
    await updateStorage(env, user.id, size - (existing.size || 0));
    await recordChange(env, user.id, draftId, "upsert");
    return json({ id: draftId });
  }

  const drafts = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM messages WHERE user_id = ? AND folder = 'drafts'",
  )
    .bind(user.id)
    .first();
  if ((drafts?.n || 0) >= DRAFT_LIMIT) {
    return error(400, `draft limit reached (${DRAFT_LIMIT}), delete some drafts first`);
  }

  const id = uuid();
  let hKey = null;
  if (html) {
    hKey = htmlKey(user.id, id);
    await env.R2.put(hKey, await encryptText(env, html), {
      httpMetadata: { contentType: "text/html; charset=utf-8" },
    });
  }
  await insertMessage(env, {
    id,
    user_id: user.id,
    thread_id: id,
    folder: "drafts",
    is_draft: 1,
    is_read: 1,
    from_addr: user.address,
    from_name: user.display_name || user.username,
    to: to.map((a) => ({ address: a, name: "" })),
    cc: cc.map((a) => ({ address: a, name: "" })),
    bcc: bcc.map((a) => ({ address: a, name: "" })),
    subject,
    snippet,
    body_text: text,
    has_html: hKey ? 1 : 0,
    html_key: hKey,
    size,
    date: ts,
    received_at: ts,
  });
  await updateStorage(env, user.id, size);
  return json({ id });
}

const EXPORT_PART = 400;

function safeUnsubscribeUrl(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal"))
    return false;
  if (/^[\d.]+$/.test(host) || host.includes(":") || host.startsWith("[")) return false;
  return true;
}

export async function handleApi(request, env, ctx) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  const ip = clientIp(request);

  // Endpoints reachable without a session are limited by client ip, before
  // any session or database work happens.
  if (path === "/api/auth/login" && method === "GET")
    return withIpLimit(env, "auth:start", ip, () => oidcLogin(request, env));
  if (path === "/api/auth/callback" && method === "GET")
    return withIpLimit(env, "auth:start", ip, () => oidcCallback(request, env));
  if (path === "/api/auth/native/exchange" && method === "POST")
    return withIpLimit(env, "auth:exchange", ip, () => nativeExchange(request, env));
  if (path === "/api/byod/ingest" && method === "POST")
    return withIpLimit(
      env,
      "ingest:ip",
      ip,
      () => byodIngest(request, env, ctx),
      (r) =>
        new Response("rate limited", {
          status: 429,
          headers: { "retry-after": String(r.retryAfter) },
        }),
    );

  if (path === "/api/mcp") return handleMcp(request, env, ctx, routeApi, ip);
  if (method === "GET" && (path === "/api/app/android.json" || path === "/api/app/android.apk"))
    return withIpLimit(env, "app:dl", ip, async () => {
      const manifest = await env.R2.get("app/android/latest.json");
      if (!manifest) return json({ error: "no release" }, { status: 404 });
      if (path.endsWith(".json"))
        return new Response(manifest.body, {
          headers: { "content-type": "application/json", "cache-control": "public, max-age=300" },
        });
      const { versionCode, versionName } = await manifest.json();
      const apk = await env.R2.get(`app/android/${versionCode}.apk`);
      if (!apk) return json({ error: "no release" }, { status: 404 });
      return new Response(apk.body, {
        headers: {
          "content-type": "application/vnd.android.package-archive",
          "content-length": String(apk.size),
          "content-disposition": `attachment; filename="estrogen-mail-${versionName}.apk"`,
          "cache-control": "public, max-age=300",
        },
      });
    });
  const feed = path.match(/^\/api\/cal\/([\w-]+)\/([\w-]+)\.ics$/);
  if (feed && method === "GET")
    return withIpLimit(env, "cal:feed", ip, () => calendarFeed(env, feed[1], feed[2]));

  const auth = await authenticate(request, env);
  if (!auth?.viaApiKey && !requireOrigin(request, env)) return error(403, "bad origin");

  const rl = await enforce(env, { method, path, userId: auth?.user?.id || null, ip });
  if (!rl.ok) return tooMany(rl);

  return withRateLimitHeaders(await routeApi(request, env, ctx, auth), rl);
}

async function withIpLimit(env, bucket, ip, handler, onLimit) {
  const rl = await consume(env, bucket, ip);
  if (!rl.ok) return onLimit ? onLimit(rl) : tooMany(rl);
  return handler();
}

async function routeApi(request, env, ctx, auth) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (path === "/api/me" && method === "GET") {
    if (!auth) return json({ user: null });
    const me = publicUser(auth.user);
    me.addresses = await listAddresses(env, auth.user.id);
    me.sendAliases = await listSendableHidden(env, auth.user.id);
    me.sharedAddresses = await listShared(env, auth.user.id);
    me.sendAliases.push(...me.sharedAddresses);
    me.switcherUrl = env.OIDC_ISSUER ? `${env.OIDC_ISSUER.replace(/\/$/, "")}/switcher` : null;
    return json({ user: me, syncCursor: await currentCursor(env, auth.user.id) });
  }
  if (!auth) return error(401, "not authenticated");
  const user = auth.user;

  if (path === "/api/auth/logout" && method === "POST") {
    const idToken = auth.session?.idToken || null;
    await destroySession(env, auth.token);
    const logoutUrl = await endSessionUrl(env, {
      idToken,
      redirectUri: new URL(request.url).origin,
    });
    return json(
      { ok: true, logoutUrl },
      { headers: { "set-cookie": clearCookie(isSecure(request)) } },
    );
  }

  if ((path === "/api/screener/allow" || path === "/api/screener/block") && method === "POST") {
    const b = await readJson(request);
    const address = normalizeAddr(b.address || "");
    if (!isValidEmail(address)) return error(400, "invalid address");
    const allow = path.endsWith("allow");
    const target = allow ? "inbox" : "spam";
    const moved = await env.DB.prepare(
      "UPDATE messages SET folder = ? WHERE user_id = ? AND folder = 'screener' AND from_addr = ? RETURNING id",
    )
      .bind(target, user.id, address)
      .all();
    const ids = (moved.results || []).map((r) => r.id);
    if (ids.length) await recordChanges(env, user.id, ids, "upsert");
    if (allow) await bumpContact(env, user.id, address, String(b.name || ""));
    else {
      const exists = await env.DB.prepare(
        "SELECT 1 FROM filters WHERE user_id = ? AND field = 'from' AND match_value = ? AND action = 'spam'",
      )
        .bind(user.id, address)
        .first();
      if (!exists)
        await env.DB.prepare(
          "INSERT INTO filters (id, user_id, field, match_value, action, position, created_at) VALUES (?, ?, 'from', ?, 'spam', 0, ?)",
        )
          .bind(uuid(), user.id, address, now())
          .run();
    }
    return json({ ok: true, moved: ids.length, folder: target });
  }

  if (path === "/api/export/summary" && method === "GET") {
    const row = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM messages WHERE user_id = ? AND raw_key IS NOT NULL AND is_draft = 0",
    )
      .bind(user.id)
      .first();
    return json({ messages: row?.n || 0, partSize: EXPORT_PART });
  }

  if (path === "/api/export/mail" && method === "GET") {
    const part = clampInt(url.searchParams.get("part"), 0, 100000, 0);
    const { results } = await env.DB.prepare(
      "SELECT raw_key, from_addr, date FROM messages WHERE user_id = ? AND raw_key IS NOT NULL AND is_draft = 0 ORDER BY date, id LIMIT ? OFFSET ?",
    )
      .bind(user.id, EXPORT_PART, part * EXPORT_PART)
      .all();
    const rows = results || [];
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    (async () => {
      try {
        for (const r of rows) {
          const obj = await env.R2.get(r.raw_key);
          if (!obj) continue;
          const bytes = await tryDecryptBytes(env, await obj.arrayBuffer());
          const text = new TextDecoder("latin1").decode(bytes).replace(/\r\n/g, "\n");
          const escaped = text.replace(/^(>*From )/gm, ">$1");
          const stamp = new Date(r.date).toUTCString().replace(",", "");
          const chunk = `From ${r.from_addr || "MAILER-DAEMON"} ${stamp}\n${escaped}\n\n`;
          await writer.write(Uint8Array.from(chunk, (c) => c.charCodeAt(0) & 255));
        }
      } finally {
        await writer.close();
      }
    })();
    return new Response(readable, {
      headers: {
        "content-type": "application/mbox",
        "content-disposition": `attachment; filename="estrogen-mail-part-${part + 1}.mbox"`,
        "cache-control": "private, no-store",
      },
    });
  }

  if (path.startsWith("/api/calendar/")) {
    const res = await routeCalendar(request, env, user, path, method);
    if (res) return res;
  }

  if (path === "/api/folders" && method === "GET") {
    const fres = await env.DB.prepare(
      "SELECT id, name, color, alias_address, skip_inbox, position FROM folders WHERE user_id = ? ORDER BY position, name",
    )
      .bind(user.id)
      .all();
    const fcounts = await env.DB.prepare(
      "SELECT folder_id, COUNT(*) AS unread FROM messages WHERE user_id = ? AND folder_id IS NOT NULL AND is_read = 0 AND folder NOT IN ('trash','spam','drafts') GROUP BY folder_id",
    )
      .bind(user.id)
      .all();
    const unreadBy = {};
    for (const c of fcounts.results || []) unreadBy[c.folder_id] = c.unread;
    return json({
      counts: await folderCounts(env, user.id),
      folders: (fres.results || []).map((f) => ({
        id: f.id,
        name: f.name,
        color: f.color,
        alias: f.alias_address || null,
        skipInbox: !!f.skip_inbox,
        unread: unreadBy[f.id] || 0,
      })),
    });
  }

  if (path === "/api/sync" && method === "GET") {
    const since = clampInt(url.searchParams.get("since"), 0, Number.MAX_SAFE_INTEGER, 0);
    return syncChanges(env, user, since, url.searchParams.get("limit"));
  }
  if (path === "/api/messages" && method === "GET") return listMessages(request, env, user);
  if (path === "/api/sync/backfill" && method === "GET") {
    return backfill(
      env,
      user,
      clampInt(url.searchParams.get("before"), 0, Number.MAX_SAFE_INTEGER, 0),
      url.searchParams.get("limit"),
    );
  }

  let m;
  if ((m = path.match(/^\/api\/threads\/([\w-]+)$/)) && method === "GET") {
    return json({
      messages: await buildThread(env, user, m[1], url.searchParams.get("read") === "1"),
    });
  }

  if (path === "/api/threads/bulk" && method === "POST") {
    const b = await readJson(request);
    const ids = [...new Set((b.ids || []).filter(Boolean))].slice(0, 10);
    const threads = {};
    for (const threadId of ids) {
      const msgs = await buildThread(env, user, threadId);
      if (msgs.length) threads[threadId] = msgs;
    }
    return json({ threads });
  }

  if ((m = path.match(/^\/api\/messages\/([\w-]+)$/))) {
    if (method === "GET") {
      const allowRemote = url.searchParams.get("images") === "1";
      const msg = await getMessage(env, user, m[1], allowRemote);
      if (!msg) return error(404, "not found");
      if (!msg.isRead && msg.folder !== "sent") await markRead(env, user, [m[1]], true);
      await attachSenderAvatars(env, [msg]);
      return json({ message: msg });
    }
    if (method === "DELETE") {
      await deleteMessageRow(env, user.id, m[1]);
      return json({ ok: true });
    }
  }

  if ((m = path.match(/^\/api\/messages\/([\w-]+)\/raw$/)) && method === "GET") {
    const row = await env.DB.prepare("SELECT * FROM messages WHERE id = ? AND user_id = ?")
      .bind(m[1], user.id)
      .first();
    if (!row) return error(404, "not found");
    let bytes;
    if (row.raw_key) {
      const obj = await env.R2.get(row.raw_key);
      if (!obj) return error(404, "not found");
      bytes = await tryDecryptBytes(env, await obj.arrayBuffer());
    } else {
      const enc = (s) =>
        /^[\x20-\x7e]*$/.test(s)
          ? s
          : `=?UTF-8?B?${btoa(String.fromCharCode(...new TextEncoder().encode(s)))}?=`;
      const b64 = (u8) => {
        let s = "";
        for (let i = 0; i < u8.length; i += 0x8000)
          s += String.fromCharCode(...u8.subarray(i, i + 0x8000));
        return btoa(s).replace(/.{76}/g, "$&\r\n");
      };
      const addr = (p) => (p.name ? `${enc(p.name)} <${p.address}>` : p.address);
      const list = (j) =>
        JSON.parse(j || "[]")
          .map(addr)
          .join(", ");
      const head = [
        `From: ${addr({ name: row.from_name, address: row.from_addr })}`,
        `To: ${list(row.to_json)}`,
      ];
      if (list(row.cc_json)) head.push(`Cc: ${list(row.cc_json)}`);
      if (list(row.bcc_json)) head.push(`Bcc: ${list(row.bcc_json)}`);
      if (row.reply_to) head.push(`Reply-To: ${row.reply_to}`);
      head.push(`Subject: ${enc(row.subject || "")}`, `Date: ${new Date(row.date).toUTCString()}`);
      if (row.rfc_message_id) head.push(`Message-ID: ${row.rfc_message_id}`);
      if (row.in_reply_to) head.push(`In-Reply-To: ${row.in_reply_to}`);
      if (row.refs) head.push(`References: ${row.refs}`);
      head.push("MIME-Version: 1.0");
      let html = "";
      if (row.html_key) {
        const obj = await env.R2.get(row.html_key);
        if (obj) html = await tryDecryptText(env, await obj.arrayBuffer());
      }
      const part = (type, text) =>
        `Content-Type: ${type}; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(new TextEncoder().encode(text))}\r\n`;
      const alt = `alt-${crypto.randomUUID()}`;
      const body =
        row.pgp || !html || !row.has_html
          ? part("text/plain", row.pgp ? html || row.body_text || "" : row.body_text || "")
          : `Content-Type: multipart/alternative; boundary="${alt}"\r\n\r\n--${alt}\r\n${part("text/plain", row.body_text || "")}--${alt}\r\n${part("text/html", html)}--${alt}--\r\n`;
      const atts = await env.DB.prepare(
        "SELECT * FROM attachments WHERE message_id = ? AND user_id = ? AND status = 'stored'",
      )
        .bind(row.id, user.id)
        .all();
      const parts = [];
      for (const a of atts.results || []) {
        const obj = await env.R2.get(a.r2_key);
        if (!obj) continue;
        const data = new Uint8Array(await tryDecryptBytes(env, await obj.arrayBuffer()));
        const name = enc(a.filename || "attachment").replace(/"/g, "");
        parts.push(
          `Content-Type: ${a.mime || "application/octet-stream"}; name="${name}"\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: ${a.is_inline ? "inline" : "attachment"}; filename="${name}"\r\n${a.content_id ? `Content-ID: <${a.content_id.replace(/[<>]/g, "")}>\r\n` : ""}\r\n${b64(data)}\r\n`,
        );
      }
      const mix = `mix-${crypto.randomUUID()}`;
      const mime = parts.length
        ? `Content-Type: multipart/mixed; boundary="${mix}"\r\n\r\n--${mix}\r\n${body}${parts.map((p) => `--${mix}\r\n${p}`).join("")}--${mix}--\r\n`
        : body;
      bytes = new TextEncoder().encode(`${head.join("\r\n")}\r\n${mime}`);
    }
    const safeName =
      String(row.subject || "message")
        .replace(/[^\w.\- ]+/g, "_")
        .trim()
        .slice(0, 80) || "message";
    const headers = new Headers();
    headers.set("content-type", "message/rfc822");
    headers.set("content-length", String(bytes.byteLength));
    headers.set("content-disposition", `attachment; filename="${safeName}.eml"`);
    headers.set("cache-control", "private, no-store");
    return new Response(bytes, { headers });
  }

  m = path.match(/^\/api\/messages\/([\w-]+)\/unsubscribe$/);
  if (m && method === "POST") {
    const row = await env.DB.prepare(
      "SELECT * FROM list_unsubscribe WHERE message_id = ? AND user_id = ?",
    )
      .bind(m[1], user.id)
      .first();
    if (!row) return error(404, "this message has no unsubscribe link");
    const done = () =>
      env.DB.prepare("UPDATE list_unsubscribe SET done_at = ? WHERE message_id = ?")
        .bind(now(), row.message_id)
        .run();
    if (row.http_url && row.one_click && safeUnsubscribeUrl(row.http_url)) {
      try {
        const res = await fetch(row.http_url, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: "List-Unsubscribe=One-Click",
          redirect: "manual",
          signal: AbortSignal.timeout(8000),
        });
        if (res.status < 400) {
          await done();
          return json({ ok: true, method: "one-click" });
        }
      } catch {}
    }
    if (row.mailto) {
      const target = new URL(row.mailto);
      let to = "";
      try {
        to = decodeURIComponent(target.pathname);
      } catch {}
      const msg = isValidEmail(to)
        ? await env.DB.prepare(
            "SELECT delivered_to, from_addr, auth_detail FROM messages WHERE id = ? AND user_id = ?",
          )
            .bind(row.message_id, user.id)
            .first()
        : null;
      let dkimPass = false;
      try {
        dkimPass = JSON.parse(msg?.auth_detail || "{}").dkim === "pass";
      } catch {}
      const sameDomain =
        !!msg?.from_addr &&
        to.split("@").pop().toLowerCase() === msg.from_addr.split("@").pop().toLowerCase();
      if (msg && (dkimPass || sameDomain)) {
        try {
          await sendMessage(env, user, {
            to: [to],
            from: msg.delivered_to || user.address,
            subject: (target.searchParams.get("subject") || "unsubscribe").slice(0, 200),
            text: (target.searchParams.get("body") || "unsubscribe").slice(0, 200),
            track: false,
          });
          await done();
          return json({ ok: true, method: "email" });
        } catch (e) {
          return error(502, e?.message || "could not send the unsubscribe email");
        }
      }
    }
    if (row.http_url && safeUnsubscribeUrl(row.http_url)) {
      await done();
      return json({ ok: true, method: "link", url: row.http_url });
    }
    return error(422, "this sender's unsubscribe link could not be used");
  }

  if ((m = path.match(/^\/api\/messages\/([\w-]+)\/read$/)) && method === "POST") {
    const b = await readJson(request);
    await markRead(env, user, [m[1]], b.read !== false);
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/messages\/([\w-]+)\/star$/)) && method === "POST") {
    const b = await readJson(request);
    await env.DB.prepare("UPDATE messages SET is_starred = ? WHERE id = ? AND user_id = ?")
      .bind(b.star !== false ? 1 : 0, m[1], user.id)
      .run();
    await recordChange(env, user.id, m[1], "upsert");
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/messages\/([\w-]+)\/move$/)) && method === "POST") {
    const b = await readJson(request);
    if (b.folderId) {
      const owned = await env.DB.prepare("SELECT 1 FROM folders WHERE id = ? AND user_id = ?")
        .bind(b.folderId, user.id)
        .first();
      if (!owned) return error(400, "unknown folder");
      await env.DB.prepare(
        "UPDATE messages SET folder_id = ?, folder = 'inbox', trashed_at = NULL WHERE id = ? AND user_id = ?",
      )
        .bind(b.folderId, m[1], user.id)
        .run();
    } else {
      if (!FOLDERS.includes(b.folder)) return error(400, "bad folder");
      await env.DB.prepare(
        "UPDATE messages SET folder = ?, folder_id = NULL, trashed_at = ? WHERE id = ? AND user_id = ?",
      )
        .bind(b.folder, b.folder === "trash" ? now() : null, m[1], user.id)
        .run();
    }
    await recordChange(env, user.id, m[1], "upsert");
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/messages\/([\w-]+)\/labels$/)) && method === "POST") {
    const owned = await env.DB.prepare("SELECT 1 FROM messages WHERE id = ? AND user_id = ?")
      .bind(m[1], user.id)
      .first();
    if (!owned) return error(404, "not found");
    const b = await readJson(request);
    for (const lid of b.add || []) {
      await env.DB.prepare(
        "INSERT OR IGNORE INTO message_labels (message_id, label_id) SELECT ?, ? WHERE EXISTS (SELECT 1 FROM labels WHERE id = ? AND user_id = ?)",
      )
        .bind(m[1], lid, lid, user.id)
        .run();
    }
    for (const lid of b.remove || []) {
      await env.DB.prepare("DELETE FROM message_labels WHERE message_id = ? AND label_id = ?")
        .bind(m[1], lid)
        .run();
    }
    await recordChange(env, user.id, m[1], "upsert");
    return json({ ok: true });
  }

  if (path === "/api/messages/bulk" && method === "POST") {
    const b = await readJson(request);
    const ids = (b.ids || []).filter(Boolean).slice(0, 200);
    if (!ids.length) return error(400, "no ids");
    const batches = chunk(ids, SQL_VARS);
    if (b.action === "read") await markRead(env, user, ids, b.value !== false);
    else if (b.action === "star") {
      for (const batch of batches) {
        const ph = batch.map(() => "?").join(",");
        await env.DB.prepare(
          `UPDATE messages SET is_starred = ? WHERE user_id = ? AND id IN (${ph})`,
        )
          .bind(b.value !== false ? 1 : 0, user.id, ...batch)
          .run();
      }
      await recordChanges(env, user.id, ids, "upsert");
    } else if (b.action === "movefolder" && b.value) {
      const owned = await env.DB.prepare("SELECT 1 FROM folders WHERE id = ? AND user_id = ?")
        .bind(b.value, user.id)
        .first();
      if (!owned) return error(400, "unknown folder");
      for (const batch of batches) {
        const ph = batch.map(() => "?").join(",");
        await env.DB.prepare(
          `UPDATE messages SET folder_id = ?, folder = 'inbox', trashed_at = NULL WHERE user_id = ? AND id IN (${ph})`,
        )
          .bind(b.value, user.id, ...batch)
          .run();
      }
      await recordChanges(env, user.id, ids, "upsert");
    } else if (b.action === "move" && FOLDERS.includes(b.value)) {
      for (const batch of batches) {
        const ph = batch.map(() => "?").join(",");
        await env.DB.prepare(
          `UPDATE messages SET folder = ?, folder_id = NULL, trashed_at = ? WHERE user_id = ? AND id IN (${ph})`,
        )
          .bind(b.value, b.value === "trash" ? now() : null, user.id, ...batch)
          .run();
      }
      await recordChanges(env, user.id, ids, "upsert");
    } else if (b.action === "delete")
      for (const id of ids) await deleteMessageRow(env, user.id, id);
    else return error(400, "bad action");
    return json({ ok: true, count: ids.length });
  }

  if (path === "/api/trash/empty" && method === "POST") {
    const rows = await env.DB.prepare(
      "SELECT id FROM messages WHERE user_id = ? AND folder = 'trash'",
    )
      .bind(user.id)
      .all();
    const ids = (rows.results || []).map((r) => r.id);
    for (const id of ids) await deleteMessageRow(env, user.id, id);
    return json({ ok: true, count: ids.length });
  }

  if (path === "/api/send" && method === "POST") {
    try {
      const b = await readJson(request);
      if (auth?.viaApiKey) b.track ??= false;
      const sendAt = Number(b.sendAt) || 0;
      if (sendAt > now() + 1000) {
        const id = uuid();
        await env.DB.prepare(
          "INSERT INTO scheduled_sends (id, user_id, payload_json, send_at, created_at) VALUES (?,?,?,?,?)",
        )
          .bind(id, user.id, JSON.stringify(b), sendAt, now())
          .run();
        return json({ scheduled: true, id, sendAt });
      }
      const result = await sendMessage(env, user, b);
      if (b.draftId) await deleteMessageRow(env, user.id, b.draftId);
      return json({ ok: true, ...result });
    } catch (e) {
      return error(400, e.message || "send failed", { code: e.code });
    }
  }

  if (path === "/api/scheduled-sends" && method === "GET") {
    const res = await env.DB.prepare(
      "SELECT id, payload_json, send_at, created_at FROM scheduled_sends WHERE user_id = ? ORDER BY send_at",
    )
      .bind(user.id)
      .all();
    return json({
      sends: (res.results || []).map((r) => {
        let p = {};
        try {
          p = JSON.parse(r.payload_json);
        } catch {}
        return {
          id: r.id,
          sendAt: r.send_at,
          to: p.to || [],
          subject: p.subject || "(no subject)",
        };
      }),
    });
  }
  if ((m = path.match(/^\/api\/scheduled-sends\/([\w-]+)$/)) && method === "DELETE") {
    await env.DB.prepare("DELETE FROM scheduled_sends WHERE id = ? AND user_id = ?")
      .bind(m[1], user.id)
      .run();
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/messages\/([\w-]+)\/snooze$/)) && method === "POST") {
    const b = await readJson(request);
    const until = Number(b.until) || null;
    await env.DB.prepare("UPDATE messages SET snooze_until = ? WHERE id = ? AND user_id = ?")
      .bind(until && until > now() ? until : null, m[1], user.id)
      .run();
    await recordChange(env, user.id, m[1], "upsert");
    return json({ ok: true });
  }

  if (path === "/api/drafts" && method === "POST") return saveDraft(request, env, user, null);
  if ((m = path.match(/^\/api\/drafts\/([\w-]+)$/)) && method === "PUT")
    return saveDraft(request, env, user, m[1]);

  if (path === "/api/img" && method === "GET") return proxyImage(request);
  if ((m = path.match(/^\/api\/logo\/([a-z0-9.-]+)$/)) && method === "GET")
    return brandLogo(m[1], ctx);
  if ((m = path.match(/^\/api\/gravatar\/([a-f0-9]{64})$/)) && method === "GET")
    return gravatarFace(m[1], ctx);

  if (path === "/api/attachments" && method === "POST") return uploadAttachment(request, env, user);
  if ((m = path.match(/^\/api\/attachments\/([\w-]+)\/inline$/)) && method === "GET")
    return downloadAttachment(env, user, m[1], true);
  if ((m = path.match(/^\/api\/attachments\/([\w-]+)$/))) {
    if (method === "GET") return downloadAttachment(env, user, m[1], false);
    if (method === "DELETE") {
      const row = await env.DB.prepare(
        "SELECT * FROM attachments WHERE id = ? AND user_id = ? AND message_id IS NULL",
      )
        .bind(m[1], user.id)
        .first();
      if (row) {
        await env.R2.delete(row.r2_key).catch(() => {});
        await env.DB.prepare("DELETE FROM attachments WHERE id = ?").bind(m[1]).run();
        await updateStorage(env, user.id, -(row.size || 0));
      }
      return json({ ok: true });
    }
  }

  if (path === "/api/avatar" && method === "POST") {
    const form = await request.formData();
    const file = form.get("file");
    if (!file || typeof file === "string") return error(400, "no file");
    if (!AVATAR_TYPES.has(String(file.type || "").toLowerCase()))
      return error(400, "use a PNG, JPEG, GIF, WebP, or AVIF image");
    if (file.size > 3 * 1024 * 1024) return error(413, "image too large (max 3 MiB)");
    const key = `avatar/${user.id}`;
    await env.R2.put(key, file.stream(), { httpMetadata: { contentType: file.type } });
    const avatarUrl = `/api/avatar/${user.id}?v=${now()}`;
    await env.DB.prepare("UPDATE users SET avatar_url = ? WHERE id = ?")
      .bind(avatarUrl, user.id)
      .run();
    return json({ avatarUrl });
  }
  if (path === "/api/avatar" && method === "DELETE") {
    await env.R2.delete(`avatar/${user.id}`).catch(() => {});
    await env.DB.prepare("UPDATE users SET avatar_url = NULL WHERE id = ?").bind(user.id).run();
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/avatar\/([\w-]+)$/)) && method === "GET") {
    const obj = await env.R2.get(`avatar/${m[1]}`);
    if (!obj) return error(404, "not found");
    const ct = (obj.httpMetadata?.contentType || "image/png").toLowerCase();
    const headers = new Headers();
    headers.set("content-type", AVATAR_TYPES.has(ct) ? ct : "application/octet-stream");
    headers.set("cache-control", "private, max-age=86400");
    return new Response(obj.body, { headers });
  }

  if (path === "/api/labels" && method === "GET") {
    const res = await env.DB.prepare(
      "SELECT id, name, color, rule_json FROM labels WHERE user_id = ? ORDER BY name",
    )
      .bind(user.id)
      .all();
    const labels = (res.results || []).map((l) => {
      let rule = null;
      if (typeof l.rule_json === "string") {
        try {
          rule = JSON.parse(l.rule_json);
        } catch {
          rule = null;
        }
      }
      return { id: l.id, name: l.name, color: l.color, rule };
    });
    return json({ labels });
  }
  if (path === "/api/labels" && method === "POST") {
    const b = await readJson(request);
    const name = String(b.name || "")
      .trim()
      .slice(0, 40);
    if (!name) return error(400, "name required");
    const rule = validateLabelRule(b.rule);
    if (rule === false) return error(400, "invalid rule");
    const color = String(b.color || "#8b7fd6").slice(0, 9);
    const ruleJson = rule ? JSON.stringify(rule) : null;
    const id = uuid();
    await env.DB.prepare(
      "INSERT INTO labels (id, user_id, name, color, rule_json, created_at) VALUES (?,?,?,?,?,?)",
    )
      .bind(id, user.id, name, color, ruleJson, now())
      .run();
    return json({ id, name, color, rule });
  }
  if ((m = path.match(/^\/api\/labels\/([\w-]+)$/)) && (method === "PUT" || method === "PATCH")) {
    const b = await readJson(request);
    const name = String(b.name || "")
      .trim()
      .slice(0, 40);
    if (!name) return error(400, "name required");
    const rule = validateLabelRule(b.rule);
    if (rule === false) return error(400, "invalid rule");
    const color = String(b.color || "#8b7fd6").slice(0, 9);
    const ruleJson = rule ? JSON.stringify(rule) : null;
    const res = await env.DB.prepare(
      "UPDATE labels SET name = ?, color = ?, rule_json = ? WHERE id = ? AND user_id = ?",
    )
      .bind(name, color, ruleJson, m[1], user.id)
      .run();
    if (!res.meta?.changes) return error(404, "not found");
    return json({ id: m[1], name, color, rule });
  }
  if ((m = path.match(/^\/api\/labels\/([\w-]+)$/)) && method === "DELETE") {
    await env.DB.prepare("DELETE FROM labels WHERE id = ? AND user_id = ?")
      .bind(m[1], user.id)
      .run();
    return json({ ok: true });
  }

  if (path === "/api/folders" && method === "POST") {
    const b = await readJson(request);
    const name = String(b.name || "")
      .trim()
      .slice(0, 40);
    if (!name) return error(400, "name required");
    const color = String(b.color || "#8b7fd6").slice(0, 9);
    const skipInbox = b.skipInbox ? 1 : 0;
    let alias = null;
    if (b.createAlias) {
      const localPart = String(b.localPart || "")
        .trim()
        .toLowerCase();
      if (!ALIAS_RE.test(localPart)) return error(400, "invalid alias (a-z, 0-9, . _ -)");
      const domain = String(b.domain || env.MAIL_DOMAIN)
        .trim()
        .toLowerCase();
      const allowed = await verifiedDomainSet(env, user.id);
      if (!allowed.has(domain)) return error(400, "unknown or unverified domain");
      if (await isReservedFor(env, user, localPart, domain))
        return error(400, "that address is reserved");
      const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM addresses WHERE user_id = ?")
        .bind(user.id)
        .first();
      if ((count?.n || 0) >= ALIAS_LIMIT) return error(400, `alias limit reached (${ALIAS_LIMIT})`);
      alias = `${localPart}@${domain}`;
      const taken = await env.DB.prepare("SELECT user_id FROM addresses WHERE address = ?")
        .bind(alias)
        .first();
      if (taken) return error(409, "that address is already taken");
      await env.DB.prepare(
        "INSERT INTO addresses (address, user_id, is_primary, label, created_at) VALUES (?,?,0,?,?)",
      )
        .bind(alias, user.id, name, now())
        .run();
    } else if (b.aliasAddress) {
      alias = normalizeAddr(b.aliasAddress);
      const owned = await env.DB.prepare(
        "SELECT 1 FROM addresses WHERE address = ? AND user_id = ?",
      )
        .bind(alias, user.id)
        .first();
      if (!owned) return error(400, "you don't own that alias");
    }
    const id = uuid();
    await env.DB.prepare(
      "INSERT INTO folders (id, user_id, name, color, alias_address, skip_inbox, position, created_at) VALUES (?,?,?,?,?,?,?,?)",
    )
      .bind(id, user.id, name, color, alias, skipInbox, now(), now())
      .run();
    if (alias) {
      await env.DB.prepare(
        "UPDATE messages SET folder_id = ? WHERE user_id = ? AND delivered_to = ? AND folder_id IS NULL",
      )
        .bind(id, user.id, alias)
        .run();
    }
    return json({ id, name, color, alias, skipInbox: !!skipInbox, unread: 0 });
  }
  if ((m = path.match(/^\/api\/folders\/([\w-]+)$/)) && (method === "PUT" || method === "PATCH")) {
    const b = await readJson(request);
    const row = await env.DB.prepare("SELECT * FROM folders WHERE id = ? AND user_id = ?")
      .bind(m[1], user.id)
      .first();
    if (!row) return error(404, "not found");
    const name = b.name !== undefined ? String(b.name).trim().slice(0, 40) || row.name : row.name;
    const color = b.color !== undefined ? String(b.color).slice(0, 9) : row.color;
    const skipInbox = b.skipInbox !== undefined ? (b.skipInbox ? 1 : 0) : row.skip_inbox;
    let alias = row.alias_address;
    if (b.createAlias) {
      const localPart = String(b.localPart || "")
        .trim()
        .toLowerCase();
      if (!ALIAS_RE.test(localPart)) return error(400, "invalid alias (a-z, 0-9, . _ -)");
      const dom = String(b.domain || env.MAIL_DOMAIN)
        .trim()
        .toLowerCase();
      const allowed = await verifiedDomainSet(env, user.id);
      if (!allowed.has(dom)) return error(400, "unknown or unverified domain");
      if (await isReservedFor(env, user, localPart, dom))
        return error(400, "that address is reserved");
      const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM addresses WHERE user_id = ?")
        .bind(user.id)
        .first();
      if ((count?.n || 0) >= ALIAS_LIMIT) return error(400, `alias limit reached (${ALIAS_LIMIT})`);
      alias = `${localPart}@${dom}`;
      const taken = await env.DB.prepare("SELECT user_id FROM addresses WHERE address = ?")
        .bind(alias)
        .first();
      if (taken) return error(409, "that address is already taken");
      await env.DB.prepare(
        "INSERT INTO addresses (address, user_id, is_primary, label, created_at) VALUES (?,?,0,?,?)",
      )
        .bind(alias, user.id, name, now())
        .run();
    } else if (b.aliasAddress !== undefined) {
      if (!b.aliasAddress) alias = null;
      else {
        alias = normalizeAddr(b.aliasAddress);
        const owned = await env.DB.prepare(
          "SELECT 1 FROM addresses WHERE address = ? AND user_id = ?",
        )
          .bind(alias, user.id)
          .first();
        if (!owned) return error(400, "you don't own that alias");
      }
    }
    await env.DB.prepare(
      "UPDATE folders SET name = ?, color = ?, skip_inbox = ?, alias_address = ? WHERE id = ? AND user_id = ?",
    )
      .bind(name, color, skipInbox, alias, m[1], user.id)
      .run();
    if (alias) {
      await env.DB.prepare(
        "UPDATE messages SET folder_id = ? WHERE user_id = ? AND delivered_to = ? AND folder_id IS NULL",
      )
        .bind(m[1], user.id, alias)
        .run();
    }
    return json({ id: m[1], name, color, alias, skipInbox: !!skipInbox });
  }
  if ((m = path.match(/^\/api\/folders\/([\w-]+)$/)) && method === "DELETE") {
    await env.DB.prepare("UPDATE messages SET folder_id = NULL WHERE folder_id = ? AND user_id = ?")
      .bind(m[1], user.id)
      .run();
    await env.DB.prepare("DELETE FROM folders WHERE id = ? AND user_id = ?")
      .bind(m[1], user.id)
      .run();
    return json({ ok: true });
  }

  if (path === "/api/filters" && method === "GET") {
    return json({ filters: await loadFilters(env, user.id) });
  }
  const filterEdit = method === "PUT" ? path.match(/^\/api\/filters\/([\w-]+)$/) : null;
  if (
    filterEdit ||
    (method === "POST" && (path === "/api/filters" || path === "/api/filters/preview"))
  ) {
    const b = await readJson(request);
    const [labelRows, folderRows] = await Promise.all([
      env.DB.prepare("SELECT id FROM labels WHERE user_id = ?").bind(user.id).all(),
      env.DB.prepare("SELECT id FROM folders WHERE user_id = ?").bind(user.id).all(),
    ]);
    const preview = path === "/api/filters/preview";
    const v = validateFilter(preview ? { ...b, actions: [{ type: "read" }] } : b, {
      labels: new Set((labelRows.results || []).map((r) => r.id)),
      folders: new Set((folderRows.results || []).map((r) => r.id)),
    });
    if (v.error) return error(400, v.error);
    const f = v.filter;
    if (preview) {
      const rows = await env.DB.prepare(
        "SELECT id, thread_id, from_addr, from_name, to_json, cc_json, delivered_to, subject, substr(body_text, 1, 20000) AS body, has_attachments, date FROM messages WHERE user_id = ? AND folder NOT IN ('sent', 'drafts') AND is_draft = 0 ORDER BY date DESC LIMIT 500",
      )
        .bind(user.id)
        .all();
      const cache = new Map();
      const hits = (rows.results || []).filter((r) =>
        filterMatches(f, messageFields(rowToFilterMsg(r)), cache),
      );
      return json({
        scanned: rows.results?.length || 0,
        matched: hits.length,
        samples: hits.slice(0, 5).map((r) => ({
          id: r.id,
          threadId: r.thread_id,
          from: r.from_name || r.from_addr,
          subject: r.subject,
          date: r.date,
        })),
      });
    }
    if (filterEdit) {
      const res = await env.DB.prepare(
        "UPDATE filters SET name = ?, match_mode = ?, conditions_json = ?, actions_json = ?, enabled = ?, stop = ? WHERE id = ? AND user_id = ?",
      )
        .bind(
          f.name || null,
          f.match,
          JSON.stringify(f.conditions),
          JSON.stringify(f.actions),
          f.enabled ? 1 : 0,
          f.stop ? 1 : 0,
          filterEdit[1],
          user.id,
        )
        .run();
      if (!res.meta?.changes) return error(404, "not found");
      return json({ id: filterEdit[1], ...f });
    }
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM filters WHERE user_id = ?")
      .bind(user.id)
      .first();
    if ((count?.n || 0) >= MAX_FILTERS) return error(400, `filter limit reached (${MAX_FILTERS})`);
    const first = f.conditions[0];
    const id = uuid();
    await env.DB.prepare(
      "INSERT INTO filters (id, user_id, field, match_value, action, action_value, position, created_at, name, match_mode, conditions_json, actions_json, enabled, stop) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    )
      .bind(
        id,
        user.id,
        first.field,
        first.value,
        f.actions[0].type,
        f.actions[0].value || null,
        b.top ? -1 - (count?.n || 0) : count?.n || 0,
        now(),
        f.name || null,
        f.match,
        JSON.stringify(f.conditions),
        JSON.stringify(f.actions),
        f.enabled ? 1 : 0,
        f.stop ? 1 : 0,
      )
      .run();
    return json({ id, ...f, hits: 0, lastHitAt: null });
  }
  if (path === "/api/filters/reorder" && method === "POST") {
    const b = await readJson(request);
    const ids = Array.isArray(b.ids)
      ? b.ids.filter((x) => typeof x === "string").slice(0, MAX_FILTERS)
      : [];
    if (!ids.length) return error(400, "ids required");
    await env.DB.batch(
      ids.map((id, i) =>
        env.DB.prepare("UPDATE filters SET position = ? WHERE id = ? AND user_id = ?").bind(
          i,
          id,
          user.id,
        ),
      ),
    );
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/filters\/([\w-]+)\/apply$/)) && method === "POST") {
    const filter = (await loadFilters(env, user.id)).find((x) => x.id === m[1]);
    if (!filter) return error(404, "not found");
    const rows = await env.DB.prepare(
      "SELECT id, thread_id, from_addr, from_name, to_json, cc_json, delivered_to, subject, substr(body_text, 1, 20000) AS body, has_attachments FROM messages WHERE user_id = ? AND folder NOT IN ('sent', 'drafts', 'trash') AND is_draft = 0 ORDER BY date DESC LIMIT 2000",
    )
      .bind(user.id)
      .all();
    const cache = new Map();
    const ids = (rows.results || [])
      .filter((r) => filterMatches(filter, messageFields(rowToFilterMsg(r)), cache))
      .map((r) => r.id);
    if (!ids.length) return json({ ok: true, updated: 0 });
    const types = new Set(filter.actions.map((x) => x.type));
    const result = {
      read: types.has("read"),
      star: types.has("star"),
      folder: types.has("block") ? "trash" : null,
      folderId: null,
      labels: filter.actions.filter((x) => x.type === "label").map((x) => x.value),
    };
    for (const x of filter.actions) {
      if (x.type === "archive" || x.type === "trash" || x.type === "spam") {
        result.folder = x.type;
        result.folderId = null;
      } else if (x.type === "move") {
        result.folder = null;
        result.folderId = x.value;
      }
    }
    const folder = result.folder;
    const ts = now();
    const stmts = [];
    for (const batch of chunk(ids, 90)) {
      const ph = batch.map(() => "?").join(",");
      if (result.read)
        stmts.push(
          env.DB.prepare(
            `UPDATE messages SET is_read = 1 WHERE user_id = ? AND id IN (${ph})`,
          ).bind(user.id, ...batch),
        );
      if (result.star)
        stmts.push(
          env.DB.prepare(
            `UPDATE messages SET is_starred = 1 WHERE user_id = ? AND id IN (${ph})`,
          ).bind(user.id, ...batch),
        );
      if (folder)
        stmts.push(
          env.DB.prepare(
            `UPDATE messages SET folder = ?, folder_id = NULL, trashed_at = ? WHERE user_id = ? AND id IN (${ph})`,
          ).bind(folder, folder === "trash" ? ts : null, user.id, ...batch),
        );
      else if (result.folderId)
        stmts.push(
          env.DB.prepare(
            `UPDATE messages SET folder = 'inbox', folder_id = ?, trashed_at = NULL WHERE user_id = ? AND id IN (${ph})`,
          ).bind(result.folderId, user.id, ...batch),
        );
      for (const label of result.labels)
        for (const id of batch)
          stmts.push(
            env.DB.prepare(
              "INSERT OR IGNORE INTO message_labels (message_id, label_id) SELECT ?, ? WHERE EXISTS (SELECT 1 FROM labels WHERE id = ? AND user_id = ?)",
            ).bind(id, label, label, user.id),
          );
    }
    for (const part of chunk(stmts, 50)) await env.DB.batch(part);
    await recordChanges(env, user.id, ids, "upsert");
    return json({ ok: true, updated: ids.length });
  }
  if ((m = path.match(/^\/api\/filters\/([\w-]+)$/)) && method === "DELETE") {
    await env.DB.prepare("DELETE FROM filters WHERE id = ? AND user_id = ?")
      .bind(m[1], user.id)
      .run();
    return json({ ok: true });
  }

  if (path === "/api/alias-domains" && method === "GET") {
    const set = await verifiedDomainSet(env, user.id);
    const builtIn = String(env.MAIL_DOMAIN || "").toLowerCase();
    const domains = [...set].sort((a, b) =>
      a === builtIn ? -1 : b === builtIn ? 1 : a.localeCompare(b),
    );
    return json({ domains, builtIn });
  }

  if (path === "/api/hidden-aliases" && method === "GET") {
    const res = await env.DB.prepare(
      "SELECT address, label, enabled, recv_count, last_seen, created_at FROM addresses WHERE user_id = ? AND kind = 'hidden' ORDER BY created_at DESC",
    )
      .bind(user.id)
      .all();
    return json({
      aliases: (res.results || []).map((r) => ({
        address: r.address,
        label: r.label || "",
        enabled: !!r.enabled,
        recvCount: r.recv_count || 0,
        lastSeen: r.last_seen || null,
        createdAt: r.created_at,
      })),
    });
  }
  if (path === "/api/hidden-aliases" && method === "POST") {
    const b = await readJson(request);
    const label = String(b.label || "").slice(0, 80);
    const domain = String(b.domain || env.MAIL_DOMAIN)
      .trim()
      .toLowerCase();
    const allowed = await verifiedDomainSet(env, user.id);
    if (!allowed.has(domain)) return error(400, "unknown or unverified domain");
    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM addresses WHERE user_id = ? AND kind = 'hidden'",
    )
      .bind(user.id)
      .first();
    if ((count?.n || 0) >= HIDDEN_LIMIT) return error(400, `alias limit reached (${HIDDEN_LIMIT})`);
    let address = "";
    for (let i = 0; i < 5; i++) {
      const candidate = `${genHiddenLocal()}@${domain}`;
      const taken = await env.DB.prepare("SELECT user_id FROM addresses WHERE address = ?")
        .bind(candidate)
        .first();
      if (!taken) {
        address = candidate;
        break;
      }
    }
    if (!address) return error(500, "could not generate a unique alias, try again");
    await env.DB.prepare(
      "INSERT INTO addresses (address, user_id, is_primary, label, kind, enabled, created_at) VALUES (?,?,0,?,'hidden',1,?)",
    )
      .bind(address, user.id, label, now())
      .run();
    return json({ address, label, enabled: true, recvCount: 0, lastSeen: null, createdAt: now() });
  }
  if ((m = path.match(/^\/api\/hidden-aliases\/([^/]+)\/senders$/)) && method === "GET") {
    const address = normalizeAddr(decodeURIComponent(m[1]));
    const res = await env.DB.prepare(
      "SELECT from_addr, from_name, COUNT(*) AS n, MAX(date) AS last FROM messages WHERE user_id = ? AND to_json LIKE ? GROUP BY from_addr ORDER BY n DESC LIMIT 50",
    )
      .bind(user.id, `%"${address}"%`)
      .all();
    return json({
      senders: (res.results || []).map((r) => ({
        address: r.from_addr,
        name: r.from_name || "",
        count: r.n || 0,
        last: r.last || null,
      })),
    });
  }
  if ((m = path.match(/^\/api\/hidden-aliases\/([^/]+)$/)) && method === "PATCH") {
    const address = normalizeAddr(decodeURIComponent(m[1]));
    const row = await env.DB.prepare(
      "SELECT address FROM addresses WHERE address = ? AND user_id = ? AND kind = 'hidden'",
    )
      .bind(address, user.id)
      .first();
    if (!row) return error(404, "not found");
    const b = await readJson(request);
    if (typeof b.enabled === "boolean") {
      await env.DB.prepare("UPDATE addresses SET enabled = ? WHERE address = ? AND user_id = ?")
        .bind(b.enabled ? 1 : 0, address, user.id)
        .run();
    }
    if (typeof b.label === "string") {
      await env.DB.prepare("UPDATE addresses SET label = ? WHERE address = ? AND user_id = ?")
        .bind(b.label.slice(0, 80), address, user.id)
        .run();
    }
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/hidden-aliases\/([^/]+)$/)) && method === "DELETE") {
    const address = normalizeAddr(decodeURIComponent(m[1]));
    await env.DB.prepare(
      "DELETE FROM addresses WHERE address = ? AND user_id = ? AND kind = 'hidden'",
    )
      .bind(address, user.id)
      .run();
    return json({ ok: true });
  }

  if (path === "/api/aliases" && method === "GET") {
    return json({
      addresses: await listAddresses(env, user.id),
      shared: await listShared(env, user.id),
    });
  }
  if (path === "/api/aliases" && method === "POST") {
    const b = await readJson(request);
    const localPart = String(b.localPart || "")
      .trim()
      .toLowerCase();
    if (!ALIAS_RE.test(localPart)) return error(400, "invalid alias (a-z, 0-9, . _ - ; up to 64)");
    const domain = String(b.domain || env.MAIL_DOMAIN)
      .trim()
      .toLowerCase();
    const allowed = await verifiedDomainSet(env, user.id);
    if (!allowed.has(domain)) return error(400, "unknown or unverified domain");
    if (await isReservedFor(env, user, localPart, domain))
      return error(400, "that address is reserved");
    const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM addresses WHERE user_id = ?")
      .bind(user.id)
      .first();
    if ((count?.n || 0) >= ALIAS_LIMIT) return error(400, `alias limit reached (${ALIAS_LIMIT})`);
    const address = `${localPart}@${domain}`;
    const taken = await env.DB.prepare("SELECT user_id FROM addresses WHERE address = ?")
      .bind(address)
      .first();
    if (taken) return error(409, "that address is already taken");
    await env.DB.prepare(
      "INSERT INTO addresses (address, user_id, is_primary, created_at) VALUES (?,?,0,?)",
    )
      .bind(address, user.id, now())
      .run();
    return json({ address, isPrimary: false });
  }
  if ((m = path.match(/^\/api\/aliases\/([^/]+)\/members$/)) && method === "GET") {
    const address = normalizeAddr(decodeURIComponent(m[1]));
    const owned = await env.DB.prepare("SELECT 1 FROM addresses WHERE address = ? AND user_id = ?")
      .bind(address, user.id)
      .first();
    if (!owned) return error(404, "not found");
    const { results } = await env.DB.prepare(
      "SELECT u.id, u.username, u.address, u.display_name, u.avatar_url FROM address_members m JOIN users u ON u.id = m.user_id WHERE m.address = ? ORDER BY m.created_at",
    )
      .bind(address)
      .all();
    return json({
      members: (results || []).map((r) => ({
        id: r.id,
        username: r.username,
        address: r.address,
        displayName: r.display_name || "",
        avatar: r.avatar_url || null,
      })),
    });
  }
  if ((m = path.match(/^\/api\/aliases\/([^/]+)\/members$/)) && method === "POST") {
    const address = normalizeAddr(decodeURIComponent(m[1]));
    const owned = await env.DB.prepare(
      "SELECT kind, is_primary FROM addresses WHERE address = ? AND user_id = ?",
    )
      .bind(address, user.id)
      .first();
    if (!owned) return error(404, "not found");
    if (owned.kind !== "standard") return error(400, "hidden aliases can't be shared");
    if (owned.is_primary) return error(400, "add a separate address to share, like support@");
    const b = await readJson(request);
    const who = String(b.who || "")
      .trim()
      .toLowerCase()
      .replace(/^@/, "");
    if (!who || who.length > 254) return error(400, "enter a username or address");
    const target = await env.DB.prepare(
      "SELECT u.id, u.username, u.address, u.display_name, u.avatar_url FROM users u WHERE u.username = ? OR u.id = (SELECT user_id FROM addresses WHERE address = ? AND kind = 'standard')",
    )
      .bind(who, normalizeAddr(who))
      .first();
    if (!target) return error(404, "no estrogen.delivery user with that name or address");
    if (target.id === user.id) return error(400, "you already own this address");
    const count = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM address_members WHERE address = ?",
    )
      .bind(address)
      .first();
    if ((count?.n || 0) >= 20) return error(400, "an address can be shared with at most 20 people");
    await env.DB.prepare(
      "INSERT OR IGNORE INTO address_members (address, user_id, created_at) VALUES (?,?,?)",
    )
      .bind(address, target.id, now())
      .run();
    return json({
      member: {
        id: target.id,
        username: target.username,
        address: target.address,
        displayName: target.display_name || "",
        avatar: target.avatar_url || null,
      },
    });
  }
  if ((m = path.match(/^\/api\/aliases\/([^/]+)\/members\/([\w-]+)$/)) && method === "DELETE") {
    const address = normalizeAddr(decodeURIComponent(m[1]));
    const memberId = m[2];
    const owned = await env.DB.prepare("SELECT 1 FROM addresses WHERE address = ? AND user_id = ?")
      .bind(address, user.id)
      .first();
    if (!owned && memberId !== user.id) return error(404, "not found");
    await env.DB.prepare("DELETE FROM address_members WHERE address = ? AND user_id = ?")
      .bind(address, memberId)
      .run();
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/aliases\/([^/]+)\/identity$/)) && method === "PATCH") {
    const address = normalizeAddr(decodeURIComponent(m[1]));
    const owned = await env.DB.prepare("SELECT 1 FROM addresses WHERE address = ? AND user_id = ?")
      .bind(address, user.id)
      .first();
    if (!owned) return error(404, "not found");
    const b = await readJson(request);
    const displayName = String(b.displayName ?? "")
      .replace(/[\r\n]+/g, " ")
      .slice(0, 80);
    const signature = String(b.signature ?? "").slice(0, 2000);
    await env.DB.prepare(
      "UPDATE addresses SET display_name = ?, signature = ? WHERE address = ? AND user_id = ?",
    )
      .bind(displayName || null, signature || null, address, user.id)
      .run();
    return json({ address, displayName, signature });
  }
  if ((m = path.match(/^\/api\/aliases\/([^/]+)\/avatar$/)) && method === "GET") {
    const address = normalizeAddr(decodeURIComponent(m[1]));
    const obj = await env.R2.get(`aliasavatar/${address}`);
    if (!obj) return error(404, "not found");
    const ct = (obj.httpMetadata?.contentType || "image/png").toLowerCase();
    const headers = new Headers();
    headers.set("content-type", AVATAR_TYPES.has(ct) ? ct : "application/octet-stream");
    headers.set("cache-control", "private, max-age=86400");
    return new Response(obj.body, { headers });
  }
  if ((m = path.match(/^\/api\/aliases\/([^/]+)\/avatar$/)) && method === "POST") {
    const address = normalizeAddr(decodeURIComponent(m[1]));
    const owned = await env.DB.prepare("SELECT 1 FROM addresses WHERE address = ? AND user_id = ?")
      .bind(address, user.id)
      .first();
    if (!owned) return error(404, "not found");
    const form = await request.formData();
    const file = form.get("file");
    if (!file || typeof file === "string") return error(400, "no file");
    if (!AVATAR_TYPES.has(String(file.type || "").toLowerCase()))
      return error(400, "use a PNG, JPEG, GIF, WebP, or AVIF image");
    if (file.size > 3 * 1024 * 1024) return error(413, "image too large (max 3 MiB)");
    await env.R2.put(`aliasavatar/${address}`, file.stream(), {
      httpMetadata: { contentType: file.type },
    });
    const avatarUrl = `/api/aliases/${encodeURIComponent(address)}/avatar?v=${now()}`;
    await env.DB.prepare("UPDATE addresses SET avatar_url = ? WHERE address = ? AND user_id = ?")
      .bind(avatarUrl, address, user.id)
      .run();
    return json({ avatar: avatarUrl });
  }
  if ((m = path.match(/^\/api\/aliases\/([^/]+)\/avatar$/)) && method === "DELETE") {
    const address = normalizeAddr(decodeURIComponent(m[1]));
    await env.R2.delete(`aliasavatar/${address}`).catch(() => {});
    await env.DB.prepare("UPDATE addresses SET avatar_url = NULL WHERE address = ? AND user_id = ?")
      .bind(address, user.id)
      .run();
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/aliases\/(.+)$/)) && method === "DELETE") {
    const address = normalizeAddr(decodeURIComponent(m[1]));
    const row = await env.DB.prepare(
      "SELECT is_primary FROM addresses WHERE address = ? AND user_id = ?",
    )
      .bind(address, user.id)
      .first();
    if (!row) return error(404, "not found");
    if (row.is_primary) return error(400, "cannot remove your primary address");
    await env.DB.prepare("DELETE FROM addresses WHERE address = ? AND user_id = ?")
      .bind(address, user.id)
      .run();
    return json({ ok: true });
  }
  if (path === "/api/aliases/primary" && method === "POST") {
    const b = await readJson(request);
    const address = normalizeAddr(b.address || "");
    const row = await env.DB.prepare(
      "SELECT address FROM addresses WHERE address = ? AND user_id = ?",
    )
      .bind(address, user.id)
      .first();
    if (!row) return error(404, "not found");
    await env.DB.batch([
      env.DB.prepare("UPDATE addresses SET is_primary = 0 WHERE user_id = ?").bind(user.id),
      env.DB.prepare("UPDATE addresses SET is_primary = 1 WHERE address = ? AND user_id = ?").bind(
        address,
        user.id,
      ),
      env.DB.prepare("UPDATE users SET address = ? WHERE id = ?").bind(address, user.id),
    ]);
    return json({ ok: true });
  }

  if (path === "/api/keys" && (method === "GET" || method === "POST")) {
    if (!auth?.session) return error(403, "use the web app to manage keys");
    if (method === "GET") {
      const res = await env.DB.prepare(
        "SELECT id, name, prefix, created_at, last_used FROM api_keys WHERE user_id = ? ORDER BY created_at DESC",
      )
        .bind(user.id)
        .all();
      return json({ keys: res.results || [] });
    }
    const b = await readJson(request);
    const name = String(b.name || "")
      .trim()
      .slice(0, 80);
    const key = `emk_${randomToken(20)}`;
    const prefix = key.slice(0, 12);
    const keyHash = await sha256Hex(key);
    const id = uuid();
    const createdAt = now();
    await env.DB.prepare(
      "INSERT INTO api_keys (id, user_id, name, key_hash, prefix, created_at) VALUES (?,?,?,?,?,?)",
    )
      .bind(id, user.id, name, keyHash, prefix, createdAt)
      .run();
    return json({ id, name, prefix, key, created_at: createdAt });
  }
  if ((m = path.match(/^\/api\/keys\/([\w-]+)$/)) && method === "DELETE") {
    if (!auth?.session) return error(403, "use the web app to manage keys");
    await env.DB.prepare("DELETE FROM api_keys WHERE id = ? AND user_id = ?")
      .bind(m[1], user.id)
      .run();
    return json({ ok: true });
  }

  if (path === "/api/pgp" && method === "GET") {
    if (!auth?.session && !auth?.viaApiKey) return error(403, "use the web app to manage pgp keys");
    const row = await env.DB.prepare(
      "SELECT pgp_enabled, pgp_public_key, pgp_private_key_enc FROM users WHERE id = ?",
    )
      .bind(user.id)
      .first();
    return json({
      enabled: !!row?.pgp_enabled,
      publicKey: row?.pgp_public_key || null,
      privateKeyEnc: row?.pgp_private_key_enc || null,
    });
  }
  if (path === "/api/pgp/enable" && method === "POST") {
    if (!auth?.session && !auth?.viaApiKey) return error(403, "use the web app to manage pgp keys");
    const b = await readJson(request);
    const publicKey = String(b.publicKey || "");
    const privateKeyEnc = String(b.privateKeyEnc || "");
    if (!publicKey || !privateKeyEnc) return error(400, "publicKey and privateKeyEnc required");
    let nextKey;
    try {
      nextKey = await openpgp.readKey({ armoredKey: publicKey });
    } catch {
      return error(400, "invalid armored public key");
    }
    const current = await env.DB.prepare(
      "SELECT pgp_public_key, settings_json FROM users WHERE id = ?",
    )
      .bind(user.id)
      .first();
    const isPq = (key) =>
      key.getSubkeys().some((k) => k.getAlgorithmInfo().algorithm === "mlkem768X25519");
    let settingsJson = current?.settings_json || "{}";
    if (current?.pgp_public_key) {
      let prevKey = null;
      try {
        prevKey = await openpgp.readKey({ armoredKey: current.pgp_public_key });
      } catch {}
      if (prevKey && prevKey.getFingerprint() === nextKey.getFingerprint()) {
        const kept = new Set(nextKey.getSubkeys().map((k) => k.getKeyID().toHex()));
        if (prevKey.getSubkeys().some((k) => !kept.has(k.getKeyID().toHex()))) {
          return error(400, "the new key drops a subkey, old mail would become unreadable");
        }
        if (!isPq(prevKey) && isPq(nextKey)) {
          const settings = JSON.parse(settingsJson);
          if (!settings.pqNotice) settings.pqNotice = "new";
          settingsJson = JSON.stringify(settings);
        }
      }
    }
    await env.DB.prepare(
      "UPDATE users SET pgp_public_key = ?, pgp_private_key_enc = ?, pgp_enabled = 1, settings_json = ? WHERE id = ?",
    )
      .bind(publicKey, privateKeyEnc, settingsJson, user.id)
      .run();
    return json({ ok: true });
  }
  if (path === "/api/pgp" && method === "DELETE") {
    if (!auth?.session && !auth?.viaApiKey) return error(403, "use the web app to manage pgp keys");
    await env.DB.prepare(
      "UPDATE users SET pgp_public_key = NULL, pgp_private_key_enc = NULL, pgp_enabled = 0 WHERE id = ?",
    )
      .bind(user.id)
      .run();
    return json({ ok: true });
  }
  if (path === "/api/pgp/pubkey" && method === "GET") {
    const address = normalizeAddr(url.searchParams.get("address") || "");
    if (!address) return error(400, "address required");
    const saved = await env.DB.prepare(
      "SELECT public_key FROM pgp_keys WHERE user_id = ? AND address = ?",
    )
      .bind(user.id, address)
      .first();
    if (saved?.public_key) return json({ publicKey: saved.public_key, source: "keyring" });
    const row = await env.DB.prepare(
      "SELECT u.pgp_public_key AS pk FROM addresses a JOIN users u ON u.id = a.user_id WHERE a.address = ? AND u.pgp_enabled = 1 AND u.pgp_public_key IS NOT NULL",
    )
      .bind(address)
      .first();
    if (!row?.pk) return error(404, "no public key");
    return json({ publicKey: row.pk, source: "directory" });
  }
  if (path === "/api/pgp/keys" && method === "GET") {
    const res = await env.DB.prepare(
      "SELECT address, name, fingerprint, created_at FROM pgp_keys WHERE user_id = ? ORDER BY address",
    )
      .bind(user.id)
      .all();
    return json({
      keys: (res.results || []).map((k) => ({
        address: k.address,
        name: k.name || "",
        fingerprint: k.fingerprint || "",
        createdAt: k.created_at,
      })),
    });
  }
  if (path === "/api/pgp/keys" && method === "POST") {
    const b = await readJson(request);
    const address = normalizeAddr(b.address || "");
    const publicKey = String(b.publicKey || "").trim();
    if (!isValidEmail(address)) return error(400, "invalid address");
    let name = "";
    let fingerprint = "";
    let key;
    try {
      key = await openpgp.readKey({ armoredKey: publicKey });
    } catch {
      return error(400, "that isn't a valid PGP public key");
    }
    try {
      fingerprint = key.getFingerprint();
    } catch {}
    try {
      const uid = key.getUserIDs?.()[0] || "";
      const m = uid.match(/^(.*?)\s*<([^>]+)>/);
      name = (m ? m[1] || m[2] : uid).trim();
    } catch {}
    await env.DB.prepare(
      "INSERT INTO pgp_keys (user_id, address, public_key, name, fingerprint, created_at) VALUES (?,?,?,?,?,?) ON CONFLICT(user_id, address) DO UPDATE SET public_key = excluded.public_key, name = excluded.name, fingerprint = excluded.fingerprint",
    )
      .bind(user.id, address, publicKey, name || null, fingerprint || null, now())
      .run();
    return json({ address, name, fingerprint });
  }
  if ((m = path.match(/^\/api\/pgp\/keys\/(.+)$/)) && method === "DELETE") {
    const address = normalizeAddr(decodeURIComponent(m[1]));
    await env.DB.prepare("DELETE FROM pgp_keys WHERE user_id = ? AND address = ?")
      .bind(user.id, address)
      .run();
    return json({ ok: true });
  }

  if (path === "/api/contacts" && method === "GET") {
    const q = (url.searchParams.get("q") || "").toLowerCase().trim();
    const limit = clampInt(url.searchParams.get("limit"), 1, 20, 8);
    const selfAddrs = new Set((await listAddresses(env, user.id)).map((a) => a.address));
    const rows = q
      ? (
          await env.DB.prepare(
            "SELECT address, name, count, last_seen FROM contacts WHERE user_id = ? AND (address LIKE ? OR name LIKE ?) ORDER BY count DESC, last_seen DESC LIMIT 60",
          )
            .bind(user.id, `%${q}%`, `%${q}%`)
            .all()
        ).results || []
      : (
          await env.DB.prepare(
            "SELECT address, name, count, last_seen FROM contacts WHERE user_id = ? ORDER BY last_seen DESC, count DESC LIMIT 60",
          )
            .bind(user.id)
            .all()
        ).results || [];

    const today = now();
    const ranked = rows
      .filter((r) => r.address && !selfAddrs.has(r.address))
      .map((r) => {
        const ageDays = Math.max(0, (today - (r.last_seen || 0)) / 86400000);
        const recencyBoost = 2 ** (-ageDays / 30);
        return { ...r, score: Math.log2((r.count || 1) + 1) * recencyBoost };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);

    const contacts = ranked.map((r) => ({ address: r.address, name: r.name || "" }));
    const addrs = contacts.map((c) => c.address);
    if (addrs.length) {
      const ph = addrs.map(() => "?").join(",");
      const av = await env.DB.prepare(
        `SELECT a.address, u.avatar_url, u.display_name FROM addresses a JOIN users u ON u.id = a.user_id WHERE a.address IN (${ph})`,
      )
        .bind(...addrs)
        .all();
      const map = {};
      for (const r of av.results || []) map[r.address] = r;
      for (const c of contacts) {
        const hit = map[c.address];
        if (hit?.avatar_url) c.avatar = hit.avatar_url;
        if (!c.name && hit?.display_name) c.name = hit.display_name;
      }
    }
    return json({ contacts });
  }

  if (path === "/api/push/key" && method === "GET") {
    return json({ key: env.VAPID_PUBLIC_KEY || null });
  }
  if (path === "/api/push/subscribe" && method === "POST") {
    const b = await readJson(request);
    const endpoint = String(b.endpoint || "");
    const p256dh = String(b.keys?.p256dh || "");
    const authKey = String(b.keys?.auth || "");
    if (!endpoint || !p256dh || !authKey) return error(400, "endpoint and keys required");
    if (!isAllowedPushEndpoint(endpoint)) return error(400, "invalid push endpoint");
    await env.DB.prepare(
      `INSERT INTO push_subscriptions (id, user_id, endpoint, p256dh, auth, created_at) VALUES (?,?,?,?,?,?)
       ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth
       WHERE push_subscriptions.user_id = excluded.user_id`,
    )
      .bind(uuid(), user.id, endpoint, p256dh, authKey, now())
      .run();
    return json({ ok: true });
  }
  if (path === "/api/push/unsubscribe" && method === "POST") {
    const b = await readJson(request);
    const endpoint = String(b.endpoint || "");
    if (endpoint) {
      await env.DB.prepare("DELETE FROM push_subscriptions WHERE endpoint = ? AND user_id = ?")
        .bind(endpoint, user.id)
        .run();
    }
    return json({ ok: true });
  }
  if (path === "/api/push/latest" && method === "GET") {
    const reminder = await dueReminder(env, user.id);
    if (reminder) return json({ count: 0, ...reminder });
    const unread = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM messages WHERE user_id = ? AND folder = 'inbox' AND is_read = 0",
    )
      .bind(user.id)
      .first();
    const count = unread?.n || 0;
    const latest = await env.DB.prepare(
      "SELECT from_name, from_addr, subject FROM messages WHERE user_id = ? AND folder = 'inbox' AND is_read = 0 ORDER BY date DESC LIMIT 1",
    )
      .bind(user.id)
      .first();
    if (!latest) return json({ count: 0, title: "New mail", body: "" });
    const sender = latest.from_name || latest.from_addr || "New mail";
    return json({
      count,
      title: count > 1 ? `${sender} and ${count - 1} more` : sender,
      body: latest.subject || "(no subject)",
    });
  }

  if (path === "/api/settings" && method === "PUT") {
    const b = await readJson(request);
    const incoming = b.settings || {};
    if (!user.is_admin) incoming.catchAll = false;
    const previous = JSON.parse(user.settings_json || "{}");
    if (previous.calFeedToken) incoming.calFeedToken = previous.calFeedToken;
    if (!(previous.pqNotice === "new" && incoming.pqNotice === "seen"))
      incoming.pqNotice = previous.pqNotice;
    const settings = JSON.stringify(incoming);
    await env.DB.prepare(
      "UPDATE users SET display_name = ?, signature = ?, settings_json = ? WHERE id = ?",
    )
      .bind(
        String(b.displayName ?? user.display_name)
          .replace(/[\r\n]+/g, " ")
          .slice(0, 80),
        String(b.signature ?? user.signature).slice(0, 2000),
        settings,
        user.id,
      )
      .run();
    const updated = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(user.id).first();
    return json({ user: publicUser(updated) });
  }

  if (path === "/api/domains" && method === "GET") {
    const res = await env.DB.prepare(
      "SELECT id, domain, verified, send_verified, public, public_pending, verify_token, created_at, relay_url, relay_secret_enc, relay_ok, relay_checked_at FROM domains WHERE owner_id = ? ORDER BY created_at DESC",
    )
      .bind(user.id)
      .all();
    const custom = (res.results || []).map((r) => ({
      id: r.id,
      domain: r.domain,
      verified: !!r.verified,
      sendVerified: !!r.send_verified,
      public: !!r.public,
      publicPending: !!r.public_pending,
      verifyToken: r.verify_token || "",
      createdAt: r.created_at,
      builtIn: false,
      isByod: !!r.relay_secret_enc,
      relayUrl: r.relay_url || "",
      relayOk: r.relay_ok === null || r.relay_ok === undefined ? null : !!r.relay_ok,
      relayCheckedAt: r.relay_checked_at || null,
    }));
    const builtIn = {
      id: "builtin",
      domain: String(env.MAIL_DOMAIN || "").toLowerCase(),
      verified: true,
      sendVerified: true,
      public: true,
      createdAt: null,
      builtIn: true,
    };
    return json({ domains: [builtIn, ...custom] });
  }
  if (path === "/api/domains/public" && method === "GET") {
    const res = await env.DB.prepare(
      "SELECT domain FROM domains WHERE public = 1 AND verified = 1 AND owner_id != ? ORDER BY domain",
    )
      .bind(user.id)
      .all();
    return json({ domains: (res.results || []).map((r) => r.domain) });
  }
  if (path === "/api/domains" && method === "POST") {
    const b = await readJson(request);
    const domain = String(b.domain || "")
      .trim()
      .toLowerCase();
    if (!DOMAIN_RE.test(domain)) return error(400, "invalid domain");
    if (domain === String(env.MAIL_DOMAIN || "").toLowerCase())
      return error(409, "that is the built-in domain");
    const exists = await env.DB.prepare("SELECT id FROM domains WHERE domain = ? AND owner_id = ?")
      .bind(domain, user.id)
      .first();
    if (exists) return error(409, "you already added this domain");
    const id = uuid();
    const verifyToken = randomToken(16);
    await env.DB.prepare(
      "INSERT INTO domains (id, domain, verified, owner_id, verify_token, created_at, added_by) VALUES (?,?,0,?,?,?,?)",
    )
      .bind(id, domain, user.id, verifyToken, now(), user.id)
      .run();
    return json({
      id,
      domain,
      verified: false,
      public: false,
      verifyToken,
      createdAt: now(),
      builtIn: false,
    });
  }
  if (path === "/api/domains/byod" && method === "POST") {
    const b = await readJson(request);
    const domain = String(b.domain || "")
      .trim()
      .toLowerCase();
    if (!DOMAIN_RE.test(domain)) return error(400, "invalid domain");
    if (domain === String(env.MAIL_DOMAIN || "").toLowerCase())
      return error(409, "that is the built-in domain");
    const exists = await env.DB.prepare(
      "SELECT id, relay_secret_enc, relay_url, verified FROM domains WHERE domain = ? AND owner_id = ?",
    )
      .bind(domain, user.id)
      .first();
    if (exists) {
      if (!exists.relay_secret_enc) return error(409, "you already added this domain");
      const secret = await decryptRelaySecret(env, domain, exists.relay_secret_enc);
      return json({
        id: exists.id,
        domain,
        relayConfig: relayConfigToken(secret, domain, url.origin),
        deployUrl: RELAY_DEPLOY_URL,
        relayUrl: exists.relay_url || "",
        verified: !!exists.verified,
      });
    }
    const id = uuid();
    const verifyToken = randomToken(16);
    const secret = generateRelaySecret();
    const secretEnc = await encryptSecret(env, domain, secret);
    await env.DB.prepare(
      "INSERT INTO domains (id, domain, verified, owner_id, verify_token, created_at, added_by, relay_secret_enc) VALUES (?,?,0,?,?,?,?,?)",
    )
      .bind(id, domain, user.id, verifyToken, now(), user.id, secretEnc)
      .run();
    return json({
      id,
      domain,
      relayConfig: relayConfigToken(secret, domain, url.origin),
      deployUrl: RELAY_DEPLOY_URL,
      relayUrl: "",
      verified: false,
    });
  }
  if ((m = path.match(/^\/api\/domains\/([\w-]+)\/relay$/)) && method === "POST") {
    const b = await readJson(request);
    const rawRelay = String(b.relayUrl || "").trim();
    const relayUrl = /^[a-z][a-z\d+.-]*:\/\//i.test(rawRelay) ? rawRelay : `https://${rawRelay}`;
    let ru;
    try {
      ru = new URL(relayUrl);
    } catch {
      return error(400, "invalid relay URL");
    }
    const rhost = ru.hostname.toLowerCase();
    if (
      ru.protocol !== "https:" ||
      (ru.port && ru.port !== "443") ||
      rhost === "localhost" ||
      rhost.endsWith(".internal") ||
      rhost.endsWith(".local") ||
      rhost.endsWith(".localhost") ||
      /^\d{1,3}(\.\d{1,3}){3}$/.test(rhost) ||
      rhost.includes(":") ||
      !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(rhost)
    )
      return error(400, "relay URL must be a public https URL on port 443");
    const row = await env.DB.prepare(
      "SELECT id, domain, verified, relay_secret_enc FROM domains WHERE id = ? AND owner_id = ?",
    )
      .bind(m[1], user.id)
      .first();
    if (!row?.relay_secret_enc) return error(404, "not a bring-your-own-domain");
    const taken = await env.DB.prepare(
      "SELECT 1 FROM domains WHERE domain = ? AND verified = 1 AND owner_id != ? LIMIT 1",
    )
      .bind(row.domain, user.id)
      .first();
    if (taken) return error(409, "this domain is already verified by another account");
    const secret = await decryptRelaySecret(env, row.domain, row.relay_secret_enc);
    const v = await verifyRelay(relayUrl, secret, row.domain);
    if (!v.ok) return error(400, v.error || "could not reach your relay Worker");
    await env.DB.prepare("UPDATE domains SET relay_url = ? WHERE id = ?")
      .bind(relayUrl, row.id)
      .run();
    if (row.verified) return json({ ok: true, verified: true, probing: false });
    const cooldownKey = `byod:probe-cooldown:${row.id}`;
    if (await env.KV.get(cooldownKey)) return json({ ok: true, verified: false, probing: true });
    try {
      await env.KV.put(cooldownKey, "1", { expirationTtl: 60 });
      await sendVerifyProbe(env, { id: row.id, domain: row.domain });
    } catch (e) {
      return error(502, `could not send the verification email: ${e?.message || e}`);
    }
    return json({ ok: true, verified: false, probing: true });
  }
  if ((m = path.match(/^\/api\/domains\/([\w-]+)\/relay-status$/)) && method === "GET") {
    const row = await env.DB.prepare(
      "SELECT verified, send_verified FROM domains WHERE id = ? AND owner_id = ?",
    )
      .bind(m[1], user.id)
      .first();
    if (!row) return error(404, "not found");
    return json({ verified: !!row.verified, sendVerified: !!row.send_verified });
  }
  if ((m = path.match(/^\/api\/domains\/([\w-]+)\/relay-health$/)) && method === "POST") {
    const row = await env.DB.prepare(
      "SELECT id, domain, relay_url, relay_secret_enc FROM domains WHERE id = ? AND owner_id = ?",
    )
      .bind(m[1], user.id)
      .first();
    if (!row?.relay_secret_enc) return error(404, "not a bring-your-own-domain");
    if (!row.relay_url) return error(400, "relay not set up yet");
    const health = await checkRelayHealth(env, row);
    await env.DB.prepare(
      "UPDATE domains SET relay_ok = ?, relay_checked_at = ?, relay_failing_since = CASE WHEN ? THEN NULL ELSE COALESCE(relay_failing_since, ?) END WHERE id = ?",
    )
      .bind(health.ok ? 1 : 0, now(), health.ok ? 1 : 0, now(), row.id)
      .run();
    return json({ ok: health.ok, error: health.error || null, checkedAt: now() });
  }
  if ((m = path.match(/^\/api\/domains\/([\w-]+)\/relay\/rotate$/)) && method === "POST") {
    const row = await env.DB.prepare(
      "SELECT id, domain, relay_secret_enc FROM domains WHERE id = ? AND owner_id = ?",
    )
      .bind(m[1], user.id)
      .first();
    if (!row?.relay_secret_enc) return error(404, "not a bring-your-own-domain");
    const secret = generateRelaySecret();
    const secretEnc = await encryptSecret(env, row.domain, secret);
    await env.DB.prepare(
      "UPDATE domains SET relay_secret_enc = ?, verified = 0, send_verified = 0, relay_ok = NULL, relay_checked_at = NULL, relay_failing_since = NULL WHERE id = ?",
    )
      .bind(secretEnc, row.id)
      .run();
    return json({
      id: row.id,
      domain: row.domain,
      relayConfig: relayConfigToken(secret, row.domain, url.origin),
      deployUrl: RELAY_DEPLOY_URL,
    });
  }
  if ((m = path.match(/^\/api\/domains\/([\w-]+)\/verify$/)) && method === "POST") {
    const row = await env.DB.prepare(
      "SELECT id, domain, verify_token FROM domains WHERE id = ? AND owner_id = ?",
    )
      .bind(m[1], user.id)
      .first();
    if (!row) return error(404, "not found");
    const claimed = await env.DB.prepare(
      "SELECT 1 FROM domains WHERE domain = ? AND verified = 1 AND owner_id != ? LIMIT 1",
    )
      .bind(row.domain, user.id)
      .first();
    if (claimed) return error(409, "this domain is already verified by another account");
    let lookup;
    let sending;
    let owns;
    try {
      lookup = await lookupMx(row.domain);
      sending = await checkSendingDns(row.domain);
      owns = await checkOwnership(row.domain, row.verify_token);
    } catch {
      return error(502, "dns lookup failed, try again");
    }
    const verified = owns && lookup.routesToCloudflare;
    const sendVerified = owns && sending.ok;
    await env.DB.prepare("UPDATE domains SET verified = ?, send_verified = ? WHERE id = ?")
      .bind(verified ? 1 : 0, sendVerified ? 1 : 0, row.id)
      .run();
    return json({
      verified,
      sendVerified,
      owns,
      sending,
      records: lookup.records,
    });
  }
  if ((m = path.match(/^\/api\/domains\/([\w-]+)$/)) && method === "PATCH") {
    const row = await env.DB.prepare(
      "SELECT id, domain, verified FROM domains WHERE id = ? AND owner_id = ?",
    )
      .bind(m[1], user.id)
      .first();
    if (!row) return error(404, "not found");
    const b = await readJson(request);
    if (typeof b.public === "boolean") {
      if (!b.public) {
        await env.DB.prepare("UPDATE domains SET public = 0, public_pending = 0 WHERE id = ?")
          .bind(row.id)
          .run();
        return json({ public: false, publicPending: false });
      }
      if (!row.verified) return error(400, "verify the domain before publishing it");
      await env.DB.prepare("UPDATE domains SET public_pending = 1 WHERE id = ?").bind(row.id).run();
      ctx.waitUntil(notifyAdminsPublicRequest(env, row.domain, user));
      return json({ public: false, publicPending: true });
    }
    return json({ ok: true });
  }
  if ((m = path.match(/^\/api\/domains\/([\w-]+)$/)) && method === "DELETE") {
    const row = await env.DB.prepare("SELECT domain FROM domains WHERE id = ? AND owner_id = ?")
      .bind(m[1], user.id)
      .first();
    if (!row) return error(404, "not found");
    const inUse = await env.DB.prepare("SELECT COUNT(*) AS n FROM addresses WHERE address LIKE ?")
      .bind(`%@${row.domain}`)
      .first();
    if ((inUse?.n || 0) > 0)
      return error(409, `cannot remove: ${inUse.n} alias(es) still use this domain`);
    await env.DB.prepare("DELETE FROM domains WHERE id = ?").bind(m[1]).run();
    return json({ ok: true });
  }

  if (
    (m = path.match(/^\/api\/admin\/public-domains\/([\w-]+)\/(approve|reject)$/)) &&
    method === "POST"
  ) {
    if (!user.is_admin) return error(403, "admin only");
    const approve = m[2] === "approve";
    const target = await env.DB.prepare(
      "SELECT d.domain, u.address AS owner_addr FROM domains d LEFT JOIN users u ON u.id = d.owner_id WHERE d.id = ?",
    )
      .bind(m[1])
      .first();
    await env.DB.prepare("UPDATE domains SET public = ?, public_pending = 0 WHERE id = ?")
      .bind(approve ? 1 : 0, m[1])
      .run();
    if (approve && target?.owner_addr) {
      ctx.waitUntil(
        env.EMAIL.send({
          to: target.owner_addr,
          from: { email: `noreply@${env.MAIL_DOMAIN}`, name: "estrogen.mail" },
          subject: `${target.domain} is now in the public directory`,
          text: `Your domain ${target.domain} has been approved and is now listed in the estrogen.delivery public directory. Anyone here can create addresses on it.`,
        }).catch(() => {}),
      );
    }
    return json({ ok: true });
  }

  if (path === "/api/admin/users" && method === "GET") {
    if (!user.is_admin) return error(403, "admin only");
    const [rows, msgs, aliases] = await env.DB.batch([
      env.DB.prepare(
        "SELECT id, username, address, email, display_name, is_admin, storage_used, created_at, last_login FROM users ORDER BY created_at DESC",
      ),
      env.DB.prepare("SELECT user_id, COUNT(*) AS n FROM messages GROUP BY user_id"),
      env.DB.prepare("SELECT user_id, COUNT(*) AS n FROM addresses GROUP BY user_id"),
    ]);
    const msgBy = new Map((msgs.results || []).map((r) => [r.user_id, r.n]));
    const aliasBy = new Map((aliases.results || []).map((r) => [r.user_id, r.n]));
    return json({
      users: (rows.results || []).map((u) => ({
        ...u,
        messages: msgBy.get(u.id) || 0,
        aliases: aliasBy.get(u.id) || 0,
      })),
    });
  }

  if (path === "/api/admin/domains" && method === "GET") {
    if (!user.is_admin) return error(403, "admin only");
    const res = await env.DB.prepare(
      `SELECT d.id, d.domain, d.verified, d.send_verified, d.public, d.public_pending, d.created_at,
        d.relay_url, d.relay_ok, d.relay_checked_at, d.relay_failing_since,
        d.relay_secret_enc IS NOT NULL AS is_byod,
        u.username AS owner,
        (SELECT COUNT(*) FROM addresses a WHERE a.address LIKE '%@' || d.domain) AS addresses
      FROM domains d LEFT JOIN users u ON u.id = d.owner_id
      ORDER BY d.public_pending DESC, d.verified DESC, d.domain`,
    ).all();
    return json({
      domains: (res.results || []).map((r) => ({
        id: r.id,
        domain: r.domain,
        owner: r.owner || "",
        verified: !!r.verified,
        sendVerified: !!r.send_verified,
        public: !!r.public,
        pending: !!r.public_pending,
        isByod: !!r.is_byod,
        relayUrl: r.relay_url || "",
        relayOk: r.relay_ok === null || r.relay_ok === undefined ? null : !!r.relay_ok,
        relayCheckedAt: r.relay_checked_at || null,
        relayFailingSince: r.relay_failing_since || null,
        addresses: r.addresses || 0,
        createdAt: r.created_at,
      })),
    });
  }

  if ((m = path.match(/^\/api\/admin\/domains\/([\w-]+)\/health$/)) && method === "POST") {
    if (!user.is_admin) return error(403, "admin only");
    const row = await env.DB.prepare(
      "SELECT id, domain, relay_url, relay_secret_enc FROM domains WHERE id = ?",
    )
      .bind(m[1])
      .first();
    if (!row) return error(404, "not found");
    if (!row.relay_secret_enc || !row.relay_url) return error(400, "not a relay domain");
    const health = await checkRelayHealth(env, row);
    const ts = now();
    await env.DB.prepare(
      "UPDATE domains SET relay_ok = ?, relay_checked_at = ?, relay_failing_since = CASE WHEN ? THEN NULL ELSE COALESCE(relay_failing_since, ?) END WHERE id = ?",
    )
      .bind(health.ok ? 1 : 0, ts, health.ok ? 1 : 0, ts, row.id)
      .run();
    return json({ ok: health.ok, error: health.error || null, checkedAt: ts });
  }

  if (path === "/api/admin/stats" && method === "GET") {
    if (!user.is_admin) return error(403, "admin only");
    const t = now();
    const day = 86400000;
    const since = t - 30 * day;
    const [totals, volume] = await env.DB.batch([
      env.DB.prepare(
        `SELECT
          (SELECT COUNT(*) FROM users) AS users,
          (SELECT COUNT(*) FROM users WHERE last_login >= ?1) AS active_week,
          (SELECT COUNT(*) FROM users WHERE created_at >= ?2) AS new_month,
          (SELECT COUNT(*) FROM messages) AS messages,
          (SELECT COALESCE(SUM(storage_used), 0) FROM users) AS storage,
          (SELECT COUNT(*) FROM addresses) AS addresses,
          (SELECT COUNT(*) FROM domains) AS domains,
          (SELECT COUNT(*) FROM scheduled_sends) AS scheduled,
          (SELECT COUNT(*) FROM messages WHERE folder = 'spam' AND received_at >= ?2) AS spam_month`,
      ).bind(t - 7 * day, since),
      env.DB.prepare(
        `SELECT date(received_at / 1000, 'unixepoch') AS d,
          SUM(CASE WHEN folder = 'sent' THEN 1 ELSE 0 END) AS sent,
          SUM(CASE WHEN folder != 'sent' AND is_draft = 0 THEN 1 ELSE 0 END) AS received
        FROM messages WHERE received_at >= ? GROUP BY d ORDER BY d`,
      ).bind(since),
    ]);
    const byDay = new Map((volume.results || []).map((r) => [r.d, r]));
    const days = [];
    for (let i = 30; i >= 0; i--) {
      const d = new Date(t - i * day).toISOString().slice(0, 10);
      const row = byDay.get(d);
      days.push({ day: d, received: row?.received || 0, sent: row?.sent || 0 });
    }
    return json({ totals: totals.results?.[0] || {}, days });
  }

  return error(404, "not found");
}

function rowToFilterMsg(r) {
  const parse = (v) => {
    try {
      return JSON.parse(v || "[]");
    } catch {
      return [];
    }
  };
  return {
    fromAddr: r.from_addr,
    fromName: r.from_name,
    to: parse(r.to_json),
    cc: parse(r.cc_json),
    deliveredTo: r.delivered_to,
    subject: r.subject,
    body: r.body,
    attachments: r.has_attachments ? [""] : [],
  };
}
