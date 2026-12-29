const { getStore } = require("@netlify/blobs");
const { empty, applyOp } = require("../../ops.js");

const CORS_HEADERS = {
  "content-type": "application/json",
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type, x-sync-secret"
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

exports.handler = async (event) => {
  if (event.httpMethod === "OPTIONS") {
    return { statusCode: 204, headers: CORS_HEADERS, body: "" };
  }

  var headers = event.headers || {};
  var providedSecret = headers["x-sync-secret"] || headers["X-Sync-Secret"];
  if (!process.env.SYNC_SECRET || providedSecret !== process.env.SYNC_SECRET) {
    return reply(401, { error: "unauthorized" });
  }

  var storeConfig = { name: "hotpigs-state", consistency: "strong" };
  if (process.env.BLOBS_SITE_ID && process.env.BLOBS_TOKEN) {
    storeConfig.siteID = process.env.BLOBS_SITE_ID;
    storeConfig.token = process.env.BLOBS_TOKEN;
  }
  const store = getStore(storeConfig);

  if (event.httpMethod === "GET") {
    if ((event.queryStringParameters || {}).backups) return reply(200, { backups: await listBackups(store) });
    const data = await store.get("current", { type: "json" });
    return reply(200, data || null);
  }

  if (event.httpMethod === "POST") {
    let body;
    try {
      body = JSON.parse(event.body || "{}");
    } catch (e) {
      return reply(400, { error: "invalid json" });
    }
    // Alte App-Versionen schicken den ganzen Stand. Das würde andere Einträge überschreiben.
    if (!body || !body.op || typeof body.op.id !== "string") return reply(400, { error: "Bitte App neu öffnen." });
    return change(store, body.op);
  }

  return reply(405, { error: "method not allowed" });
};
