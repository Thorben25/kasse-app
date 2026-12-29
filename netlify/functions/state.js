const crypto = require("crypto");
const { getStore } = require("@netlify/blobs");
const { empty, applyOp } = require("../../ops.js");

const CORS_HEADERS = {
  "content-type": "application/json",
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type, x-sync-secret",
  "cache-control": "no-store"
};

// Vor diesen Änderungen wird immer eine Sicherung angelegt.
const RISKY = { close: "vor Abrechnung", revert: "vor Rücknahme", reset: "vor Zurücksetzen", import: "vor Import", restore: "vor Wiederherstellen", delPerson: "vor Person entfernen" };
const KEEP_BACKUPS = 40;

function reply(statusCode, body) {
  return { statusCode, headers: CORS_HEADERS, body: JSON.stringify(body) };
}

async function listBackups(store) {
  const { blobs } = await store.list({ prefix: "backup/" });
  return blobs.map((b) => b.key).sort().reverse();
}

// Höchstens eine Tagessicherung (fester Name, wird nie überschrieben),
// dazu eine vor jeder riskanten Änderung.
async function backup(store, data, op) {
  const now = new Date().toISOString().replace(/:/g, "-");
  const daily = await store.setJSON("backup/" + now.slice(0, 10) + "T00-00-00.000Z_Tagesstand", data, { onlyIfNew: true });
  if (RISKY[op.type]) await store.setJSON("backup/" + now + "_" + RISKY[op.type], data);
  else if (!daily.modified) return;
  for (const old of (await listBackups(store)).slice(KEEP_BACKUPS)) await store.delete(old);
}

// Liest den aktuellen Stand, wendet die Änderung an und schreibt nur, wenn
// inzwischen niemand anderes geschrieben hat. Sonst von vorn.
async function change(store, op) {
  for (let attempt = 0; attempt < 12; attempt++) {
    const found = await store.getWithMetadata("current", { type: "json" });
    const before = found && found.data;
    const next = before ? JSON.parse(JSON.stringify(before)) : empty();

    let effective = op;
    if (op.type === "restore") {
      if (typeof op.key !== "string" || !op.key.startsWith("backup/")) return reply(400, { error: "Unbekannte Sicherung." });
      const saved = await store.get(op.key, { type: "json" });
      if (!saved) return reply(409, { error: "Diese Sicherung gibt es nicht mehr." });
      effective = { id: op.id, ts: op.ts, log: op.log, type: "import", data: saved };
    }

    let changed;
    try { changed = applyOp(next, effective); }
    catch (e) { return reply(e.status || 400, { error: e.message }); }
    if (!changed) return reply(200, { state: before });

    if (before && attempt === 0) await backup(store, before, op);

    const previous = before && before.updatedAt ? Date.parse(before.updatedAt) : 0;
    next.updatedAt = new Date(Math.max(Date.now(), previous + 1)).toISOString();

    const result = await store.setJSON("current", next, found ? { onlyIfMatch: found.etag } : { onlyIfNew: true });
    if (result.modified) {
      // Zur Kontrolle zurücklesen: steht die Änderung wirklich drin?
      const check = await store.get("current", { type: "json" });
      if (check && check.applied && check.applied.includes(op.id)) return reply(200, { state: check });
    }
    await new Promise((r) => setTimeout(r, 40 + Math.random() * 200));
  }
  return reply(503, { error: "Gerade zu viel los. Wird gleich erneut versucht." });
}

// ---- Zugänge ----
// Admin: ADMIN_CODE (Netlify-Variable). Gemeinsam: SYNC_SECRET, abschaltbar.
// Persönlich: zufälliger Code je Person, gespeichert wird nur sein Hash.
const hash = (code) => crypto.createHash("sha256").update(code).digest("hex");

async function readAccess(store) {
  const found = await store.getWithMetadata("zugaenge", { type: "json" });
  return { etag: found && found.etag, data: (found && found.data) || { members: [], sharedOff: false } };
}

async function identify(store, code) {
  if (!code) return null;
  if (process.env.ADMIN_CODE && code === process.env.ADMIN_CODE) return { role: "admin", name: "Admin" };
  const { data } = await readAccess(store);
  if (process.env.SYNC_SECRET && code === process.env.SYNC_SECRET) {
    // Ohne Admin-Code lässt sich der gemeinsame Code nicht abschalten (sonst käme niemand mehr hinein).
    return data.sharedOff && process.env.ADMIN_CODE ? null : { role: "shared", name: "" };
  }
  const h = hash(code);
  const member = data.members.find((m) => m.hash === h);
  return member ? { role: "member", name: member.name, id: member.id } : null;
}

