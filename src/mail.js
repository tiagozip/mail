import * as openpgp from "openpgp";
import PostalMime from "postal-mime";
import { ingestCalendar } from "./calendar.js";
import { encryptBytes, encryptText } from "./crypto.js";
import { evaluateFilters, loadFilters } from "./filters.js";
import { sendPush } from "./push.js";
import { consumeAll } from "./ratelimit.js";
import { sanitizeEmailHtml } from "./sanitize.js";
import { forwardInbound } from "./send.js";
import { classifySpam, isTopDomain } from "./spam.js";
import {
  attKey,
  bumpContact,
  htmlKey,
  insertMessage,
  labelsForMessage,
  rawKey,
  resolveThread,
  updateStorage,
  userStorageQuota,
} from "./store.js";
import { normalizeAddr, now, readableBody, snippetFrom, uuid } from "./util.js";

function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  return new Uint8Array(input);
}

function refsToList(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  return String(value).split(/\s+/).filter(Boolean);
}

function firstHeader(rawHeaders, name) {
  const lower = name.toLowerCase();
  const lines = String(rawHeaders || "").split(/\r?\n/);
  let value = null;
  let collecting = false;
  for (const line of lines) {
    if (collecting) {
      if (/^[ \t]/.test(line)) {
        value += ` ${line.trim()}`;
        continue;
      }
      break;
    }
    const idx = line.indexOf(":");
    if (idx > 0 && line.slice(0, idx).trim().toLowerCase() === lower) {
      value = line.slice(idx + 1).trim();
      collecting = true;
    }
  }
  return value;
}

function allHeaders(rawHeaders, name) {
  const lower = name.toLowerCase();
  const lines = String(rawHeaders || "").split(/\r?\n/);
  const out = [];
  let current = null;
  for (const line of lines) {
    if (current !== null) {
      if (/^[ \t]/.test(line)) {
        current += ` ${line.trim()}`;
        continue;
      }
      out.push(current);
      current = null;
    }
    const idx = line.indexOf(":");
    if (idx > 0 && line.slice(0, idx).trim().toLowerCase() === lower) {
      current = line.slice(idx + 1).trim();
    }
  }
  if (current !== null) out.push(current);
  return out;
}

function evaluateAuth(rawHeaders, fromAddr) {
  const ars = allHeaders(rawHeaders, "authentication-results");
  const trusted = ars.find((v) => /^mx\.cloudflare\.net[;\s]/i.test(v.trim()));
  const methods = (trusted || "")
    .toLowerCase()
    .split(";")
    .slice(1)
    .map((part) => part.trim().match(/^([a-z-]+)=(\w+)(.*)$/))
    .filter(Boolean)
    .map(([, method, result, rest]) => ({ method, result, rest }));
  const fromDomain = String(fromAddr || "").split("@")[1] || "";
  const aligned = (domain) =>
    !!domain &&
    !!fromDomain &&
    (domain === fromDomain ||
      fromDomain.endsWith(`.${domain}`) ||
      domain.endsWith(`.${fromDomain}`));
  const dkims = methods.filter((m) => m.method === "dkim");
  const spfs = methods.filter((m) => m.method === "spf");
  const dmarc = methods.find((m) => m.method === "dmarc")?.result || null;
  const dkimAligned = dkims.some(
    (m) =>
      m.result === "pass" &&
      aligned(
        m.rest.match(/header\.d=([a-z0-9.-]+)/)?.[1] ||
          m.rest.match(/header\.i=[^@\s]*@([a-z0-9.-]+)/)?.[1],
      ),
  );
  const spfAligned = spfs.some(
    (m) =>
      m.result === "pass" &&
      aligned(m.rest.match(/smtp\.mailfrom=(?:[^@\s]*@)?([a-z0-9.-]+)/)?.[1]),
  );
  const spf = spfs[0]?.result || null;
  const dkim = (dkims.find((m) => m.result === "pass") || dkims[0])?.result || null;
  let status = "none";
  if (dmarc === "fail") status = "fail";
  else if (dmarc === "pass" || dkimAligned || spfAligned) status = "pass";
  else if (spf === "fail" || dkim === "fail") status = "fail";
  return { status, spf, dkim, dmarc };
}

async function resolveRecipient(env, to) {
  const addr = normalizeAddr(to);
  const direct = await env.DB.prepare("SELECT user_id, enabled FROM addresses WHERE address = ?")
    .bind(addr)
    .first();
  if (direct?.user_id) {
    if (!direct.enabled) return { disabled: true };
    return { userId: direct.user_id, address: addr, deliveredTo: addr };
  }
  const plus = addr.match(/^([^+@]+)\+[a-z0-9._-]{1,64}@([^@]+)$/);
  if (plus) {
    const base = `${plus[1]}@${plus[2]}`;
    const owner = await env.DB.prepare("SELECT user_id, enabled FROM addresses WHERE address = ?")
      .bind(base)
      .first();
    if (owner?.user_id) {
      if (!owner.enabled) return { disabled: true };
      return { userId: owner.user_id, address: base, deliveredTo: addr };
    }
  }
  const domain = (addr.split("@")[1] || "").toLowerCase();
  if (domain && domain !== String(env.MAIL_DOMAIN || "").toLowerCase()) {
    const dom = await env.DB.prepare(
      "SELECT owner_id FROM domains WHERE domain = ? AND verified = 1",
    )
      .bind(domain)
      .first();
    if (!dom?.owner_id) return {};
    const owner = await env.DB.prepare(
      "SELECT id FROM users WHERE id = ? AND json_extract(settings_json, '$.catchAll') = 1",
    )
      .bind(dom.owner_id)
      .first();
    return owner?.id ? { userId: owner.id } : {};
  }
  const catchAll = await env.DB.prepare(
    "SELECT id FROM users WHERE is_admin = 1 AND json_extract(settings_json, '$.catchAll') = 1 ORDER BY created_at LIMIT 1",
  ).first();
  return catchAll?.id ? { userId: catchAll.id } : {};
}

export async function handleEmail(message, env, ctx) {
  const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
  const resolved = await resolveRecipient(env, message.to);
  if (resolved.disabled) {
    message.setReject("550 5.1.1 This address is no longer active");
    return;
  }
  if (!resolved.userId) {
    message.setReject("550 5.1.1 No such mailbox at estrogen.delivery");
    return;
  }
  // Mailbox flood protection. Temporary rejects so a legitimate sender that
  // trips the limit retries later instead of losing the message.
  const inbound = await consumeAll(env, [
    ["inbound:user", resolved.userId],
    ["inbound:pair", `${normalizeAddr(message.from)}>${normalizeAddr(message.to)}`],
  ]);
  if (!inbound.ok) {
    message.setReject("451 4.7.1 Too many messages, try again later");
    return;
  }
  try {
    await storeInbound(env, ctx, {
      raw,
      userId: resolved.userId,
      matchedAddress: resolved.address || null,
      deliveredTo: resolved.deliveredTo || null,
      envelopeFrom: message.from,
    });
  } catch (e) {
    if (e?.permanent) {
      message.setReject(`550 5.2.0 ${e.message}`);
      return;
    }
    throw e;
  }
  if (!resolved.address) return;
  const { results: members } = await env.DB.prepare(
    "SELECT user_id FROM address_members WHERE address = ? AND user_id != ?",
  )
    .bind(resolved.address, resolved.userId)
    .all();
  for (const { user_id } of members || []) {
    try {
      await storeInbound(env, ctx, {
        raw,
        userId: user_id,
        matchedAddress: resolved.address,
        deliveredTo: resolved.deliveredTo || null,
        envelopeFrom: message.from,
      });
    } catch (e) {
      console.log("shared delivery failed", user_id, e?.message);
    }
  }
}