async function touch(store, user) {
  if (user.role !== "member") return;
  const key = "gesehen/" + user.id;
  const last = await store.get(key, { type: "json" });
  if (!last || Date.now() - Date.parse(last.ts) > 60 * 60 * 1000) await store.setJSON(key, { ts: new Date().toISOString() });
}

async function listAccess(store) {
  const { data } = await readAccess(store);
  const members = [];
  for (const m of data.members) {
    const seen = await store.get("gesehen/" + m.id, { type: "json" });
    members.push({ id: m.id, name: m.name, created: m.created, lastSeen: seen ? seen.ts : null });
  }
  return { members, sharedOff: Boolean(data.sharedOff) };
}

function token() {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  return Array.from({ length: 24 }, () => alphabet[crypto.randomInt(alphabet.length)]).join("");
}

async function changeAccess(store, action) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const { etag, data } = await readAccess(store);
    let created;
    if (action.action === "create") {
      const name = String(action.name || "").trim().slice(0, 40);
      if (!name) return reply(400, { error: "Name fehlt." });
      created = token();
      // Ein neuer Link für denselben Namen ersetzt den alten.
      data.members = data.members.filter((m) => m.name.toLowerCase() !== name.toLowerCase());
      data.members.push({ id: crypto.randomUUID(), name, hash: hash(created), created: new Date().toISOString() });
    } else if (action.action === "remove") {
      data.members = data.members.filter((m) => m.id !== action.id);
    } else if (action.action === "shared") {
      data.sharedOff = Boolean(action.off);
    } else {
      return reply(400, { error: "Unbekannte Aktion." });
    }
    const result = await store.setJSON("zugaenge", data, etag ? { onlyIfMatch: etag } : { onlyIfNew: true });
    if (result.modified) {
      const check = (await readAccess(store)).data;
      if (JSON.stringify(check) === JSON.stringify(data)) return reply(200, { token: created });
    }
    await new Promise((r) => setTimeout(r, 40 + Math.random() * 200));
  }
  return reply(503, { error: "Bitte gleich nochmal versuchen." });
}

exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers: CORS_HEADERS, body: "" };
  }

  var storeConfig = { name: "hotpigs-state", consistency: "strong" };
  if (process.env.BLOBS_SITE_ID && process.env.BLOBS_TOKEN) {
    storeConfig.siteID = process.env.BLOBS_SITE_ID;
    storeConfig.token = process.env.BLOBS_TOKEN;
  }
  const store = getStore(storeConfig);

  const headers = event.headers || {};
  const user = await identify(store, headers["x-sync-secret"] || headers["X-Sync-Secret"]);
  if (!user) return reply(401, { error: "unauthorized" });
  const answer = (response) => {
    response.headers = Object.assign({}, response.headers, { "x-rolle": user.role, "x-name": encodeURIComponent(user.name) });
    return response;
  };

  if (event.httpMethod === "GET") {
    const query = event.queryStringParameters || {};
    if (query.backups) return answer(reply(200, { backups: await listBackups(store) }));
    if (query.zugaenge) {
      return user.role === "admin" ? answer(reply(200, await listAccess(store))) : reply(403, { error: "Nur für den Admin." });
    }
    await touch(store, user);
    const data = await store.get("current", { type: "json" });
    return answer(reply(200, data || null));
  }

  if (event.httpMethod === "POST") {
    let body;
    try {
      body = JSON.parse(event.body || "{}");
    } catch (e) {
      return reply(400, { error: "invalid json" });
    }
    // Alte App-Versionen schicken den ganzen Stand. Das würde andere Einträge überschreiben.
    if (body && body.access) {
      if (user.role !== "admin") return reply(403, { error: "Nur für den Admin." });
      return answer(await changeAccess(store, body.access));
    }
    if (!body || !body.op || typeof body.op.id !== "string") return reply(400, { error: "Bitte App neu öffnen." });
    // Wer eingetragen hat, bestimmt der Server, nicht das Gerät.
    delete body.op.by;
    if (user.name) body.op.by = user.name;
    return answer(await change(store, body.op));
  }

  return reply(405, { error: "method not allowed" });
};