export async function storeInbound(
  env,
  ctx,
  { raw, userId, matchedAddress, deliveredTo, envelopeFrom },
) {
  let parsed;
  try {
    parsed = await PostalMime.parse(raw);
  } catch (e) {
    const err = new Error("could not parse message");
    err.permanent = true;
    throw err;
  }
  const messageId = uuid();
  const user = await env.DB.prepare(
    "SELECT id, address, storage_used, pgp_enabled, pgp_public_key, settings_json FROM users WHERE id = ?",
  )
    .bind(userId)
    .first();
  const quota = await userStorageQuota(env);
  if ((user?.storage_used || 0) + raw.byteLength > quota) {
    const err = new Error("mailbox is full");
    err.permanent = true;
    throw err;
  }
  let used = user?.storage_used || 0;
  let aiSpamEnabled = true;
  let screenSenders = false;
  let newsletterFolder = true;
  try {
    const prefs = JSON.parse(user?.settings_json || "{}");
    aiSpamEnabled = prefs.aiSpam !== false;
    screenSenders = prefs.screenSenders === true;
    newsletterFolder = prefs.newsletterFolder !== false;
  } catch {}

  const rawText = new TextDecoder().decode(raw);
  const headerSep = rawText.search(/\r?\n\r?\n/);
  const headerBlock = headerSep === -1 ? rawText : rawText.slice(0, headerSep);
  const alreadyPgp =
    rawText.includes("-----BEGIN PGP MESSAGE-----") ||
    (parsed.attachments || []).some((a) =>
      String(a.mimeType || "")
        .toLowerCase()
        .includes("application/pgp-encrypted"),
    ) ||
    String(parsed.text || "").includes("-----BEGIN PGP MESSAGE-----");

  const fromAddr = normalizeAddr(parsed.from?.address || envelopeFrom);
  const fromName = parsed.from?.name || "";
  const toList = (parsed.to || []).map((a) => ({
    name: a.name || "",
    address: normalizeAddr(a.address),
  }));
  const ccList = (parsed.cc || []).map((a) => ({
    name: a.name || "",
    address: normalizeAddr(a.address),
  }));
  const auth = evaluateAuth(headerBlock, fromAddr);
  const spoofed = auth.status === "fail";
  const bodyText = readableBody(parsed);
  const filterResult = evaluateFilters(await loadFilters(env, userId), {
    fromAddr,
    fromName,
    to: toList,
    cc: ccList,
    deliveredTo: deliveredTo || matchedAddress || "",
    subject: parsed.subject || "",
    body: bodyText,
    attachments: (parsed.attachments || [])
      .filter((a) => a.disposition !== "inline" && !a.contentId)
      .map((a) => a.filename || ""),
    headerBlock,
  });
  if (auth.status !== "pass") {
    filterResult.neverSpam = false;
    filterResult.read = false;
    if (filterResult.folderId) {
      filterResult.folder = null;
      filterResult.folderId = null;
    }
  }
  if (filterResult.hits.length)
    ctx.waitUntil(
      env.DB.prepare(
        `UPDATE filters SET hits = hits + 1, last_hit_at = ? WHERE user_id = ? AND id IN (${filterResult.hits.map(() => "?").join(",")})`,
      )
        .bind(now(), userId, ...filterResult.hits)
        .run()
        .catch(() => {}),
    );
  if (filterResult.block) {
    console.log("filter blocked", userId, fromAddr);
    return { blocked: true };
  }

  const usePgp = !!(user?.pgp_enabled && user?.pgp_public_key);
  let pgpKey = null;
  if (usePgp) {
    try {
      pgpKey = await openpgp.readKey({ armoredKey: user.pgp_public_key });
    } catch {
      pgpKey = null;
    }
  }
  const pgpEncrypt = usePgp && !alreadyPgp && pgpKey;

  const encryptToPgpBytes = async (bytes) => {
    const message = await openpgp.createMessage({ binary: toBytes(bytes) });
    const armored = await openpgp.encrypt({ message, encryptionKeys: pgpKey });
    return new TextEncoder().encode(armored);
  };
  const encryptToPgpText = async (str) => {
    const message = await openpgp.createMessage({ text: String(str ?? "") });
    return openpgp.encrypt({ message, encryptionKeys: pgpKey });
  };

  const pgpFlag = usePgp && (alreadyPgp || pgpEncrypt) ? 1 : 0;

  const rKey = rawKey(userId, messageId);
  const rawToStore = pgpEncrypt ? await encryptToPgpBytes(raw) : raw;
  await env.R2.put(rKey, await encryptBytes(env, rawToStore), {
    httpMetadata: { contentType: "message/rfc822" },
  });
  used += raw.byteLength;

  const cidMap = {};
  const attRows = [];
  for (const att of parsed.attachments || []) {
    const attId = uuid();
    const body = att.content instanceof ArrayBuffer ? new Uint8Array(att.content) : att.content;
    const size = body?.byteLength || 0;
    const key = attKey(userId, attId, att.filename || "attachment");
    const attToStore = pgpEncrypt ? await encryptToPgpBytes(body) : body;
    await env.R2.put(key, await encryptBytes(env, attToStore), {
      httpMetadata: { contentType: att.mimeType || "application/octet-stream" },
    });
    used += size;
    const contentId = (att.contentId || "").replace(/^<|>$/g, "");
    const isInline = att.disposition === "inline" || !!contentId || att.related === true;
    if (contentId) cidMap[contentId] = `/api/attachments/${attId}/inline`;
    attRows.push({
      id: attId,
      filename: att.filename || "attachment",
      mime: att.mimeType || "application/octet-stream",
      size,
      key,
      contentId: contentId || null,
      isInline: isInline ? 1 : 0,
      status: "stored",
    });
  }

  let hKey = null;
  let hasHtml = 0;
  if (pgpFlag) {
    let armoredBody = "";
    if (alreadyPgp) {
      const m = rawText.match(/-----BEGIN PGP MESSAGE-----[\s\S]*?-----END PGP MESSAGE-----/);
      armoredBody = m?.[0] || parsed.text || rawText;
    } else if (parsed.html) {
      const sanitized = sanitizeEmailHtml(parsed.html, { cidMap, allowRemote: true });
      armoredBody = await encryptToPgpText(sanitized);
      hasHtml = 1;
    } else {
      armoredBody = await encryptToPgpText(parsed.text || "");
    }
    hKey = htmlKey(userId, messageId);
    await env.R2.put(hKey, await encryptText(env, armoredBody), {
      httpMetadata: { contentType: "text/plain; charset=utf-8" },
    });
    used += armoredBody.length;
  } else if (parsed.html) {
    const sanitized = sanitizeEmailHtml(parsed.html, { cidMap, allowRemote: true });
    hKey = htmlKey(userId, messageId);
    await env.R2.put(hKey, await encryptText(env, sanitized), {
      httpMetadata: { contentType: "text/html; charset=utf-8" },
    });
    used += sanitized.length;
    hasHtml = 1;
  }

  const inReplyTo =
    (firstHeader(headerBlock, "in-reply-to") || parsed.inReplyTo || "").trim() || null;
  const refs = refsToList(firstHeader(headerBlock, "references") || parsed.references);
  const threadId = (await resolveThread(env, userId, inReplyTo, refs)) || messageId;

  const date = parsed.date ? new Date(parsed.date).getTime() || now() : now();

  let folder = spoofed ? "spam" : "inbox";
  console.log("inbound auth", fromAddr, "->", JSON.stringify(auth), spoofed ? "SPOOFED->spam" : "");

  let snippetEnc = null;
  if (pgpEncrypt) {
    const plainSnippet = snippetFrom(readableBody(parsed));
    if (plainSnippet) snippetEnc = await encryptToPgpText(plainSnippet);
  }

  let filterRead = 0;
  let filterStar = 0;
  let forwards = [];
  let autoLabels = [];
  let filterFolderId = null;
  if (!spoofed) {
    if (filterResult.folder) folder = filterResult.folder;
    if (filterResult.folderId) filterFolderId = filterResult.folderId;
    if (filterResult.read) filterRead = 1;
    if (filterResult.star) filterStar = 1;
    forwards = filterResult.forwards;
    autoLabels = filterResult.labels.map((id) => ({ id }));

    const ruled = await env.DB.prepare(
      "SELECT id, rule_json FROM labels WHERE user_id = ? AND rule_json IS NOT NULL",
    )
      .bind(userId)
      .all();
    autoLabels = [
      ...autoLabels,
      ...labelsForMessage(ruled.results || [], {
        fromAddr,
        fromName,
        to: toList.map((t) => `${t.name || ""} ${t.address || ""}`).join(" "),
        subject: parsed.subject || "",
        body: bodyText,
      }),
    ];

    if (folder === "inbox" && aiSpamEnabled && !filterResult.neverSpam) {
      let trusted = false;
      if (auth.status === "pass") {
        const internal = await env.DB.prepare("SELECT 1 FROM addresses WHERE address = ? LIMIT 1")
          .bind(fromAddr)
          .first();
        trusted =
          isTopDomain(fromAddr.split("@")[1]) ||
          (auth.dmarc === "pass" &&
            fromAddr.endsWith(`@${String(env.MAIL_DOMAIN || "").toLowerCase()}`)) ||
          !!internal ||
          !!(await env.DB.prepare(
            "SELECT 1 FROM contacts WHERE user_id = ? AND address = ? AND sent_count > 0 LIMIT 1",
          )
            .bind(userId, fromAddr)
            .first());
      }
      if (!trusted) {
        const verdict = await classifySpam(env, {
          from: `${fromName} <${fromAddr}>`,
          subject: parsed.subject || "",
          text: bodyText,
        });
        if (verdict?.spam && verdict.score >= 0.7) {
          folder = "spam";
          console.log("ai-spam", verdict.via, fromAddr, verdict.score, verdict.reason);
        } else if ((verdict?.bounce || 0) >= 0.7) {
          const reported = (parsed.attachments || [])
            .filter((a) => String(a.mimeType || "").startsWith("message/"))
            .map((a) =>
              typeof a.content === "string" ? a.content : new TextDecoder().decode(a.content),
            )
            .join(" ");
          const cited = [
            ...`${parsed.subject || ""} ${bodyText} ${reported}`.matchAll(
              /<([^<>@\s]+@[^<>\s]+)>/g,
            ),
          ]
            .map((hit) => `<${hit[1]}>`)
            .slice(0, 20);
          const ours = cited.length
            ? await env.DB.prepare(
                `SELECT 1 FROM messages WHERE user_id = ? AND folder = 'sent' AND rfc_message_id IN (${cited.map(() => "?").join(",")}) LIMIT 1`,
              )
                .bind(userId, ...cited)
                .first()
            : null;
          if (!ours) {
            folder = "spam";
            console.log("backscatter", fromAddr, cited.length);
          }
        }
      }
    }
  }

  if (
    folder === "inbox" &&
    !filterResult.neverSpam &&
    !filterFolderId &&
    newsletterFolder &&
    threadId === messageId &&
    firstHeader(headerBlock, "list-unsubscribe")
  ) {
    const corresponded = await env.DB.prepare(
      "SELECT 1 FROM contacts WHERE user_id = ? AND address = ? AND sent_count > 0 LIMIT 1",
    )
      .bind(userId, fromAddr)
      .first();
    if (!corresponded) folder = "newsletters";
  }

  if (
    folder === "inbox" &&
    !filterResult.neverSpam &&
    !filterFolderId &&
    screenSenders &&
    threadId === messageId
  ) {
    const known = await env.DB.prepare(
      "SELECT 1 FROM contacts WHERE user_id = ? AND address = ? LIMIT 1",
    )
      .bind(userId, fromAddr)
      .first();
    if (!known) folder = "screener";
  }

  let folderId = null;
  if (matchedAddress) {
    const fdr = await env.DB.prepare(
      "SELECT id FROM folders WHERE user_id = ? AND alias_address = ? LIMIT 1",
    )
      .bind(userId, matchedAddress)
      .first();
    if (fdr) folderId = fdr.id;
  }
  if (filterFolderId && folder === "inbox") {
    const owned = await env.DB.prepare("SELECT 1 FROM folders WHERE id = ? AND user_id = ?")
      .bind(filterFolderId, userId)
      .first();
    if (owned) folderId = filterFolderId;
  }

  await insertMessage(env, {
    id: messageId,
    user_id: userId,
    thread_id: threadId,
    rfc_message_id: parsed.messageId || firstHeader(headerBlock, "message-id") || null,
    in_reply_to: inReplyTo,
    refs: refs.join(" "),
    folder,
    folder_id: folderId,
    delivered_to: deliveredTo || matchedAddress || null,
    auth_status: auth.status,
    auth_detail: JSON.stringify({
      spf: auth.spf,
      dkim: auth.dkim,
      dmarc: auth.dmarc,
      envelopeFrom,
    }),
    from_addr: fromAddr,
    from_name: fromName,
    to: toList,
    cc: ccList,
    reply_to: normalizeAddr(parsed.replyTo?.[0]?.address || ""),
    subject: parsed.subject || "(no subject)",
    snippet: pgpFlag ? "Encrypted message" : snippetFrom(readableBody(parsed)),
    snippet_enc: snippetEnc,
    body_text: pgpFlag ? "" : parsed.text || "",
    has_html: hasHtml,
    date,
    received_at: now(),
    is_read: filterRead,
    is_starred: filterStar,
    has_attachments: attRows.some((a) => !a.isInline) ? 1 : 0,
    size: raw.byteLength,
    raw_key: rKey,
    html_key: hKey,
    pgp: pgpFlag,
  });

  const repliedTo = [...new Set([inReplyTo, ...refs].filter(Boolean))].slice(-20);
  if (repliedTo.length) {
    const t = now();
    await env.DB.prepare(
      `UPDATE tracking SET opens = 1, first_open_at = ?, last_open_at = ?, last_kind = 'reply'
       WHERE user_id = ? AND opens = 0 AND message_id IN (
         SELECT id FROM messages WHERE user_id = ? AND folder = 'sent'
           AND rfc_message_id IN (${repliedTo.map(() => "?").join(",")})
           AND (instr(lower(to_json), ?) > 0 OR instr(lower(cc_json), ?) > 0))`,
    )
      .bind(t, t, userId, userId, ...repliedTo, fromAddr.toLowerCase(), fromAddr.toLowerCase())
      .run()
      .catch((e) => console.error("reply open", e?.stack || e));
  }

  if (folder === "trash")
    await env.DB.prepare("UPDATE messages SET trashed_at = ? WHERE id = ?")
      .bind(now(), messageId)
      .run();

  for (const a of attRows) {
    await env.DB.prepare(
      "INSERT INTO attachments (id, message_id, user_id, filename, mime, size, r2_key, content_id, is_inline, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
    )
      .bind(
        a.id,
        messageId,
        userId,
        a.filename,
        a.mime,
        a.size,
        a.key,
        a.contentId,
        a.isInline,
        a.status,
        now(),
      )
      .run();
  }

  if (folder !== "spam" && user) {
    const cal = (parsed.attachments || []).find(
      (a) => /^text\/calendar/i.test(a.mimeType || "") || /\.ics$/i.test(a.filename || ""),
    );
    if (cal) {
      try {
        const body =
          typeof cal.content === "string" ? cal.content : new TextDecoder().decode(cal.content);
        await ingestCalendar(env, user, body, messageId);
      } catch (e) {
        console.error("calendar ingest error", e?.stack || e);
      }
    }
  }

  const unsubHeader = firstHeader(headerBlock, "list-unsubscribe");
  if (unsubHeader && folder !== "spam") {
    const links = [...unsubHeader.matchAll(/<([^>]+)>/g)].map((x) => x[1].trim());
    const http = links.find((l) => /^https:\/\//i.test(l)) || null;
    const mailto = links.find((l) => /^mailto:/i.test(l)) || null;
    const oneClick = /one-click/i.test(firstHeader(headerBlock, "list-unsubscribe-post") || "");
    if (http || mailto)
      await env.DB.prepare(
        "INSERT OR IGNORE INTO list_unsubscribe (message_id, user_id, http_url, mailto, one_click) VALUES (?, ?, ?, ?, ?)",
      )
        .bind(
          messageId,
          userId,
          http?.slice(0, 2000) || null,
          mailto?.slice(0, 2000) || null,
          oneClick ? 1 : 0,
        )
        .run();
  }

  for (const label of autoLabels) {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO message_labels (message_id, label_id) SELECT ?, ? WHERE EXISTS (SELECT 1 FROM labels WHERE id = ? AND user_id = ?)",
    )
      .bind(messageId, label.id, label.id, userId)
      .run();
  }

  await updateStorage(env, userId, used - (user?.storage_used || 0));
  if (folder !== "spam" && folder !== "screener")
    ctx.waitUntil(bumpContact(env, userId, fromAddr, fromName));
  if (matchedAddress) {
    ctx.waitUntil(
      env.DB.prepare(
        "UPDATE addresses SET recv_count = recv_count + 1, last_seen = ? WHERE address = ?",
      )
        .bind(now(), matchedAddress)
        .run(),
    );
  }

  if (folder === "inbox" || folder === "archive") {
    ctx.waitUntil(
      sendPush(env, userId, {
        title: fromName || fromAddr,
        body: parsed.subject || "(no subject)",
        url: "/",
      }),
    );
  }

  if (folder !== "spam" && forwards.length) {
    const incomingHops =
      Number.parseInt(firstHeader(headerBlock, "x-estrogen-forward-hops") || "0", 10) || 0;
    const MAX_FORWARD_HOPS = 3;
    if (incomingHops < MAX_FORWARD_HOPS) {
      const own = await env.DB.prepare("SELECT address FROM addresses WHERE user_id = ?")
        .bind(userId)
        .all();
      const selves = new Set((own.results || []).map((r) => r.address));
      const fromAlias =
        matchedAddress && matchedAddress.endsWith(`@${env.MAIL_DOMAIN}`)
          ? matchedAddress
          : (own.results || []).find((r) => r.address.endsWith(`@${env.MAIL_DOMAIN}`))?.address ||
            matchedAddress;
      for (const target of forwards) {
        if (selves.has(target) || target === fromAddr) continue;
        ctx.waitUntil(
          forwardInbound(env, {
            userId,
            fromAddr: fromAlias,
            fromName,
            to: target,
            parsed,
            hops: incomingHops + 1,
          }).catch((e) => console.error("forward error", e?.stack || e)),
        );
      }
    } else {
      console.log("forward hop limit reached", userId, incomingHops);
    }
  }
}
