import { DurableObject } from "cloudflare:workers";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    // 1. Live WebSocket Route: GET /api/ws/:slug
    if (path.startsWith("/api/ws/")) {
      const upgradeHeader = request.headers.get("Upgrade") || "";
      if (upgradeHeader.toLowerCase() !== "websocket") {
        return new Response("Expected Upgrade: websocket", { status: 426 });
      }
      const rawId = path.slice("/api/ws/".length);
      const noteId = sanitizeSlug(rawId);
      if (!noteId) {
        return new Response("Invalid or reserved page name.", { status: 400 });
      }
      const stub = getRoomStub(env, noteId);
      if (!stub) {
        return new Response("Live WebSocket room binding (NOTE_ROOMS) not configured.", {
          status: 503,
        });
      }
      return stub.fetch(request);
    }

    // 2. Admin API routes
    if (path === "/api/admin/notes" || path.startsWith("/api/admin/notes/")) {
      return handleAdminApi(request, env, path);
    }

    // 3. Public Note API routes
    if (path.startsWith("/api/notes/")) {
      return handleNoteApi(request, env, path);
    }

    // 4. Admin Dashboard Page
    if (path === "/admin") {
      return new Response(renderAdminHTML(), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // 5. Root "/" -> Blank unnamed notepad (user defines page name before saving)
    if (path === "/") {
      return new Response(renderEditorHTML(""), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // Ignore browser utility requests
    if (path === "/favicon.ico" || path === "/robots.txt") {
      return new Response(null, { status: 204 });
    }

    // 6. Named Notepad Page ("/:slug")
    const slug = sanitizeSlug(path.slice(1));
    if (!slug) {
      return new Response(
        "Invalid page name. Use 1-64 letters, numbers, hyphens, or underscores.",
        { status: 400 }
      );
    }

    return new Response(renderEditorHTML(slug), {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  },
};

const PEER_COLORS = [
  "#e11d48", // Rose
  "#2563eb", // Blue
  "#059669", // Emerald
  "#d97706", // Amber
  "#7c3aed", // Violet
  "#0891b2", // Cyan
  "#ea580c", // Orange
  "#db2777", // Pink
  "#4f46e5", // Indigo
  "#0d9488", // Teal
];

function sanitizePeerName(raw, fallback) {
  const cleaned = String(raw || "")
    .replace(/[\r\n\t]+/g, " ")
    .trim()
    .slice(0, 28);
  return cleaned || fallback;
}

// ============================================================
// Durable Object: Real-Time WebSocket Room per Notepad Page
// Handles live typing, named viewer presence & colored cursors
// ============================================================
export class NoteRoom extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.liveState = null;
  }

  getPeersList(excludeWs = null) {
    const sockets = this.ctx.getWebSockets();
    const list = [];
    for (const s of sockets) {
      if (s === excludeWs) continue;
      const att = s.deserializeAttachment() || {};
      if (!att.clientId) continue;
      list.push({
        clientId: att.clientId,
        name: att.name || "Guest",
        color: att.color || PEER_COLORS[0],
        field: att.field || null,
        offset: typeof att.offset === "number" ? att.offset : null,
        endOffset: typeof att.endOffset === "number" ? att.endOffset : null,
        lastActive: att.lastActive || Date.now(),
      });
    }
    return list;
  }

  pickNextColor() {
    const used = new Set(
      this.ctx
        .getWebSockets()
        .map((s) => (s.deserializeAttachment() || {}).color)
        .filter(Boolean)
    );
    for (const c of PEER_COLORS) {
      if (!used.has(c)) return c;
    }
    return PEER_COLORS[Math.floor(Math.random() * PEER_COLORS.length)];
  }

  async fetch(request) {
    const url = new URL(request.url);

    // Internal broadcast notification from Worker (rename / delete / reload)
    if (url.pathname === "/notify" && request.method === "POST") {
      let event;
      try {
        event = await request.json();
      } catch {
        return new Response("Bad Request", { status: 400 });
      }
      if (event.type === "deleted" || event.type === "renamed") {
        this.liveState = null;
      }
      this.broadcast(event, null);
      return Response.json({ ok: true });
    }

    // WebSocket Upgrade
    const upgradeHeader = request.headers.get("Upgrade") || "";
    if (upgradeHeader.toLowerCase() !== "websocket") {
      return new Response("Expected WebSocket", { status: 426 });
    }

    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);

    const clientId = crypto.randomUUID();
    const shortTag = clientId.slice(0, 4).toUpperCase();
    const defaultName = `Guest-${shortTag}`;
    const reqName = sanitizePeerName(url.searchParams.get("name"), defaultName);
    const color = this.pickNextColor();

    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({
      clientId,
      name: reqName,
      color,
      field: null,
      offset: null,
      endOffset: null,
      lastActive: Date.now(),
    });

    const peerList = this.getPeersList();

    // Send initial room info, viewer roster, and freshest live state to joining client
    try {
      server.send(
        JSON.stringify({
          type: "init",
          clientId,
          name: reqName,
          color,
          peers: peerList.length,
          peerList,
          liveState: this.liveState,
        })
      );
    } catch {}

    // Broadcast updated viewer roster to everyone else
    this.broadcast(
      {
        type: "presence",
        peers: peerList.length,
        peerList,
      },
      server
    );

    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== "string") return;
    let data;
    try {
      data = JSON.parse(message);
    } catch {
      return;
    }

    if (data.type === "ping") {
      try {
        ws.send(JSON.stringify({ type: "pong" }));
      } catch {}
      return;
    }

    const att = ws.deserializeAttachment() || {};
    const senderId = att.clientId || "peer";

    // Update viewer display name
    if (data.type === "identify") {
      const nextName = sanitizePeerName(data.name, att.name || "Guest");
      att.name = nextName;
      att.lastActive = Date.now();
      ws.serializeAttachment(att);
      const peerList = this.getPeersList();
      this.broadcast(
        {
          type: "presence",
          peers: peerList.length,
          peerList,
        },
        null
      );
      return;
    }

    // Live cursor / selection broadcast
    if (data.type === "cursor") {
      const field =
        data.field === "editor" || data.field === "title" || data.field === "author"
          ? data.field
          : null;
      const offset = typeof data.offset === "number" ? Math.max(0, data.offset) : null;
      const endOffset = typeof data.endOffset === "number" ? Math.max(0, data.endOffset) : offset;

      att.field = field;
      att.offset = offset;
      att.endOffset = endOffset;
      att.lastActive = Date.now();
      ws.serializeAttachment(att);

      this.broadcast(
        {
          type: "cursor",
          clientId: senderId,
          name: att.name || "Guest",
          color: att.color || PEER_COLORS[0],
          field,
          offset,
          endOffset,
          isTyping: Boolean(data.isTyping),
          ts: att.lastActive,
        },
        ws
      );
      return;
    }

    // Live text/HTML content sync
    if (data.type === "sync") {
      const snapshot = {
        title: String(data.title || "").slice(0, 300),
        author: String(data.author || "").slice(0, 120),
        content: stripDangerousHtml(String(data.content || "")),
        updatedAt: Number(data.updatedAt) || Date.now(),
      };
      this.liveState = snapshot;

      if (data.cursor && typeof data.cursor === "object") {
        att.field = data.cursor.field || att.field || null;
        att.offset = typeof data.cursor.offset === "number" ? data.cursor.offset : att.offset;
        att.endOffset =
          typeof data.cursor.endOffset === "number" ? data.cursor.endOffset : att.offset;
      }
      att.lastActive = Date.now();
      ws.serializeAttachment(att);

      this.broadcast(
        {
          type: "sync",
          senderId,
          senderName: att.name || "Guest",
          senderColor: att.color || PEER_COLORS[0],
          cursor:
            att.field !== null
              ? {
                  field: att.field,
                  offset: att.offset,
                  endOffset: att.endOffset,
                }
              : null,
          ...snapshot,
        },
        ws
      );
      return;
    }

    if (data.type === "reload") {
      this.broadcast(
        {
          type: "reload",
          senderId,
          senderName: att.name || "Guest",
        },
        ws
      );
    }
  }

  async webSocketClose(ws, code, reason) {
    const att = ws.deserializeAttachment() || {};
    try {
      ws.close(code || 1000, reason || "Closed");
    } catch {}
    const peerList = this.getPeersList(ws);
    if (peerList.length === 0) {
      this.liveState = null;
    }
    this.broadcast(
      {
        type: "presence",
        peers: peerList.length,
        peerList,
        leftClientId: att.clientId || null,
      },
      ws
    );
  }

  async webSocketError(ws) {
    const att = ws.deserializeAttachment() || {};
    try {
      ws.close(1011, "WebSocket error");
    } catch {}
    const peerList = this.getPeersList(ws);
    this.broadcast(
      {
        type: "presence",
        peers: peerList.length,
        peerList,
        leftClientId: att.clientId || null,
      },
      ws
    );
  }

  broadcast(payload, excludeWs) {
    const serialized = JSON.stringify(payload);
    const sockets = this.ctx.getWebSockets();
    for (const socket of sockets) {
      if (socket === excludeWs) continue;
      try {
        socket.send(serialized);
      } catch {}
    }
  }
}

function getRoomStub(env, noteId) {
  if (!env.NOTE_ROOMS) return null;
  const id = env.NOTE_ROOMS.idFromName(noteId);
  return env.NOTE_ROOMS.get(id);
}

async function notifyRoom(env, noteId, event) {
  const stub = getRoomStub(env, noteId);
  if (!stub) return;
  try {
    await stub.fetch("https://note-room.internal/notify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(event),
    });
  } catch {}
}

const RESERVED_SLUGS = new Set(["admin", "api", "favicon.ico", "robots.txt"]);

function sanitizeSlug(raw) {
  if (!raw) return null;
  let cleaned = "";
  try {
    cleaned = decodeURIComponent(raw).trim();
  } catch {
    return null;
  }
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(cleaned)) return null;
  if (RESERVED_SLUGS.has(cleaned.toLowerCase())) return null;
  return cleaned;
}

function isAdminAuthorized(request, env) {
  const expected = env.ADMIN_PASSWORD || "kvt123";
  const provided = request.headers.get("X-Admin-Password") || "";
  if (!provided || provided.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= provided.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

function stripDangerousHtml(html) {
  if (typeof html !== "string") return "";
  return html
    .replace(/<script\b[^<]*(?:(?!<\/script>)<[^<]*)*<\/script>/gi, "")
    .replace(/<style\b[^<]*(?:(?!<\/style>)<[^<]*)*<\/style>/gi, "")
    .replace(/\son[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/javascript\s*:/gi, "");
}

function extractPlainText(html) {
  return String(html || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseStoredNote(raw) {
  if (raw === null || raw === undefined) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && "content" in parsed) {
      return {
        title: String(parsed.title || ""),
        author: String(parsed.author || ""),
        content: String(parsed.content || ""),
        createdAt: parsed.createdAt || null,
        updatedAt: parsed.updatedAt || null,
      };
    }
  } catch {}
  const escaped = String(raw)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .split("\n")
    .map((line) => `<p>${line || "<br>"}</p>`)
    .join("");
  return {
    title: "",
    author: "",
    content: escaped,
    createdAt: null,
    updatedAt: null,
  };
}

function buildMetadata(noteObj, serializedLength) {
  return {
    title: (noteObj.title || "").slice(0, 120),
    author: (noteObj.author || "").slice(0, 80),
    snippet: extractPlainText(noteObj.content).slice(0, 140),
    size: serializedLength,
    createdAt: noteObj.createdAt,
    updatedAt: noteObj.updatedAt,
  };
}

async function renameNoteInKV(env, oldId, newId) {
  if (oldId === newId) {
    return { ok: true, id: newId };
  }
  const existingTarget = await env.NOTES.get(newId);
  if (existingTarget !== null) {
    return { error: "A page with that name already exists.", status: 409 };
  }
  const { value, metadata } = await env.NOTES.getWithMetadata(oldId);
  if (value === null) {
    return { error: "Original page not found.", status: 404 };
  }
  const parsed = parseStoredNote(value);
  const now = Date.now();
  parsed.updatedAt = now;
  const serialized = JSON.stringify(parsed);
  const nextMeta = metadata
    ? { ...metadata, updatedAt: now, size: serialized.length }
    : buildMetadata(parsed, serialized.length);

  await env.NOTES.put(newId, serialized, { metadata: nextMeta });
  await env.NOTES.delete(oldId);
  await notifyRoom(env, oldId, { type: "renamed", oldId, newId });
  return { ok: true, oldId, newId, updatedAt: now };
}

async function handleNoteApi(request, env, path) {
  const rest = path.slice("/api/notes/".length);
  const parts = rest.split("/");
  const noteId = sanitizeSlug(parts[0]);

  if (!noteId) {
    return Response.json({ error: "Invalid or reserved page name." }, { status: 400 });
  }

  // POST /api/notes/:id/rename
  if (parts.length === 2 && parts[1] === "rename") {
    if (request.method !== "POST") {
      return Response.json({ error: "Method Not Allowed" }, { status: 405 });
    }
    let body;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON" }, { status: 400 });
    }
    const newId = sanitizeSlug(body.newId);
    if (!newId) {
      return Response.json(
        { error: "New page name is invalid or reserved." },
        { status: 400 }
      );
    }
    const result = await renameNoteInKV(env, noteId, newId);
    if (result.error) {
      return Response.json({ error: result.error }, { status: result.status });
    }
    return Response.json(result);
  }

  if (parts.length !== 1) {
    return Response.json({ error: "Not Found" }, { status: 404 });
  }

  // GET /api/notes/:id
  if (request.method === "GET") {
    const raw = await env.NOTES.get(noteId);
    if (raw === null) {
      return Response.json({
        exists: false,
        id: noteId,
        title: "",
        author: "",
        content: "",
        createdAt: null,
        updatedAt: null,
      });
    }
    const note = parseStoredNote(raw);
    return Response.json({ exists: true, id: noteId, ...note });
  }

  // PUT or POST /api/notes/:id
  if (request.method === "PUT" || request.method === "POST") {
    const rawBody = await request.text();
    let payload;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      payload = { title: "", author: "", content: rawBody };
    }

    const existingRaw = await env.NOTES.get(noteId);
    const existing = parseStoredNote(existingRaw);
    const now = Date.now();

    const noteObj = {
      title: String(payload.title || "").slice(0, 300),
      author: String(payload.author || "").slice(0, 120),
      content: stripDangerousHtml(String(payload.content || "")),
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };

    const serialized = JSON.stringify(noteObj);
    const metadata = buildMetadata(noteObj, serialized.length);

    await env.NOTES.put(noteId, serialized, { metadata });
    return Response.json({ ok: true, id: noteId, savedAt: now });
  }

  return Response.json({ error: "Method Not Allowed" }, { status: 405 });
}

async function handleAdminApi(request, env, path) {
  if (!isAdminAuthorized(request, env)) {
    return Response.json({ error: "Unauthorized" }, { status: 401 });
  }

  if (path === "/api/admin/notes") {
    if (request.method !== "GET") {
      return Response.json({ error: "Method Not Allowed" }, { status: 405 });
    }

    const keys = [];
    let cursor = undefined;
    do {
      const listRes = await env.NOTES.list({ cursor, limit: 1000 });
      keys.push(...listRes.keys);
      cursor = listRes.list_complete ? undefined : listRes.cursor;
    } while (cursor);

    const notes = await Promise.all(
      keys.map(async (k) => {
        if (k.metadata && typeof k.metadata === "object") {
          return {
            id: k.name,
            title: k.metadata.title || "",
            author: k.metadata.author || "",
            snippet: k.metadata.snippet || "",
            size: k.metadata.size || 0,
            createdAt: k.metadata.createdAt || null,
            updatedAt: k.metadata.updatedAt || null,
          };
        }
        const raw = await env.NOTES.get(k.name);
        const parsed = parseStoredNote(raw);
        return {
          id: k.name,
          title: parsed?.title || "",
          author: parsed?.author || "",
          snippet: extractPlainText(parsed?.content || "").slice(0, 140),
          size: raw ? raw.length : 0,
          createdAt: parsed?.createdAt || null,
          updatedAt: parsed?.updatedAt || null,
        };
      })
    );

    notes.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
    return Response.json({ notes });
  }

  const rest = path.slice("/api/admin/notes/".length);
  const parts = rest.split("/");
  const targetId = decodeURIComponent(parts[0] || "");
  if (!targetId) {
    return Response.json({ error: "Missing note ID" }, { status: 400 });
  }

  if (parts.length === 2 && parts[1] === "rename") {
    if (request.method !== "POST") {
      return Response.json({ error: "Method Not Allowed" }, { status: 405 });
    }
    let body;
    try {
      body = await request.json();
    } catch {
      return Response.json({ error: "Invalid JSON" }, { status: 400 });
    }
    const newId = sanitizeSlug(body.newId);
    if (!newId) {
      return Response.json(
        { error: "Invalid page name. Use letters, numbers, hyphens, or underscores." },
        { status: 400 }
      );
    }
    const result = await renameNoteInKV(env, targetId, newId);
    if (result.error) {
      return Response.json({ error: result.error }, { status: result.status });
    }
    return Response.json(result);
  }

  if (parts.length === 1 && request.method === "DELETE") {
    await env.NOTES.delete(targetId);
    await notifyRoom(env, targetId, { type: "deleted", id: targetId });
    return Response.json({ ok: true, deleted: targetId });
  }

  if (parts.length === 1 && request.method === "GET") {
    const raw = await env.NOTES.get(targetId);
    if (raw === null) {
      return Response.json({ error: "Not found" }, { status: 404 });
    }
    return Response.json({ id: targetId, ...parseStoredNote(raw) });
  }

  return Response.json({ error: "Not Found" }, { status: 404 });
}

function renderEditorHTML(initialSlug) {
  const safeTitle = initialSlug ? `${initialSlug} — Telegraph Notepad` : "Telegraph Notepad";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <title>${safeTitle}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #ffffff;
      --surface: #f5f5f5;
      --surface-hover: #ebebeb;
      --text: #111111;
      --text-muted: #79828b;
      --placeholder: #999999;
      --border: #e6e6e6;
      --accent: #f38020;
      --accent-soft: rgba(243, 128, 32, 0.11);
      --danger: #e5484d;
      --success: #2a9d5c;
      --live: #16a34a;
      --tooltip-bg: #242424;
      --tooltip-text: #ffffff;
      --code-bg: #f5f6f7;
      --serif: "CustomSerif", Georgia, Cambria, "Times New Roman", Times, serif;
      --sans: "CustomSansSerif", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #121214;
        --surface: #1c1c1f;
        --surface-hover: #28282c;
        --text: #f0f0f2;
        --text-muted: #9898a2;
        --placeholder: #686872;
        --border: #2a2a30;
        --tooltip-bg: #2c2c32;
        --code-bg: #1b1b1f;
      }
    }

    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      min-height: 100dvh;
      -webkit-font-smoothing: antialiased;
      text-size-adjust: 100%;
    }
    body {
      display: flex;
      flex-direction: column;
    }

    /* Minimal Top Navbar */
    .navbar {
      position: sticky;
      top: 0;
      z-index: 40;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.6rem;
      padding: 0.6rem 1.2rem;
      background: color-mix(in srgb, var(--bg) 92%, transparent);
      backdrop-filter: blur(10px);
      -webkit-backdrop-filter: blur(10px);
      border-bottom: 1px solid var(--border);
    }
    .nav-left {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      min-width: 0;
      flex: 1;
    }
    .nav-right {
      display: flex;
      align-items: center;
      gap: 0.55rem;
      flex-shrink: 0;
    }

    /* Editable Page Name Pill */
    .name-pill {
      display: inline-flex;
      align-items: center;
      background: var(--surface);
      border: 1.5px solid var(--border);
      border-radius: 999px;
      padding: 0.28rem 0.72rem;
      transition: border-color 0.15s, box-shadow 0.15s;
      max-width: 240px;
      width: 100%;
      min-width: 120px;
    }
    .name-pill:focus-within {
      border-color: var(--text);
      box-shadow: 0 0 0 3px color-mix(in srgb, var(--text) 10%, transparent);
    }
    .name-pill.needs-name { border-color: var(--accent); }
    .name-pill.error { border-color: var(--danger); }
    .pill-slash {
      color: var(--text-muted);
      font-family: var(--mono);
      font-size: 0.85rem;
      margin-right: 0.12rem;
      user-select: none;
    }
    #slugInput {
      border: none;
      outline: none;
      background: transparent;
      color: var(--text);
      font-family: var(--mono);
      font-size: 0.86rem;
      width: 100%;
      min-width: 0;
    }
    #slugInput::placeholder { color: var(--text-muted); }

    .nav-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.3rem;
      padding: 0.36rem 0.75rem;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
      font-size: 0.8rem;
      font-weight: 500;
      cursor: pointer;
      text-decoration: none;
      white-space: nowrap;
      transition: background 0.15s, border-color 0.15s, color 0.15s;
      min-height: 32px;
    }
    .nav-btn:hover { background: var(--surface); }
    .nav-btn.copied {
      border-color: var(--success);
      color: var(--success);
    }

    /* Live Presence Pill + Avatar Stack + Popover */
    .presence-wrap {
      position: relative;
      display: inline-flex;
      align-items: center;
    }
    .live-pill {
      display: none;
      align-items: center;
      gap: 0.4rem;
      font-size: 0.76rem;
      font-weight: 600;
      padding: 0.24rem 0.65rem;
      border-radius: 999px;
      border: 1px solid color-mix(in srgb, var(--live) 28%, transparent);
      background: color-mix(in srgb, var(--live) 11%, transparent);
      color: var(--live);
      cursor: pointer;
      white-space: nowrap;
      transition: background 0.15s;
    }
    .live-pill:hover {
      background: color-mix(in srgb, var(--live) 18%, transparent);
    }
    .live-pill.visible { display: inline-flex; }
    .live-pill.offline {
      border-color: var(--border);
      background: var(--surface);
      color: var(--text-muted);
    }
    .live-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--live);
      animation: livePulse 2s infinite;
      flex-shrink: 0;
    }
    .live-pill.offline .live-dot {
      background: var(--text-muted);
      animation: none;
    }
    @keyframes livePulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.45; transform: scale(0.85); }
    }
    .avatar-stack {
      display: inline-flex;
      align-items: center;
      margin-left: 2px;
    }
    .avatar-chip {
      width: 19px;
      height: 19px;
      border-radius: 50%;
      color: #ffffff;
      font-size: 10px;
      font-weight: 700;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border: 1.5px solid var(--bg);
      margin-left: -5px;
      text-transform: uppercase;
    }
    .avatar-chip:first-child { margin-left: 0; }

    /* Viewers Roster Popover */
    .presence-popover {
      position: absolute;
      top: calc(100% + 8px);
      right: 0;
      width: 268px;
      max-width: calc(100vw - 24px);
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 12px;
      box-shadow: 0 14px 36px rgba(0, 0, 0, 0.18);
      padding: 0.8rem;
      display: none;
      z-index: 65;
    }
    .presence-popover.visible { display: block; }
    .popover-title {
      font-size: 0.74rem;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--text-muted);
      margin-bottom: 0.55rem;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    .viewer-list {
      list-style: none;
      max-height: 200px;
      overflow-y: auto;
      margin-bottom: 0.7rem;
    }
    .viewer-item {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      padding: 0.35rem 0.25rem;
      font-size: 0.84rem;
    }
    .viewer-dot {
      width: 10px;
      height: 10px;
      border-radius: 50%;
      flex-shrink: 0;
    }
    .viewer-name {
      flex: 1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      font-weight: 500;
    }
    .viewer-tag {
      font-size: 0.72rem;
      color: var(--text-muted);
      background: var(--surface);
      padding: 1px 6px;
      border-radius: 999px;
      flex-shrink: 0;
    }
    .my-name-box {
      border-top: 1px solid var(--border);
      padding-top: 0.65rem;
    }
    .my-name-label {
      display: block;
      font-size: 0.74rem;
      color: var(--text-muted);
      margin-bottom: 0.32rem;
    }
    .my-name-row {
      display: flex;
      gap: 0.35rem;
    }
    .my-name-input {
      flex: 1;
      min-width: 0;
      padding: 0.38rem 0.6rem;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      font-size: 0.82rem;
      outline: none;
    }
    .my-name-input:focus { border-color: var(--text); }

    .status-badge {
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      font-size: 0.78rem;
      color: var(--text-muted);
      white-space: nowrap;
    }
    .status-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--text-muted);
      flex-shrink: 0;
    }
    .status-badge.saved .status-dot { background: var(--success); }
    .status-badge.saving .status-dot { background: var(--accent); }
    .status-badge.warn .status-dot { background: var(--accent); }
    .status-badge.warn { color: var(--accent); font-weight: 500; }
    .status-badge.error .status-dot { background: var(--danger); }
    .status-badge.error { color: var(--danger); }

    /* Subtle banner only while unnamed */
    .unnamed-banner {
      background: var(--accent-soft);
      border-bottom: 1px solid color-mix(in srgb, var(--accent) 22%, transparent);
      color: var(--text);
      font-size: 0.8rem;
      text-align: center;
      padding: 0.42rem 0.9rem;
      display: none;
    }
    .unnamed-banner.visible { display: block; }
    .unnamed-banner strong { color: var(--accent); }

    /* Telegra.ph Centered Page Canvas */
    .tl-page {
      width: 100%;
      max-width: 732px;
      margin: 0 auto;
      padding: 2.2rem 1.35rem 6rem;
      position: relative;
      flex: 1;
    }

    /* Field wrapper for remote Title/Author presence badges */
    .field-presence-row {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      min-height: 0;
      margin-bottom: 4px;
    }
    .field-peer-pill {
      display: inline-flex;
      align-items: center;
      gap: 4px;
      font-size: 11px;
      font-weight: 600;
      color: #ffffff;
      padding: 2px 7px;
      border-radius: 999px;
      line-height: 1.3;
      box-shadow: 0 2px 6px rgba(0, 0, 0, 0.14);
    }

    /* Title & Author (Telegra.ph exact feel) */
    .article-title {
      width: 100%;
      border: none;
      outline: none;
      background: transparent;
      color: var(--text);
      font-family: var(--sans);
      font-size: 32px;
      font-weight: 700;
      line-height: 1.15;
      letter-spacing: -0.015em;
      resize: none;
      overflow: hidden;
      display: block;
      margin-bottom: 10px;
    }
    .article-title::placeholder {
      color: var(--placeholder);
      font-weight: 400;
    }

    .article-address {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      margin-bottom: 22px;
      color: var(--text-muted);
      font-size: 15px;
    }
    .article-author {
      border: none;
      outline: none;
      background: transparent;
      color: var(--text-muted);
      font-family: var(--sans);
      font-size: 15px;
      flex: 1;
      min-width: 100px;
    }
    .article-author::placeholder { color: var(--placeholder); }
    .article-date {
      font-size: 13px;
      color: var(--text-muted);
      white-space: nowrap;
    }

    /* Editor Body + Colored Remote Cursors Layer */
    .editor-wrapper {
      position: relative;
    }
    .cursor-layer {
      position: absolute;
      inset: 0;
      pointer-events: none;
      z-index: 25;
      overflow: visible;
    }
    .remote-cursor {
      position: absolute;
      width: 2px;
      border-radius: 1px;
      pointer-events: none;
      transition: top 70ms linear, left 70ms linear, opacity 0.25s ease;
      will-change: top, left;
    }
    .remote-cursor.idle {
      opacity: 0.35;
    }
    .remote-cursor-flag {
      position: absolute;
      left: -1px;
      top: -19px;
      padding: 1px 6px;
      border-radius: 4px 4px 4px 0;
      color: #ffffff;
      font-family: var(--sans);
      font-size: 11px;
      font-weight: 600;
      line-height: 16px;
      white-space: nowrap;
      box-shadow: 0 2px 6px rgba(0, 0, 0, 0.2);
      pointer-events: none;
    }
    .remote-selection-box {
      position: absolute;
      pointer-events: none;
      border-radius: 2px;
      opacity: 0.22;
    }

    #editor {
      min-height: 46vh;
      outline: none;
      font-family: var(--serif);
      font-size: 18px;
      line-height: 1.62;
      color: var(--text);
      word-wrap: break-word;
      overflow-wrap: break-word;
      caret-color: var(--text);
    }
    #editor.is-empty::before {
      content: attr(data-placeholder);
      color: var(--placeholder);
      pointer-events: none;
      position: absolute;
      top: 0;
      left: 0;
      font-family: var(--serif);
      font-size: 18px;
      line-height: 1.62;
    }
    #editor p, #editor div {
      margin: 0 0 14px;
      min-height: 1.62em;
    }
    #editor h3 {
      font-family: var(--sans);
      font-size: 28px;
      font-weight: 700;
      line-height: 1.25;
      margin: 24px 0 12px;
    }
    #editor h4 {
      font-family: var(--sans);
      font-size: 22px;
      font-weight: 700;
      line-height: 1.3;
      margin: 20px 0 10px;
    }
    #editor blockquote {
      border-left: 3px solid var(--text);
      margin: 18px 0;
      padding: 2px 0 2px 16px;
      font-style: italic;
      color: var(--text);
    }
    #editor blockquote.pullquote {
      border-left: none;
      text-align: center;
      font-style: italic;
      font-size: 24px;
      line-height: 1.4;
      margin: 24px auto;
      padding: 6px 16px;
      color: color-mix(in srgb, var(--text) 78%, transparent);
    }
    #editor a {
      color: inherit;
      text-decoration: none;
      border-bottom: 1px solid color-mix(in srgb, var(--text) 65%, transparent);
    }
    #editor code {
      font-family: var(--mono);
      font-size: 0.86em;
      background: var(--code-bg);
      padding: 2px 5px;
      border-radius: 4px;
    }
    #editor pre {
      background: var(--code-bg);
      border-radius: 6px;
      padding: 14px 16px;
      margin: 16px 0;
      overflow-x: auto;
      font-family: var(--mono);
      font-size: 14px;
      line-height: 1.55;
      white-space: pre-wrap;
    }
    #editor pre code {
      background: transparent;
      padding: 0;
      font-size: inherit;
    }
    #editor ul, #editor ol { margin: 10px 0 16px 26px; }
    #editor li { margin-bottom: 6px; }
    #editor hr {
      border: none;
      text-align: center;
      margin: 26px 0;
      height: 20px;
    }
    #editor hr::after {
      content: "•   •   •";
      color: var(--text-muted);
      font-size: 14px;
    }
    #editor figure {
      margin: 20px 0;
      text-align: center;
    }
    #editor figure img {
      max-width: 100%;
      height: auto;
      display: block;
      margin: 0 auto;
      border-radius: 4px;
    }
    #editor figure .embed-box {
      position: relative;
      width: 100%;
      padding-bottom: 56.25%;
      height: 0;
      overflow: hidden;
      border-radius: 6px;
      background: var(--surface);
    }
    #editor figure .embed-box iframe {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      border: 0;
    }
    #editor figcaption {
      margin-top: 8px;
      font-family: var(--sans);
      font-size: 14px;
      color: var(--text-muted);
      outline: none;
    }
    #editor figcaption:empty::before {
      content: "Caption (optional)";
      color: var(--placeholder);
    }

    /* Telegra.ph Empty-Line Inline Controls: Camera & < > */
    .line-controls {
      position: absolute;
      z-index: 30;
      display: none;
      align-items: center;
      justify-content: center;
      gap: 14px;
      pointer-events: auto;
      user-select: none;
      -webkit-user-select: none;
    }
    .line-controls.visible { display: inline-flex; }
    .line-ctrl-btn {
      background: transparent;
      border: none;
      color: var(--text);
      opacity: 0.78;
      width: 34px;
      height: 34px;
      border-radius: 8px;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      transition: opacity 0.15s, background 0.15s, transform 0.12s;
      padding: 0;
    }
    .line-ctrl-btn:hover { opacity: 1; background: var(--surface); }
    .line-ctrl-btn:active { transform: scale(0.94); }
    .line-ctrl-btn svg { width: 24px; height: 24px; display: block; }

    /* Telegra.ph Exact Floating Selection Toolbar */
    .floating-toolbar {
      position: fixed;
      z-index: 70;
      display: none;
      align-items: center;
      gap: 4px;
      background: var(--tooltip-bg);
      color: var(--tooltip-text);
      padding: 6px 10px;
      border-radius: 8px;
      box-shadow: 0 6px 22px rgba(0, 0, 0, 0.28);
      user-select: none;
      -webkit-user-select: none;
      max-width: calc(100vw - 16px);
    }
    .floating-toolbar.visible { display: flex; }
    .ft-buttons { display: flex; align-items: center; gap: 4px; }
    .ft-btn {
      background: transparent;
      border: none;
      color: #ffffff;
      min-width: 34px;
      height: 34px;
      padding: 0 6px;
      border-radius: 5px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-family: Georgia, "Times New Roman", serif;
      line-height: 1;
      transition: background 0.12s, color 0.12s;
    }
    .ft-btn:hover { background: rgba(255, 255, 255, 0.14); }
    .ft-btn.active { background: #ffffff; color: #222222; }
    .ft-btn.ft-bold { font-size: 20px; font-weight: 700; }
    .ft-btn.ft-italic { font-size: 21px; font-style: italic; font-weight: 500; }
    .ft-btn.ft-h3 { font-size: 22px; font-weight: 700; }
    .ft-btn.ft-h4 { font-size: 16px; font-weight: 700; padding-top: 3px; }
    .ft-btn.ft-quote { font-size: 28px; font-weight: 700; padding-top: 8px; }
    .ft-btn svg { width: 19px; height: 19px; display: block; }

    .link-input-wrap { display: none; align-items: center; gap: 6px; }
    .link-input-wrap.visible { display: flex; }
    .link-input-wrap input {
      background: transparent;
      border: none;
      outline: none;
      color: #ffffff;
      font-family: var(--sans);
      font-size: 14px;
      width: 200px;
      max-width: 58vw;
      padding: 4px 6px;
    }
    .link-input-wrap input::placeholder { color: rgba(255, 255, 255, 0.55); }

    /* Telegra.ph Outlined PUBLISH / EDIT Button */
    .tl-footer-bar {
      margin-top: 28px;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    .publish-btn {
      font-family: var(--sans);
      font-weight: 700;
      font-size: 14px;
      letter-spacing: 0.05em;
      text-transform: uppercase;
      color: var(--text);
      background: transparent;
      border: 2px solid var(--text);
      border-radius: 999px;
      padding: 8px 22px;
      cursor: pointer;
      transition: background 0.15s, color 0.15s;
    }
    .publish-btn:hover { background: var(--text); color: var(--bg); }
    .footer-meta {
      display: flex;
      align-items: center;
      gap: 10px;
      font-size: 13px;
      color: var(--text-muted);
    }
    .remote-typing {
      font-weight: 500;
      opacity: 0;
      transition: opacity 0.2s;
    }
    .remote-typing.visible { opacity: 1; }

    /* Preview / Published Read Mode */
    body.preview-mode .article-title,
    body.preview-mode .article-author { pointer-events: none; }
    body.preview-mode .line-controls,
    body.preview-mode .floating-toolbar { display: none !important; }
    body.preview-mode .article-title:placeholder-shown,
    body.preview-mode .article-author:placeholder-shown { display: none; }

    /* Media / Embed Modal */
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.48);
      z-index: 90;
      display: none;
      align-items: center;
      justify-content: center;
      padding: 1rem;
    }
    .modal-backdrop.visible { display: flex; }
    .modal {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 1.25rem;
      width: 100%;
      max-width: 420px;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.28);
    }
    .modal h3 { font-size: 1.02rem; margin-bottom: 0.45rem; }
    .modal p { font-size: 0.85rem; color: var(--text-muted); margin-bottom: 0.85rem; line-height: 1.45; }
    .modal input[type="url"],
    .modal input[type="text"],
    .modal textarea {
      width: 100%;
      padding: 0.65rem 0.8rem;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      font-size: 0.92rem;
      font-family: var(--sans);
      outline: none;
      margin-bottom: 0.85rem;
    }
    .modal textarea {
      font-family: var(--mono);
      min-height: 100px;
      resize: vertical;
    }
    .modal input:focus, .modal textarea:focus { border-color: var(--text); }
    .modal-tabs { display: flex; gap: 6px; margin-bottom: 0.9rem; }
    .modal-tab {
      flex: 1;
      padding: 0.45rem 0.6rem;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text-muted);
      font-size: 0.84rem;
      font-weight: 600;
      cursor: pointer;
    }
    .modal-tab.active {
      background: var(--text);
      color: var(--bg);
      border-color: var(--text);
    }
    .modal-actions {
      display: flex;
      justify-content: flex-end;
      gap: 0.5rem;
      flex-wrap: wrap;
    }
    .btn-solid {
      background: var(--text);
      color: var(--bg);
      border-color: var(--text);
    }
    .btn-solid:hover { opacity: 0.88; background: var(--text); }

    /* Toast */
    .toast {
      position: fixed;
      bottom: max(1.2rem, env(safe-area-inset-bottom));
      left: 50%;
      transform: translateX(-50%) translateY(16px);
      background: var(--tooltip-bg);
      color: #ffffff;
      font-size: 0.84rem;
      padding: 0.55rem 1.05rem;
      border-radius: 999px;
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.2s, transform 0.2s;
      z-index: 100;
      max-width: calc(100vw - 24px);
      text-align: center;
    }
    .toast.visible {
      opacity: 1;
      transform: translateX(-50%) translateY(0);
    }

    /* =========================================
       Responsive Media-Screen Compatibility
       ========================================= */
    @media screen and (max-width: 768px) {
      .tl-page { padding: 1.5rem 1.15rem 5.5rem; }
      .article-title { font-size: 28px; }
      #editor, #editor.is-empty::before { font-size: 17px; }
      #editor h3 { font-size: 24px; }
      #editor h4 { font-size: 19px; }
      #editor blockquote.pullquote { font-size: 21px; }
      .ft-btn { min-width: 38px; height: 38px; }
      .line-ctrl-btn { width: 38px; height: 38px; }
    }

    @media screen and (max-width: 600px) {
      .navbar {
        padding: 0.55rem 0.75rem;
        gap: 0.45rem;
        flex-wrap: wrap;
      }
      .nav-left { width: 100%; flex: 1 1 100%; }
      .name-pill { max-width: none; flex: 1; }
      .nav-right { width: 100%; justify-content: space-between; }
      .tl-page { padding: 1.25rem 1rem 5rem; }
      .floating-toolbar { padding: 6px 8px; gap: 2px; }
      .ft-btn { min-width: 36px; height: 36px; padding: 0 4px; }
      .publish-btn { padding: 9px 24px; font-size: 14px; }
      .presence-popover { left: 0; right: auto; }
      .avatar-stack { display: none; }
    }

    @media screen and (max-width: 380px) {
      .ft-btn { min-width: 32px; height: 34px; }
      .nav-btn { padding: 0.34rem 0.58rem; font-size: 0.76rem; }
    }
  </style>
</head>
<body>
  <nav class="navbar">
    <div class="nav-left">
      <div class="name-pill" id="namePill">
        <span class="pill-slash">/</span>
        <input
          type="text"
          id="slugInput"
          placeholder="enter-page-name"
          autocomplete="off"
          spellcheck="false"
          aria-label="Page URL name"
        />
      </div>
      <button class="nav-btn" id="copyBtn" type="button" title="Copy page URL">Copy URL</button>
    </div>

    <div class="nav-right">
      <div style="display:flex;align-items:center;gap:0.45rem;">
        <div class="presence-wrap" id="presenceWrap">
          <button class="live-pill" id="livePill" type="button" title="Click to view online users and set your name">
            <span class="live-dot"></span>
            <span id="liveText">Live</span>
            <span class="avatar-stack" id="avatarStack"></span>
          </button>

          <!-- Live Viewers Popover -->
          <div class="presence-popover" id="presencePopover">
            <div class="popover-title">
              <span>Viewing Now</span>
              <span id="viewerCountLabel">1</span>
            </div>
            <ul class="viewer-list" id="viewerList"></ul>
            <div class="my-name-box">
              <label class="my-name-label" for="myViewerNameInput">Your live display name</label>
              <div class="my-name-row">
                <input
                  type="text"
                  id="myViewerNameInput"
                  class="my-name-input"
                  maxlength="28"
                  placeholder="Enter your name"
                />
                <button class="nav-btn btn-solid" id="saveViewerNameBtn" type="button" style="min-height:28px;padding:0.25rem 0.65rem;">Set</button>
              </div>
            </div>
          </div>
        </div>

        <span class="status-badge" id="statusBadge">
          <span class="status-dot"></span>
          <span id="statusText">Ready</span>
        </span>
      </div>
      <div style="display:flex;gap:0.4rem;">
        <a href="/" class="nav-btn" title="New blank page">+ New</a>
        <a href="/admin" class="nav-btn" title="Admin Dashboard">Admin</a>
      </div>
    </div>
  </nav>

  <div class="unnamed-banner" id="unnamedBanner">
    <strong>Not saved yet:</strong> Enter a page name in the pill above to enable live sync, cursors &amp; auto-save.
  </div>

  <main class="tl-page">
    <div class="field-presence-row" id="titlePresence"></div>
    <textarea id="titleInput" class="article-title" rows="1" placeholder="Title"></textarea>

    <div class="field-presence-row" id="authorPresence"></div>
    <div class="article-address">
      <input type="text" id="authorInput" class="article-author" placeholder="Your name" />
      <span class="article-date" id="dateDisplay"></span>
    </div>

    <div class="editor-wrapper" id="editorWrapper">
      <!-- Colored Remote Live Cursors Overlay -->
      <div class="cursor-layer" id="cursorLayer" aria-hidden="true"></div>

      <!-- Telegra.ph Empty-Line Inline Buttons (Camera + < >) -->
      <div class="line-controls" id="lineControls" aria-label="Insert media or embed">
        <button class="line-ctrl-btn" id="inlineCameraBtn" type="button" title="Add photo">
          <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M9.5 4L7.8 6H5a3 3 0 00-3 3v9a3 3 0 003 3h14a3 3 0 003-3V9a3 3 0 00-3-3h-2.8L14.5 4h-5zM12 17a4 4 0 110-8 4 4 0 010 8zm0-2.2a1.8 1.8 0 100-3.6 1.8 1.8 0 000 3.6z"/>
          </svg>
        </button>
        <button class="line-ctrl-btn" id="inlineEmbedBtn" type="button" title="Embed video or code">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="8 6 2 12 8 18"></polyline>
            <polyline points="16 6 22 12 16 18"></polyline>
          </svg>
        </button>
      </div>

      <!-- Rich Editable Story Canvas -->
      <div
        id="editor"
        contenteditable="true"
        data-placeholder="Your story..."
      ></div>
    </div>

    <div class="tl-footer-bar">
      <button class="publish-btn" id="publishBtn" type="button">PUBLISH</button>
      <div class="footer-meta">
        <span class="remote-typing" id="remoteTyping"></span>
        <span id="counts"></span>
      </div>
    </div>
  </main>

  <!-- Telegra.ph Exact Floating Selection Toolbar -->
  <div class="floating-toolbar" id="floatingToolbar" role="toolbar" aria-label="Text formatting">
    <div class="ft-buttons" id="formatButtons">
      <button class="ft-btn ft-bold" type="button" data-cmd="bold" title="Bold">B</button>
      <button class="ft-btn ft-italic" type="button" data-cmd="italic" title="Italic">i</button>
      <button class="ft-btn" type="button" data-cmd="link" title="Link">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M10 13a5 5 0 007.54.54l3-3a5 5 0 00-7.07-7.07l-1.72 1.71"/>
          <path d="M14 11a5 5 0 00-7.54-.54l-3 3a5 5 0 007.07 7.07l1.71-1.71"/>
        </svg>
      </button>
      <button class="ft-btn ft-h3" type="button" data-cmd="h3" title="Heading">T</button>
      <button class="ft-btn ft-h4" type="button" data-cmd="h4" title="Subheading">T</button>
      <button class="ft-btn ft-quote" type="button" data-cmd="quote" title="Quote / Pullquote">“</button>
    </div>
    <div class="link-input-wrap" id="linkInputWrap">
      <input type="url" id="linkUrlInput" placeholder="Paste or type a link..." />
      <button class="ft-btn" type="button" id="applyLinkBtn" title="Apply link">✓</button>
      <button class="ft-btn" type="button" id="cancelLinkBtn" title="Cancel">✕</button>
    </div>
  </div>

  <input type="file" id="imageFileInput" accept="image/*" hidden />

  <!-- Photo Modal -->
  <div class="modal-backdrop" id="photoModal">
    <div class="modal">
      <h3>Insert Photo</h3>
      <p>Upload an image from your device or paste a direct image URL.</p>
      <input type="url" id="photoUrlInput" placeholder="https://example.com/photo.jpg" />
      <div class="modal-actions">
        <button class="nav-btn" type="button" id="photoUploadBtn" style="margin-right:auto;">Upload Photo</button>
        <button class="nav-btn" type="button" id="photoCancelBtn">Cancel</button>
        <button class="nav-btn btn-solid" type="button" id="photoInsertBtn">Insert</button>
      </div>
    </div>
  </div>

  <!-- Embed / Code Modal (< >) -->
  <div class="modal-backdrop" id="embedModal">
    <div class="modal">
      <h3>Embed or Code</h3>
      <div class="modal-tabs">
        <button class="modal-tab active" type="button" data-tab="embed">Video Embed</button>
        <button class="modal-tab" type="button" data-tab="code">Code Block</button>
      </div>
      <div id="embedTabPane">
        <p>Paste a YouTube or Vimeo link to embed it right into the page.</p>
        <input type="url" id="embedUrlInput" placeholder="https://www.youtube.com/watch?v=..." />
      </div>
      <div id="codeTabPane" style="display:none;">
        <p>Paste or type code to insert a formatted code block.</p>
        <textarea id="codeBlockInput" placeholder="// Paste code here"></textarea>
      </div>
      <div class="modal-actions">
        <button class="nav-btn" type="button" id="embedCancelBtn">Cancel</button>
        <button class="nav-btn btn-solid" type="button" id="embedInsertBtn">Insert</button>
      </div>
    </div>
  </div>

  <div class="toast" id="toast"></div>

  <script>
    const INITIAL_SLUG = ${JSON.stringify(initialSlug)};
    const RESERVED = new Set(["admin", "api", "favicon.ico", "robots.txt"]);
    const MAX_WS_PAYLOAD_BYTES = 900 * 1024;
    const VIEWER_NAME_KEY = "cloudpad_viewer_name";

    const slugInput = document.getElementById("slugInput");
    const namePill = document.getElementById("namePill");
    const copyBtn = document.getElementById("copyBtn");
    const presenceWrap = document.getElementById("presenceWrap");
    const livePill = document.getElementById("livePill");
    const liveText = document.getElementById("liveText");
    const avatarStack = document.getElementById("avatarStack");
    const presencePopover = document.getElementById("presencePopover");
    const viewerCountLabel = document.getElementById("viewerCountLabel");
    const viewerListEl = document.getElementById("viewerList");
    const myViewerNameInput = document.getElementById("myViewerNameInput");
    const saveViewerNameBtn = document.getElementById("saveViewerNameBtn");

    const statusBadge = document.getElementById("statusBadge");
    const statusText = document.getElementById("statusText");
    const unnamedBanner = document.getElementById("unnamedBanner");
    const publishBtn = document.getElementById("publishBtn");
    const remoteTypingEl = document.getElementById("remoteTyping");

    const titlePresence = document.getElementById("titlePresence");
    const authorPresence = document.getElementById("authorPresence");
    const titleInput = document.getElementById("titleInput");
    const authorInput = document.getElementById("authorInput");
    const dateDisplay = document.getElementById("dateDisplay");
    const editorWrapper = document.getElementById("editorWrapper");
    const cursorLayer = document.getElementById("cursorLayer");
    const editor = document.getElementById("editor");
    const countsEl = document.getElementById("counts");

    const lineControls = document.getElementById("lineControls");
    const inlineCameraBtn = document.getElementById("inlineCameraBtn");
    const inlineEmbedBtn = document.getElementById("inlineEmbedBtn");

    const floatingToolbar = document.getElementById("floatingToolbar");
    const formatButtons = document.getElementById("formatButtons");
    const linkInputWrap = document.getElementById("linkInputWrap");
    const linkUrlInput = document.getElementById("linkUrlInput");
    const applyLinkBtn = document.getElementById("applyLinkBtn");
    const cancelLinkBtn = document.getElementById("cancelLinkBtn");

    const imageFileInput = document.getElementById("imageFileInput");
    const photoModal = document.getElementById("photoModal");
    const photoUrlInput = document.getElementById("photoUrlInput");
    const photoUploadBtn = document.getElementById("photoUploadBtn");
    const photoCancelBtn = document.getElementById("photoCancelBtn");
    const photoInsertBtn = document.getElementById("photoInsertBtn");

    const embedModal = document.getElementById("embedModal");
    const embedTabPane = document.getElementById("embedTabPane");
    const codeTabPane = document.getElementById("codeTabPane");
    const embedUrlInput = document.getElementById("embedUrlInput");
    const codeBlockInput = document.getElementById("codeBlockInput");
    const embedCancelBtn = document.getElementById("embedCancelBtn");
    const embedInsertBtn = document.getElementById("embedInsertBtn");

    const toastEl = document.getElementById("toast");

    let currentSlug = INITIAL_SLUG;
    let hasSavedToServer = false;
    let isDirty = false;
    let saveTimer = null;
    let isPreview = false;
    let savedSelectionRange = null;
    let activeEmbedTab = "embed";
    let selectionUpdateTimer = null;

    // Live WebSocket, Presence & Cursors State
    let ws = null;
    let wsSlug = "";
    let wsReconnectTimer = null;
    let wsReconnectDelay = 1000;
    let wsPingTimer = null;
    let wsBroadcastTimer = null;
    let wsCursorTimer = null;
    let wsNeedsReloadBroadcast = false;
    let isApplyingRemote = false;
    let lastKnownUpdatedAt = 0;
    let remoteTypingTimer = null;

    let myClientId = "";
    let myDisplayName = localStorage.getItem(VIEWER_NAME_KEY) || "";
    let myColor = "#2563eb";
    let peerRoster = [];
    const remoteCursors = new Map(); // clientId -> { name, color, field, offset, endOffset, ts }

    function showToast(msg) {
      toastEl.textContent = msg;
      toastEl.classList.add("visible");
      clearTimeout(showToast._t);
      showToast._t = setTimeout(() => toastEl.classList.remove("visible"), 2600);
    }

    function setStatus(text, type = "") {
      statusText.textContent = text;
      statusBadge.className = "status-badge" + (type ? " " + type : "");
    }

    function escapeHtml(s) {
      return String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    function getInitials(name) {
      const parts = String(name || "?").trim().split(/\\s+/);
      if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
      return String(name || "?").slice(0, 2).toUpperCase();
    }

    // ====================================================
    // Named Presence UI (Navbar Pill + Viewer Roster)
    // ====================================================
    function renderPresenceUI(connected) {
      if (!currentSlug) {
        livePill.classList.remove("visible");
        presencePopover.classList.remove("visible");
        return;
      }
      livePill.classList.add("visible");
      livePill.classList.toggle("offline", !connected);

      const count = peerRoster.length || 1;
      if (!connected) {
        liveText.textContent = "Reconnecting";
      } else {
        liveText.textContent = count > 1 ? \`Live · \${count}\` : "Live";
      }

      // Render up to 3 compact colored avatars inside the Live pill
      const shown = peerRoster.slice(0, 3);
      avatarStack.innerHTML = shown
        .map(
          (p) =>
            \`<span class="avatar-chip" style="background:\${escapeHtml(p.color)}" title="\${escapeHtml(p.name)}">\${escapeHtml(getInitials(p.name))}</span>\`
        )
        .join("");

      viewerCountLabel.textContent = String(count);
      viewerListEl.innerHTML = peerRoster
        .map((p) => {
          const isMe = p.clientId === myClientId;
          const loc = p.field === "editor" ? "editing" : p.field ? \`in \${p.field}\` : "viewing";
          return \`<li class="viewer-item">
            <span class="viewer-dot" style="background:\${escapeHtml(p.color)}"></span>
            <span class="viewer-name">\${escapeHtml(p.name)}</span>
            <span class="viewer-tag">\${isMe ? "You" : loc}</span>
          </li>\`;
        })
        .join("");
    }

    livePill.addEventListener("click", (e) => {
      e.stopPropagation();
      const willShow = !presencePopover.classList.contains("visible");
      presencePopover.classList.toggle("visible", willShow);
      if (willShow) {
        myViewerNameInput.value = myDisplayName;
        setTimeout(() => myViewerNameInput.focus(), 20);
      }
    });

    document.addEventListener("click", (e) => {
      if (!presenceWrap.contains(e.target)) {
        presencePopover.classList.remove("visible");
      }
    });

    function commitViewerName() {
      const next = myViewerNameInput.value.trim().slice(0, 28);
      if (!next) return;
      myDisplayName = next;
      localStorage.setItem(VIEWER_NAME_KEY, next);
      if (ws && ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: "identify", name: next }));
        } catch {}
      }
      showToast("Display name set to " + next);
    }

    saveViewerNameBtn.addEventListener("click", commitViewerName);
    myViewerNameInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        commitViewerName();
        presencePopover.classList.remove("visible");
      }
      if (e.key === "Escape") presencePopover.classList.remove("visible");
    });

    function flashRemoteTyping(name, color) {
      remoteTypingEl.textContent = name ? \`\${name} is typing...\` : "Live edit...";
      remoteTypingEl.style.color = color || "var(--live)";
      remoteTypingEl.classList.add("visible");
      clearTimeout(remoteTypingTimer);
      remoteTypingTimer = setTimeout(() => {
        remoteTypingEl.classList.remove("visible");
      }, 1600);
    }

    // ====================================================
    // Caret Offset & Colored Live Cursor Rendering
    // ====================================================
    function getEditorSelectionOffsets() {
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount || !editor.contains(sel.anchorNode)) return null;
      const range = sel.getRangeAt(0).cloneRange();

      const startPre = document.createRange();
      startPre.selectNodeContents(editor);
      startPre.setEnd(range.startContainer, range.startOffset);
      const start = startPre.toString().length;

      let end = start;
      if (!range.collapsed) {
        const endPre = document.createRange();
        endPre.selectNodeContents(editor);
        endPre.setEnd(range.endContainer, range.endOffset);
        end = endPre.toString().length;
      }
      return { offset: start, endOffset: end };
    }

    function getCurrentCursorPayload() {
      if (document.activeElement === titleInput) {
        return {
          field: "title",
          offset: titleInput.selectionStart || 0,
          endOffset: titleInput.selectionEnd || 0,
        };
      }
      if (document.activeElement === authorInput) {
        return {
          field: "author",
          offset: authorInput.selectionStart || 0,
          endOffset: authorInput.selectionEnd || 0,
        };
      }
      const edSel = getEditorSelectionOffsets();
      if (edSel) {
        return { field: "editor", offset: edSel.offset, endOffset: edSel.endOffset };
      }
      return { field: null, offset: null, endOffset: null };
    }

    function resolveTextPosition(root, targetOffset) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
      let currentOffset = 0;
      let node;
      let lastNode = null;
      while ((node = walker.nextNode())) {
        lastNode = node;
        const len = node.textContent.length;
        if (currentOffset + len >= targetOffset) {
          return { node, offset: Math.max(0, targetOffset - currentOffset) };
        }
        currentOffset += len;
      }
      if (lastNode) {
        return { node: lastNode, offset: lastNode.textContent.length };
      }
      return null;
    }

    function restoreTextCaretOffset(root, targetOffset) {
      if (targetOffset === null || targetOffset === undefined) return;
      const pos = resolveTextPosition(root, targetOffset);
      if (!pos) return;
      try {
        const range = document.createRange();
        range.setStart(pos.node, pos.offset);
        range.collapse(true);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
      } catch {}
    }

    function getRectForOffset(offset) {
      const wrapRect = editorWrapper.getBoundingClientRect();
      const pos = resolveTextPosition(editor, offset || 0);
      if (pos) {
        try {
          const range = document.createRange();
          range.setStart(pos.node, pos.offset);
          range.collapse(true);
          let rects = range.getClientRects();
          if (rects && rects.length > 0 && (rects[0].height > 0 || rects[0].top > 0)) {
            const r = rects[0];
            return {
              top: r.top - wrapRect.top,
              left: r.left - wrapRect.left,
              height: Math.max(18, r.height || 22),
            };
          }
          // Fallback: measure adjacent character inside same text node
          if (pos.node.textContent.length > 0) {
            const charRange = document.createRange();
            if (pos.offset > 0) {
              charRange.setStart(pos.node, pos.offset - 1);
              charRange.setEnd(pos.node, pos.offset);
              const cr = charRange.getBoundingClientRect();
              if (cr.height > 0) {
                return {
                  top: cr.top - wrapRect.top,
                  left: cr.right - wrapRect.left,
                  height: Math.max(18, cr.height),
                };
              }
            } else {
              charRange.setStart(pos.node, 0);
              charRange.setEnd(pos.node, 1);
              const cr = charRange.getBoundingClientRect();
              if (cr.height > 0) {
                return {
                  top: cr.top - wrapRect.top,
                  left: cr.left - wrapRect.left,
                  height: Math.max(18, cr.height),
                };
              }
            }
          }
        } catch {}
      }
      // Empty editor fallback
      const firstBlock = editor.firstElementChild || editor;
      const br = firstBlock.getBoundingClientRect();
      return {
        top: Math.max(0, br.top - wrapRect.top),
        left: Math.max(0, br.left - wrapRect.left),
        height: 22,
      };
    }

    function renderRemoteCursors() {
      cursorLayer.innerHTML = "";
      titlePresence.innerHTML = "";
      authorPresence.innerHTML = "";

      const now = Date.now();
      const wrapRect = editorWrapper.getBoundingClientRect();
      const wrapWidth = editorWrapper.clientWidth || 300;

      for (const [cid, info] of remoteCursors.entries()) {
        if (cid === myClientId) continue;
        if (!info || !info.field) continue;

        const age = now - (info.ts || 0);
        if (age > 45000) continue; // Hide very stale cursors

        if (info.field === "title") {
          const pill = document.createElement("span");
          pill.className = "field-peer-pill";
          pill.style.background = info.color;
          pill.textContent = \`\${info.name} (editing title)\`;
          titlePresence.appendChild(pill);
          continue;
        }

        if (info.field === "author") {
          const pill = document.createElement("span");
          pill.className = "field-peer-pill";
          pill.style.background = info.color;
          pill.textContent = \`\${info.name} (editing author)\`;
          authorPresence.appendChild(pill);
          continue;
        }

        if (info.field === "editor") {
          // Optional remote text selection highlight
          if (
            typeof info.offset === "number" &&
            typeof info.endOffset === "number" &&
            info.endOffset > info.offset
          ) {
            const startPos = resolveTextPosition(editor, info.offset);
            const endPos = resolveTextPosition(editor, info.endOffset);
            if (startPos && endPos) {
              try {
                const selRange = document.createRange();
                selRange.setStart(startPos.node, startPos.offset);
                selRange.setEnd(endPos.node, endPos.offset);
                const rects = selRange.getClientRects();
                for (const r of rects) {
                  if (r.width <= 0 || r.height <= 0) continue;
                  const box = document.createElement("div");
                  box.className = "remote-selection-box";
                  box.style.background = info.color;
                  box.style.top = Math.round(r.top - wrapRect.top) + "px";
                  box.style.left = Math.round(r.left - wrapRect.left) + "px";
                  box.style.width = Math.round(r.width) + "px";
                  box.style.height = Math.round(r.height) + "px";
                  cursorLayer.appendChild(box);
                }
              } catch {}
            }
          }

          const caretRect = getRectForOffset(
            typeof info.endOffset === "number" ? info.endOffset : info.offset || 0
          );
          const caretEl = document.createElement("div");
          caretEl.className = "remote-cursor" + (age > 12000 ? " idle" : "");
          caretEl.style.background = info.color;
          caretEl.style.top = Math.round(caretRect.top) + "px";
          caretEl.style.left = Math.max(0, Math.min(Math.round(caretRect.left), wrapWidth - 2)) + "px";
          caretEl.style.height = Math.round(caretRect.height) + "px";

          const flag = document.createElement("div");
          flag.className = "remote-cursor-flag";
          flag.style.background = info.color;
          flag.textContent = info.name;
          // Flip flag left if near right edge of viewport/editor
          if (caretRect.left > wrapWidth - 95) {
            flag.style.left = "auto";
            flag.style.right = "-1px";
            flag.style.borderRadius = "4px 4px 0 4px";
          }
          caretEl.appendChild(flag);
          cursorLayer.appendChild(caretEl);
        }
      }
    }

    // Periodically dim idle cursors
    setInterval(renderRemoteCursors, 4000);

    // ====================================================
    // Real-Time WebSocket Sync Engine
    // ====================================================
    function closeWebSocket() {
      clearTimeout(wsReconnectTimer);
      clearInterval(wsPingTimer);
      clearTimeout(wsBroadcastTimer);
      clearTimeout(wsCursorTimer);
      wsSlug = "";
      peerRoster = [];
      remoteCursors.clear();
      renderRemoteCursors();
      if (ws) {
        const oldWs = ws;
        ws = null;
        oldWs.onopen = null;
        oldWs.onmessage = null;
        oldWs.onclose = null;
        oldWs.onerror = null;
        try {
          oldWs.close(1000, "Switching room");
        } catch {}
      }
    }

    function connectWebSocket(slug) {
      if (!slug) {
        closeWebSocket();
        renderPresenceUI(false);
        return;
      }
      if (ws && wsSlug === slug && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        return;
      }
      closeWebSocket();
      wsSlug = slug;

      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const nameQuery = myDisplayName ? "?name=" + encodeURIComponent(myDisplayName) : "";
      const wsUrl = \`\${proto}//\${window.location.host}/api/ws/\${encodeURIComponent(slug)}\${nameQuery}\`;
      renderPresenceUI(false);

      const socket = new WebSocket(wsUrl);
      ws = socket;

      socket.onopen = () => {
        if (ws !== socket) return;
        wsReconnectDelay = 1000;
        clearInterval(wsPingTimer);
        wsPingTimer = setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) {
            try {
              socket.send(JSON.stringify({ type: "ping" }));
            } catch {}
          }
        }, 25000);
      };

      socket.onmessage = (event) => {
        if (ws !== socket) return;
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }

        if (msg.type === "init") {
          myClientId = msg.clientId || "";
          myDisplayName = msg.name || myDisplayName || "Guest";
          myColor = msg.color || myColor;
          peerRoster = Array.isArray(msg.peerList) ? msg.peerList : [];
          syncCursorsFromRoster();
          renderPresenceUI(true);
          if (msg.liveState && (msg.liveState.updatedAt || 0) > lastKnownUpdatedAt) {
            applyRemoteState(msg.liveState, false);
          }
          renderRemoteCursors();
        } else if (msg.type === "presence") {
          peerRoster = Array.isArray(msg.peerList) ? msg.peerList : [];
          if (msg.leftClientId) {
            remoteCursors.delete(msg.leftClientId);
          }
          syncCursorsFromRoster();
          renderPresenceUI(true);
          renderRemoteCursors();
        } else if (msg.type === "cursor") {
          if (msg.clientId && msg.clientId !== myClientId) {
            remoteCursors.set(msg.clientId, {
              name: msg.name || "Guest",
              color: msg.color || "#2563eb",
              field: msg.field,
              offset: msg.offset,
              endOffset: msg.endOffset,
              ts: msg.ts || Date.now(),
            });
            // Keep roster field indicator fresh
            const peer = peerRoster.find((p) => p.clientId === msg.clientId);
            if (peer) peer.field = msg.field;
            renderRemoteCursors();
            if (presencePopover.classList.contains("visible")) {
              renderPresenceUI(true);
            }
          }
        } else if (msg.type === "sync") {
          applyRemoteState(msg, true);
          if (msg.senderId && msg.senderId !== myClientId && msg.cursor) {
            remoteCursors.set(msg.senderId, {
              name: msg.senderName || "Guest",
              color: msg.senderColor || "#2563eb",
              field: msg.cursor.field,
              offset: msg.cursor.offset,
              endOffset: msg.cursor.endOffset,
              ts: Date.now(),
            });
          }
          renderRemoteCursors();
        } else if (msg.type === "reload") {
          loadNote(currentSlug, { skipWsConnect: true });
          flashRemoteTyping(msg.senderName, null);
        } else if (msg.type === "renamed" && msg.newId) {
          currentSlug = msg.newId;
          slugInput.value = msg.newId;
          history.replaceState(null, "", "/" + encodeURIComponent(msg.newId));
          updateUnnamedUI();
          showToast("Page renamed to /" + msg.newId);
          connectWebSocket(msg.newId);
        } else if (msg.type === "deleted") {
          showToast("This page was deleted by an admin.");
          setStatus("Deleted", "error");
        }
      };

      socket.onclose = () => {
        if (ws !== socket) return;
        clearInterval(wsPingTimer);
        renderPresenceUI(false);
        if (currentSlug === slug) {
          clearTimeout(wsReconnectTimer);
          wsReconnectTimer = setTimeout(() => {
            wsReconnectDelay = Math.min(wsReconnectDelay * 1.6, 10000);
            connectWebSocket(slug);
          }, wsReconnectDelay);
        }
      };

      socket.onerror = () => {};
    }

    function syncCursorsFromRoster() {
      const activeIds = new Set(peerRoster.map((p) => p.clientId));
      for (const cid of Array.from(remoteCursors.keys())) {
        if (!activeIds.has(cid)) remoteCursors.delete(cid);
      }
      for (const p of peerRoster) {
        if (p.clientId === myClientId) continue;
        const existing = remoteCursors.get(p.clientId);
        if (existing) {
          existing.name = p.name;
          existing.color = p.color;
        } else if (p.field) {
          remoteCursors.set(p.clientId, {
            name: p.name,
            color: p.color,
            field: p.field,
            offset: p.offset,
            endOffset: p.endOffset,
            ts: p.lastActive || Date.now(),
          });
        }
      }
    }

    function broadcastCursor(isTyping = false) {
      if (!currentSlug || !ws || ws.readyState !== WebSocket.OPEN) return;
      clearTimeout(wsCursorTimer);
      wsCursorTimer = setTimeout(() => {
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        const cur = getCurrentCursorPayload();
        try {
          ws.send(
            JSON.stringify({
              type: "cursor",
              ...cur,
              isTyping,
            })
          );
        } catch {}
      }, 45);
    }

    function sendLiveUpdateNow() {
      clearTimeout(wsBroadcastTimer);
      if (!currentSlug || !ws || ws.readyState !== WebSocket.OPEN) return;

      const payload = {
        type: "sync",
        title: titleInput.value,
        author: authorInput.value,
        content: editor.innerHTML,
        cursor: getCurrentCursorPayload(),
        updatedAt: Date.now(),
      };
      lastKnownUpdatedAt = payload.updatedAt;

      const serialized = JSON.stringify(payload);
      if (serialized.length > MAX_WS_PAYLOAD_BYTES) {
        wsNeedsReloadBroadcast = true;
        return;
      }

      try {
        ws.send(serialized);
      } catch {}
    }

    function scheduleLiveBroadcast() {
      if (!currentSlug || !ws || ws.readyState !== WebSocket.OPEN) return;
      clearTimeout(wsBroadcastTimer);
      wsBroadcastTimer = setTimeout(sendLiveUpdateNow, 60);
    }

    function applyRemoteState(state, showIndicator) {
      isApplyingRemote = true;
      try {
        if (state.updatedAt && state.updatedAt > lastKnownUpdatedAt) {
          lastKnownUpdatedAt = state.updatedAt;
        }

        if (typeof state.title === "string" && titleInput.value !== state.title) {
          const isTitleFocused = document.activeElement === titleInput;
          const start = isTitleFocused ? titleInput.selectionStart : 0;
          const end = isTitleFocused ? titleInput.selectionEnd : 0;
          titleInput.value = state.title;
          autoGrowTitle();
          if (isTitleFocused) {
            const maxLen = titleInput.value.length;
            titleInput.setSelectionRange(Math.min(start, maxLen), Math.min(end, maxLen));
          }
          document.title = \`\${titleInput.value.trim() || currentSlug || "Telegraph Notepad"}\`;
        }

        if (typeof state.author === "string" && authorInput.value !== state.author) {
          const isAuthorFocused = document.activeElement === authorInput;
          const start = isAuthorFocused ? authorInput.selectionStart : 0;
          const end = isAuthorFocused ? authorInput.selectionEnd : 0;
          authorInput.value = state.author;
          if (isAuthorFocused) {
            const maxLen = authorInput.value.length;
            authorInput.setSelectionRange(Math.min(start, maxLen), Math.min(end, maxLen));
          }
        }

        if (typeof state.content === "string") {
          const incomingHtml = state.content || "<p><br></p>";
          if (editor.innerHTML !== incomingHtml) {
            const isEditorFocused = document.activeElement === editor || editor.contains(document.activeElement);
            const edSel = isEditorFocused ? getEditorSelectionOffsets() : null;
            editor.innerHTML = incomingHtml;
            if (isEditorFocused && edSel) {
              restoreTextCaretOffset(editor, edSel.offset);
            }
          }
        }

        if (state.updatedAt) {
          dateDisplay.textContent = formatDate(state.updatedAt);
        }

        updateEditorEmptyState();
        if (showIndicator) {
          flashRemoteTyping(state.senderName, state.senderColor);
          setStatus("Synced", "saved");
        }
      } finally {
        isApplyingRemote = false;
      }
    }

    // ====================================================
    // General Helpers & Storage Sync
    // ====================================================
    function cleanSlugInput(val) {
      return val
        .trim()
        .replace(/\\s+/g, "-")
        .replace(/[^a-zA-Z0-9_-]/g, "")
        .slice(0, 64);
    }

    function isValidSlug(s) {
      return /^[a-zA-Z0-9_-]{1,64}$/.test(s) && !RESERVED.has(s.toLowerCase());
    }

    function autoGrowTitle() {
      titleInput.style.height = "auto";
      titleInput.style.height = titleInput.scrollHeight + "px";
    }

    function ensureInitialParagraph() {
      if (editor.innerHTML.trim() === "") {
        editor.innerHTML = "<p><br></p>";
      }
    }

    function updateEditorEmptyState() {
      const text = editor.innerText.trim();
      const hasMedia = editor.querySelector("img, iframe, hr, pre");
      editor.classList.toggle("is-empty", !text && !hasMedia);
      const words = text ? text.split(/\\s+/).length : 0;
      countsEl.textContent = words ? \`\${words} word\${words === 1 ? "" : "s"}\` : "";
    }

    function updateUnnamedUI() {
      const unnamed = !currentSlug;
      unnamedBanner.classList.toggle("visible", unnamed);
      namePill.classList.toggle("needs-name", unnamed);
      if (unnamed) {
        setStatus("Name to save", "warn");
        livePill.classList.remove("visible");
      }
      document.title = currentSlug
        ? \`\${titleInput.value.trim() || currentSlug} — Telegraph Notepad\`
        : "Telegraph Notepad";
    }

    function getPayload() {
      return {
        title: titleInput.value,
        author: authorInput.value,
        content: editor.innerHTML,
      };
    }

    function hasContent() {
      return (
        titleInput.value.trim().length > 0 ||
        authorInput.value.trim().length > 0 ||
        editor.innerText.trim().length > 0 ||
        Boolean(editor.querySelector("img, iframe, hr, pre"))
      );
    }

    function formatDate(ts) {
      if (!ts) return "";
      return new Date(ts).toLocaleDateString(undefined, {
        month: "long",
        day: "numeric",
        year: "numeric",
      });
    }

    async function loadNote(slug, opts = {}) {
      setStatus("Loading...", "saving");
      try {
        const res = await fetch("/api/notes/" + encodeURIComponent(slug));
        if (!res.ok) throw new Error("Failed to load");
        const data = await res.json();
        const remoteTs = data.updatedAt || 0;
        if (remoteTs >= lastKnownUpdatedAt || !hasContent()) {
          isApplyingRemote = true;
          titleInput.value = data.title || "";
          authorInput.value = data.author || "";
          editor.innerHTML = data.content || "<p><br></p>";
          lastKnownUpdatedAt = Math.max(lastKnownUpdatedAt, remoteTs);
          isApplyingRemote = false;
        }
        hasSavedToServer = Boolean(data.exists);
        dateDisplay.textContent = data.updatedAt ? formatDate(data.updatedAt) : "";
        autoGrowTitle();
        updateEditorEmptyState();
        updateUnnamedUI();
        setStatus(data.exists ? "Saved" : "New page", data.exists ? "saved" : "");
        if (!opts.skipWsConnect) {
          connectWebSocket(slug);
        }
        renderRemoteCursors();
      } catch {
        setStatus("Load failed", "error");
      }
    }

    async function saveNote() {
      clearTimeout(saveTimer);
      if (!currentSlug) {
        updateUnnamedUI();
        return;
      }
      setStatus("Saving...", "saving");
      const payload = getPayload();
      try {
        const res = await fetch("/api/notes/" + encodeURIComponent(currentSlug), {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!res.ok) throw new Error("Save failed");
        const data = await res.json();
        hasSavedToServer = true;
        isDirty = false;
        lastKnownUpdatedAt = Math.max(lastKnownUpdatedAt, data.savedAt || Date.now());
        dateDisplay.textContent = formatDate(data.savedAt);
        setStatus("Saved", "saved");

        if (wsNeedsReloadBroadcast && ws && ws.readyState === WebSocket.OPEN) {
          wsNeedsReloadBroadcast = false;
          try {
            ws.send(JSON.stringify({ type: "reload" }));
          } catch {}
        }
      } catch {
        setStatus("Save failed", "error");
      }
    }

    function scheduleAutoSave() {
      if (isApplyingRemote) return;
      isDirty = true;
      updateEditorEmptyState();
      if (!currentSlug) {
        updateUnnamedUI();
        return;
      }
      scheduleLiveBroadcast();
      renderRemoteCursors();
      setStatus("Saving...", "saving");
      clearTimeout(saveTimer);
      saveTimer = setTimeout(saveNote, 850);
    }

    // Editable Name Pill commit (initial save or KV rename)
    async function commitSlugChange() {
      const candidate = cleanSlugInput(slugInput.value);
      slugInput.value = candidate;
      namePill.classList.remove("error");

      if (!candidate) {
        if (currentSlug) slugInput.value = currentSlug;
        return;
      }

      if (!isValidSlug(candidate)) {
        namePill.classList.add("error");
        showToast("Invalid or reserved page name.");
        slugInput.value = currentSlug;
        return;
      }

      if (candidate === currentSlug) return;

      if (!currentSlug) {
        try {
          const check = await fetch("/api/notes/" + encodeURIComponent(candidate));
          const data = await check.json();
          if (data.exists) {
            if (!hasContent()) {
              currentSlug = candidate;
              lastKnownUpdatedAt = 0;
              history.replaceState(null, "", "/" + encodeURIComponent(candidate));
              await loadNote(candidate);
              showToast("Opened /" + candidate);
              return;
            }
            const loadExisting = confirm(
              \`Page "/\${candidate}" already exists. Click OK to open it (discarding current draft), or Cancel to choose a different name.\`
            );
            if (loadExisting) {
              currentSlug = candidate;
              lastKnownUpdatedAt = 0;
              history.replaceState(null, "", "/" + encodeURIComponent(candidate));
              await loadNote(candidate);
            } else {
              slugInput.value = "";
              slugInput.focus();
            }
            return;
          }
          currentSlug = candidate;
          history.replaceState(null, "", "/" + encodeURIComponent(candidate));
          updateUnnamedUI();
          await saveNote();
          connectWebSocket(candidate);
          showToast("Live page ready at /" + candidate);
        } catch {
          showToast("Could not verify page name.");
        }
        return;
      }

      if (hasSavedToServer) {
        setStatus("Renaming...", "saving");
        try {
          const res = await fetch(
            "/api/notes/" + encodeURIComponent(currentSlug) + "/rename",
            {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ newId: candidate }),
            }
          );
          const data = await res.json();
          if (!res.ok) {
            namePill.classList.add("error");
            showToast(data.error || "Rename failed");
            slugInput.value = currentSlug;
            setStatus("Saved", "saved");
            return;
          }
          currentSlug = candidate;
          history.replaceState(null, "", "/" + encodeURIComponent(candidate));
          updateUnnamedUI();
          connectWebSocket(candidate);
          if (isDirty) await saveNote();
          else setStatus("Saved", "saved");
          showToast("Renamed to /" + candidate);
        } catch {
          showToast("Rename failed");
          slugInput.value = currentSlug;
        }
      } else {
        currentSlug = candidate;
        history.replaceState(null, "", "/" + encodeURIComponent(candidate));
        updateUnnamedUI();
        connectWebSocket(candidate);
        if (hasContent()) await saveNote();
      }
    }

    slugInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        slugInput.blur();
      }
    });
    slugInput.addEventListener("blur", commitSlugChange);

    // Copy URL button
    copyBtn.addEventListener("click", async () => {
      if (!currentSlug) {
        showToast("Enter a page name first to get a URL");
        slugInput.focus();
        return;
      }
      const shareUrl = window.location.origin + "/" + encodeURIComponent(currentSlug);
      try {
        await navigator.clipboard.writeText(shareUrl);
        copyBtn.textContent = "Copied ✓";
        copyBtn.classList.add("copied");
        setTimeout(() => {
          copyBtn.textContent = "Copy URL";
          copyBtn.classList.remove("copied");
        }, 1800);
      } catch {
        showToast(shareUrl);
      }
    });

    // PUBLISH / EDIT toggle
    publishBtn.addEventListener("click", async () => {
      if (!isPreview) {
        if (!currentSlug) {
          showToast("Enter a page name in the top pill first");
          slugInput.focus();
          return;
        }
        sendLiveUpdateNow();
        await saveNote();
      }
      isPreview = !isPreview;
      document.body.classList.toggle("preview-mode", isPreview);
      editor.contentEditable = isPreview ? "false" : "true";
      titleInput.readOnly = isPreview;
      authorInput.readOnly = isPreview;
      publishBtn.textContent = isPreview ? "EDIT" : "PUBLISH";
      hideFloatingToolbar();
      hideLineControls();
      broadcastCursor(false);
    });

    // ====================================================
    // Telegra.ph Contextual UI
    // ====================================================
    function hideLineControls() {
      lineControls.classList.remove("visible");
    }

    function hideFloatingToolbar() {
      floatingToolbar.classList.remove("visible");
      linkInputWrap.classList.remove("visible");
      formatButtons.style.display = "flex";
    }

    function getCurrentBlockElement(node) {
      let cur = node && node.nodeType === 3 ? node.parentElement : node;
      while (cur && cur !== editor && cur.parentElement !== editor) {
        cur = cur.parentElement;
      }
      return cur;
    }

    function updateLineControls() {
      if (isPreview) {
        hideLineControls();
        return;
      }
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount || !sel.isCollapsed) {
        hideLineControls();
        return;
      }
      if (!editor.contains(sel.anchorNode)) {
        hideLineControls();
        return;
      }

      const block = getCurrentBlockElement(sel.anchorNode);
      if (!block) {
        hideLineControls();
        return;
      }

      const isCodeOrFig = block.closest("pre, figure");
      const text = (block.textContent || "").replace(/\\u200B/g, "").trim();
      const hasMedia = block.querySelector && block.querySelector("img, iframe, hr, pre");

      if (isCodeOrFig || text.length > 0 || hasMedia) {
        hideLineControls();
        return;
      }

      const wrapperRect = editorWrapper.getBoundingClientRect();
      const blockRect = block === editor ? editor.getBoundingClientRect() : block.getBoundingClientRect();
      const top = Math.max(0, blockRect.top - wrapperRect.top + (blockRect.height - 34) / 2);

      lineControls.style.top = top + "px";
      lineControls.style.left = "50%";
      lineControls.style.transform = "translateX(-50%)";
      lineControls.classList.add("visible");
    }

    function refreshActiveFormatStates() {
      const sel = window.getSelection();
      const anchorEl =
        sel && sel.anchorNode
          ? sel.anchorNode.nodeType === 3
            ? sel.anchorNode.parentElement
            : sel.anchorNode
          : null;

      const states = {
        bold: document.queryCommandState("bold"),
        italic: document.queryCommandState("italic"),
        link: Boolean(anchorEl && anchorEl.closest("a")),
        h3: Boolean(anchorEl && anchorEl.closest("h3")),
        h4: Boolean(anchorEl && anchorEl.closest("h4")),
        quote: Boolean(anchorEl && anchorEl.closest("blockquote")),
      };

      formatButtons.querySelectorAll("button[data-cmd]").forEach((btn) => {
        const cmd = btn.dataset.cmd;
        btn.classList.toggle("active", Boolean(states[cmd]));
      });
    }

    function positionFloatingToolbar() {
      if (isPreview) {
        hideFloatingToolbar();
        return;
      }
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) {
        if (!linkInputWrap.classList.contains("visible")) hideFloatingToolbar();
        return;
      }
      const selectedText = sel.toString();
      if (!selectedText || !selectedText.trim()) {
        if (!linkInputWrap.classList.contains("visible")) hideFloatingToolbar();
        return;
      }
      const range = sel.getRangeAt(0);
      if (!editor.contains(range.commonAncestorContainer)) {
        hideFloatingToolbar();
        return;
      }

      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;

      hideLineControls();
      refreshActiveFormatStates();

      floatingToolbar.classList.add("visible");
      const tbRect = floatingToolbar.getBoundingClientRect();
      const vw = window.visualViewport ? window.visualViewport.width : window.innerWidth;
      const vh = window.visualViewport ? window.visualViewport.height : window.innerHeight;
      const offsetTop = window.visualViewport ? window.visualViewport.offsetTop : 0;

      let left = rect.left + rect.width / 2 - tbRect.width / 2;
      left = Math.max(8, Math.min(left, vw - tbRect.width - 8));

      const isTouch = window.matchMedia("(pointer: coarse)").matches || vw <= 768;
      let top;
      if (isTouch) {
        const belowTop = rect.bottom + 12;
        const aboveTop = rect.top - tbRect.height - 12;
        if (belowTop + tbRect.height <= offsetTop + vh - 8) {
          top = belowTop;
        } else {
          top = Math.max(offsetTop + 56, aboveTop);
        }
      } else {
        const aboveTop = rect.top - tbRect.height - 12;
        const belowTop = rect.bottom + 12;
        if (aboveTop >= 60) {
          top = aboveTop;
        } else {
          top = Math.min(vh - tbRect.height - 8, belowTop);
        }
      }

      floatingToolbar.style.left = Math.round(left) + "px";
      floatingToolbar.style.top = Math.round(top) + "px";
    }

    function scheduleContextualUIRefresh() {
      clearTimeout(selectionUpdateTimer);
      selectionUpdateTimer = setTimeout(() => {
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed && sel.toString().trim() && editor.contains(sel.anchorNode)) {
          positionFloatingToolbar();
        } else {
          if (!linkInputWrap.classList.contains("visible")) hideFloatingToolbar();
          updateLineControls();
        }
        if (!isApplyingRemote && !isPreview) {
          broadcastCursor(false);
        }
      }, 35);
    }

    document.addEventListener("selectionchange", scheduleContextualUIRefresh);
    window.addEventListener("scroll", () => {
      scheduleContextualUIRefresh();
      renderRemoteCursors();
    }, { passive: true });
    window.addEventListener("resize", () => {
      scheduleContextualUIRefresh();
      renderRemoteCursors();
    });
    if (window.visualViewport) {
      window.visualViewport.addEventListener("resize", () => {
        scheduleContextualUIRefresh();
        renderRemoteCursors();
      });
    }

    editor.addEventListener("focus", () => {
      ensureInitialParagraph();
      scheduleContextualUIRefresh();
    });
    editor.addEventListener("click", () => {
      ensureInitialParagraph();
      scheduleContextualUIRefresh();
    });
    editor.addEventListener("keyup", scheduleContextualUIRefresh);
    editor.addEventListener("blur", () => {
      setTimeout(() => broadcastCursor(false), 60);
    });

    titleInput.addEventListener("focus", () => broadcastCursor(false));
    titleInput.addEventListener("blur", () => setTimeout(() => broadcastCursor(false), 60));
    authorInput.addEventListener("focus", () => broadcastCursor(false));
    authorInput.addEventListener("blur", () => setTimeout(() => broadcastCursor(false), 60));

    function preserveSelection(e) {
      if (e.target.tagName !== "INPUT" && e.target.tagName !== "TEXTAREA") {
        e.preventDefault();
      }
    }
    floatingToolbar.addEventListener("mousedown", preserveSelection);
    lineControls.addEventListener("mousedown", preserveSelection);

    // Floating Toolbar Actions
    floatingToolbar.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-cmd]");
      if (!btn) return;
      const cmd = btn.dataset.cmd;

      if (cmd === "bold") {
        document.execCommand("bold");
      } else if (cmd === "italic") {
        document.execCommand("italic");
      } else if (cmd === "h3") {
        toggleBlock("h3");
      } else if (cmd === "h4") {
        toggleBlock("h4");
      } else if (cmd === "quote") {
        toggleQuoteStyle();
      } else if (cmd === "link") {
        const sel = window.getSelection();
        if (sel && sel.rangeCount) {
          savedSelectionRange = sel.getRangeAt(0).cloneRange();
          const anchor = sel.anchorNode?.parentElement?.closest("a");
          if (anchor) {
            document.execCommand("unlink");
            refreshActiveFormatStates();
            scheduleAutoSave();
            return;
          }
        }
        formatButtons.style.display = "none";
        linkInputWrap.classList.add("visible");
        linkUrlInput.value = "";
        setTimeout(() => linkUrlInput.focus(), 10);
        return;
      }

      refreshActiveFormatStates();
      scheduleAutoSave();
      setTimeout(positionFloatingToolbar, 15);
    });

    function toggleBlock(tag) {
      const sel = window.getSelection();
      const anchorEl = sel?.anchorNode?.nodeType === 3 ? sel.anchorNode.parentElement : sel?.anchorNode;
      const existing = anchorEl?.closest(tag);
      document.execCommand("formatBlock", false, existing ? "p" : tag);
    }

    function toggleQuoteStyle() {
      const sel = window.getSelection();
      const anchorEl = sel?.anchorNode?.nodeType === 3 ? sel.anchorNode.parentElement : sel?.anchorNode;
      const bq = anchorEl?.closest("blockquote");
      if (bq) {
        if (!bq.classList.contains("pullquote")) {
          bq.classList.add("pullquote");
        } else {
          bq.classList.remove("pullquote");
          document.execCommand("formatBlock", false, "p");
        }
      } else {
        document.execCommand("formatBlock", false, "blockquote");
      }
    }

    function applyLink() {
      const url = linkUrlInput.value.trim();
      if (savedSelectionRange) {
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(savedSelectionRange);
      }
      if (url) {
        const normalized = /^https?:\\/\\//i.test(url) ? url : "https://" + url;
        document.execCommand("createLink", false, normalized);
        scheduleAutoSave();
      }
      hideFloatingToolbar();
    }
    applyLinkBtn.addEventListener("click", applyLink);
    cancelLinkBtn.addEventListener("click", hideFloatingToolbar);
    linkUrlInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); applyLink(); }
      if (e.key === "Escape") hideFloatingToolbar();
    });

    // ====================================================
    // Inline Camera & < > Modals
    // ====================================================
    function saveCaretRange() {
      const sel = window.getSelection();
      if (sel && sel.rangeCount && editor.contains(sel.anchorNode)) {
        savedSelectionRange = sel.getRangeAt(0).cloneRange();
      }
    }

    function insertHtmlAtCursor(html) {
      editor.focus();
      if (savedSelectionRange) {
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(savedSelectionRange);
      }
      document.execCommand("insertHTML", false, html);
      hideLineControls();
      scheduleAutoSave();
    }

    inlineCameraBtn.addEventListener("click", () => {
      saveCaretRange();
      photoUrlInput.value = "";
      photoModal.classList.add("visible");
      setTimeout(() => photoUrlInput.focus(), 30);
    });

    photoCancelBtn.addEventListener("click", () => photoModal.classList.remove("visible"));
    photoModal.addEventListener("click", (e) => {
      if (e.target === photoModal) photoModal.classList.remove("visible");
    });

    function insertImageFigure(src) {
      const safeSrc = src.replace(/"/g, "&quot;");
      insertHtmlAtCursor(
        \`<figure><img src="\${safeSrc}" alt="" /><figcaption contenteditable="true"></figcaption></figure><p><br></p>\`
      );
    }

    photoInsertBtn.addEventListener("click", () => {
      const url = photoUrlInput.value.trim();
      if (!url) return;
      insertImageFigure(url);
      photoModal.classList.remove("visible");
    });
    photoUrlInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); photoInsertBtn.click(); }
      if (e.key === "Escape") photoModal.classList.remove("visible");
    });

    photoUploadBtn.addEventListener("click", () => imageFileInput.click());
    imageFileInput.addEventListener("change", () => {
      const file = imageFileInput.files?.[0];
      if (!file) return;
      compressAndInsertImage(file);
      imageFileInput.value = "";
      photoModal.classList.remove("visible");
    });

    editor.addEventListener("paste", (e) => {
      const items = e.clipboardData?.items || [];
      for (const item of items) {
        if (item.type.startsWith("image/")) {
          e.preventDefault();
          const file = item.getAsFile();
          if (file) compressAndInsertImage(file);
          return;
        }
      }
    });

    function compressAndInsertImage(file) {
      const reader = new FileReader();
      reader.onload = () => {
        const img = new Image();
        img.onload = () => {
          const maxW = 1100;
          let w = img.width;
          let h = img.height;
          if (w > maxW) {
            h = Math.round((h * maxW) / w);
            w = maxW;
          }
          const canvas = document.createElement("canvas");
          canvas.width = w;
          canvas.height = h;
          canvas.getContext("2d").drawImage(img, 0, 0, w, h);
          insertImageFigure(canvas.toDataURL("image/jpeg", 0.82));
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    }

    // Embed / Code Modal (< >)
    inlineEmbedBtn.addEventListener("click", () => {
      saveCaretRange();
      embedUrlInput.value = "";
      codeBlockInput.value = "";
      setEmbedTab("embed");
      embedModal.classList.add("visible");
      setTimeout(() => embedUrlInput.focus(), 30);
    });

    function setEmbedTab(tab) {
      activeEmbedTab = tab;
      embedModal.querySelectorAll(".modal-tab").forEach((b) => {
        b.classList.toggle("active", b.dataset.tab === tab);
      });
      embedTabPane.style.display = tab === "embed" ? "block" : "none";
      codeTabPane.style.display = tab === "code" ? "block" : "none";
    }

    embedModal.querySelectorAll(".modal-tab").forEach((b) => {
      b.addEventListener("click", () => {
        setEmbedTab(b.dataset.tab);
        if (b.dataset.tab === "embed") embedUrlInput.focus();
        else codeBlockInput.focus();
      });
    });

    embedCancelBtn.addEventListener("click", () => embedModal.classList.remove("visible"));
    embedModal.addEventListener("click", (e) => {
      if (e.target === embedModal) embedModal.classList.remove("visible");
    });

    function parseEmbedUrl(raw) {
      try {
        const u = new URL(raw);
        if (u.hostname.includes("youtube.com") && u.searchParams.get("v")) {
          return "https://www.youtube.com/embed/" + encodeURIComponent(u.searchParams.get("v"));
        }
        if (u.hostname === "youtu.be" && u.pathname.length > 1) {
          return "https://www.youtube.com/embed/" + encodeURIComponent(u.pathname.slice(1));
        }
        if (u.hostname.includes("vimeo.com")) {
          const id = u.pathname.split("/").filter(Boolean).pop();
          if (id && /^\\d+$/.test(id)) return "https://player.vimeo.com/video/" + id;
        }
      } catch {}
      return null;
    }

    embedInsertBtn.addEventListener("click", () => {
      if (activeEmbedTab === "embed") {
        const raw = embedUrlInput.value.trim();
        const embedSrc = parseEmbedUrl(raw);
        if (!embedSrc) {
          showToast("Enter a valid YouTube or Vimeo link");
          return;
        }
        insertHtmlAtCursor(
          \`<figure><div class="embed-box"><iframe src="\${embedSrc}" allowfullscreen></iframe></div><figcaption contenteditable="true"></figcaption></figure><p><br></p>\`
        );
      } else {
        const code = codeBlockInput.value;
        if (!code.trim()) return;
        insertHtmlAtCursor(\`<pre><code>\${escapeHtml(code)}</code></pre><p><br></p>\`);
      }
      embedModal.classList.remove("visible");
    });

    embedUrlInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); embedInsertBtn.click(); }
      if (e.key === "Escape") embedModal.classList.remove("visible");
    });

    // ====================================================
    // Title / Author / Editor Input & Markdown Shortcuts
    // ====================================================
    titleInput.addEventListener("input", () => {
      autoGrowTitle();
      document.title = \`\${titleInput.value.trim() || currentSlug || "Telegraph Notepad"}\`;
      scheduleAutoSave();
    });
    titleInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        authorInput.focus();
      }
    });
    authorInput.addEventListener("input", scheduleAutoSave);
    authorInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        editor.focus();
      }
    });

    editor.addEventListener("input", () => {
      if (isApplyingRemote) return;
      handleMarkdownShortcuts();
      scheduleAutoSave();
      updateLineControls();
    });

    function handleMarkdownShortcuts() {
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount || !sel.isCollapsed) return;
      const node = sel.anchorNode;
      if (!node || node.nodeType !== 3) return;
      const text = node.textContent;
      if (text === "# ") {
        node.textContent = "";
        document.execCommand("formatBlock", false, "h3");
      } else if (text === "## ") {
        node.textContent = "";
        document.execCommand("formatBlock", false, "h4");
      } else if (text === "> ") {
        node.textContent = "";
        document.execCommand("formatBlock", false, "blockquote");
      } else if (text === "- " || text === "* ") {
        node.textContent = "";
        document.execCommand("insertUnorderedList");
      } else if (text === "---") {
        node.textContent = "";
        document.execCommand("insertHTML", false, "<hr><p><br></p>");
      }
    }

    // Keyboard shortcuts
    window.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (!currentSlug) {
          showToast("Enter a page name in the navbar to save");
          slugInput.focus();
        } else {
          sendLiveUpdateNow();
          saveNote();
        }
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k" && !isPreview) {
        const sel = window.getSelection();
        if (sel && !sel.isCollapsed && editor.contains(sel.anchorNode)) {
          e.preventDefault();
          positionFloatingToolbar();
          floatingToolbar.querySelector('button[data-cmd="link"]').click();
        }
      }
    });

    // Save on tab hide if named & dirty; reconnect WS on tab return
    window.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden" && currentSlug && isDirty) {
        clearTimeout(saveTimer);
        sendLiveUpdateNow();
        fetch("/api/notes/" + encodeURIComponent(currentSlug), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(getPayload()),
          keepalive: true,
        });
        isDirty = false;
      } else if (document.visibilityState === "visible" && currentSlug) {
        if (!ws || ws.readyState === WebSocket.CLOSED) {
          connectWebSocket(currentSlug);
        }
      }
    });

    // Initialize
    slugInput.value = currentSlug;
    ensureInitialParagraph();
    updateEditorEmptyState();
    updateUnnamedUI();
    if (currentSlug) {
      loadNote(currentSlug);
    } else {
      setTimeout(() => slugInput.focus(), 60);
    }
  </script>
</body>
</html>`;
}

function renderAdminHTML() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, viewport-fit=cover" />
  <title>Admin — Telegraph Notepad</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #ffffff;
      --surface: #f7f7f8;
      --surface-hover: #ececef;
      --text: #141416;
      --text-muted: #6e6e73;
      --border: #e5e5ea;
      --accent: #f38020;
      --danger: #e5484d;
      --danger-soft: rgba(229, 72, 77, 0.12);
      --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #121214;
        --surface: #1b1b1f;
        --surface-hover: #26262c;
        --text: #f2f2f5;
        --text-muted: #9a9aa3;
        --border: #2a2a30;
      }
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: var(--sans);
      background: var(--bg);
      color: var(--text);
      min-height: 100dvh;
    }
    .navbar {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 0.75rem 1.25rem;
      border-bottom: 1px solid var(--border);
      background: var(--bg);
      position: sticky;
      top: 0;
      z-index: 20;
    }
    .brand {
      font-weight: 700;
      font-size: 0.95rem;
      color: var(--text);
      text-decoration: none;
    }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.35rem;
      padding: 0.42rem 0.85rem;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      font-size: 0.84rem;
      font-weight: 500;
      cursor: pointer;
      text-decoration: none;
      white-space: nowrap;
    }
    .btn:hover { background: var(--surface-hover); }
    .btn-primary {
      background: var(--text);
      color: var(--bg);
      border-color: var(--text);
    }
    .btn-primary:hover { opacity: 0.88; background: var(--text); }
    .btn-danger {
      color: var(--danger);
      border-color: color-mix(in srgb, var(--danger) 35%, transparent);
      background: var(--danger-soft);
    }
    .btn-danger:hover { background: color-mix(in srgb, var(--danger) 22%, transparent); }

    .login-wrap {
      max-width: 380px;
      margin: 12vh auto;
      padding: 1.75rem;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      width: calc(100% - 2rem);
    }
    .login-wrap h1 { font-size: 1.25rem; margin-bottom: 0.35rem; }
    .login-wrap p { font-size: 0.88rem; color: var(--text-muted); margin-bottom: 1.2rem; }
    .input {
      width: 100%;
      padding: 0.65rem 0.85rem;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
      font-size: 0.94rem;
      outline: none;
      margin-bottom: 0.85rem;
    }
    .input:focus { border-color: var(--text); }
    .error-msg {
      color: var(--danger);
      font-size: 0.84rem;
      margin-bottom: 0.85rem;
      display: none;
    }

    .dashboard {
      display: none;
      max-width: 1060px;
      margin: 0 auto;
      padding: 1.75rem 1.25rem 4rem;
    }
    .dash-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 1rem;
      margin-bottom: 1.2rem;
    }
    .dash-header h1 { font-size: 1.4rem; letter-spacing: -0.02em; }
    .stats { font-size: 0.86rem; color: var(--text-muted); margin-top: 0.2rem; }
    .controls { display: flex; gap: 0.55rem; align-items: center; flex-wrap: wrap; }
    .search-input {
      padding: 0.48rem 0.85rem;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      font-size: 0.88rem;
      outline: none;
      min-width: 220px;
    }
    .search-input:focus { border-color: var(--text); }

    .table-wrap {
      border: 1px solid var(--border);
      border-radius: 12px;
      overflow: hidden;
      background: var(--bg);
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.88rem;
    }
    th, td {
      text-align: left;
      padding: 0.85rem 1rem;
      border-bottom: 1px solid var(--border);
      vertical-align: middle;
    }
    th {
      background: var(--surface);
      color: var(--text-muted);
      font-size: 0.76rem;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      font-weight: 600;
    }
    tr:last-child td { border-bottom: none; }
    .slug-link {
      font-family: var(--mono);
      font-size: 0.84rem;
      background: var(--surface);
      border: 1px solid var(--border);
      padding: 0.2rem 0.55rem;
      border-radius: 999px;
      color: var(--text);
      text-decoration: none;
      display: inline-block;
    }
    .slug-link:hover { border-color: var(--accent); color: var(--accent); }
    .note-title { font-weight: 600; margin-bottom: 0.15rem; }
    .note-snippet {
      color: var(--text-muted);
      font-size: 0.82rem;
      max-width: 340px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .actions {
      display: flex;
      gap: 0.4rem;
      justify-content: flex-end;
      flex-wrap: wrap;
    }
    .empty-state {
      text-align: center;
      padding: 3rem 1rem;
      color: var(--text-muted);
    }

    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.48);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 1rem;
      z-index: 50;
    }
    .modal-backdrop.visible { display: flex; }
    .modal {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 1.25rem;
      width: 100%;
      max-width: 400px;
    }
    .modal h3 { font-size: 1rem; margin-bottom: 0.65rem; }
    .modal-actions { display: flex; justify-content: flex-end; gap: 0.5rem; }

    /* Mobile Card Layout for Admin Table */
    @media screen and (max-width: 720px) {
      .controls { width: 100%; }
      .search-input { flex: 1; min-width: 0; }
      .table-wrap { border: none; background: transparent; }
      table, thead, tbody, th, td, tr { display: block; width: 100%; }
      thead { display: none; }
      tbody tr {
        background: var(--surface);
        border: 1px solid var(--border);
        border-radius: 12px;
        padding: 0.85rem;
        margin-bottom: 0.75rem;
      }
      tbody td {
        border: none;
        padding: 0.25rem 0;
      }
      .note-snippet { max-width: 100%; }
      .actions {
        justify-content: flex-start;
        margin-top: 0.55rem;
      }
    }
  </style>
</head>
<body>
  <nav class="navbar">
    <a href="/" class="brand">Notepad Admin</a>
    <div style="display:flex;gap:0.45rem;">
      <a href="/" class="btn">+ New</a>
      <button class="btn" id="logoutBtn" style="display:none;" type="button">Logout</button>
    </div>
  </nav>

  <div class="login-wrap" id="loginWrap">
    <h1>Admin Access</h1>
    <p>Enter the admin password to view, rename, or delete notepad pages.</p>
    <form id="loginForm">
      <input type="password" id="passwordInput" class="input" placeholder="Password" required autofocus />
      <div class="error-msg" id="loginError">Incorrect password. Please try again.</div>
      <button type="submit" class="btn btn-primary" style="width:100%;">Unlock Dashboard</button>
    </form>
  </div>

  <div class="dashboard" id="dashboard">
    <div class="dash-header">
      <div>
        <h1>All Notepad Pages</h1>
        <div class="stats" id="statsText">Loading...</div>
      </div>
      <div class="controls">
        <input type="text" id="searchInput" class="search-input" placeholder="Search name, title, author..." />
        <button class="btn" id="refreshBtn" type="button">Refresh</button>
      </div>
    </div>

    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Page Name</th>
            <th>Title & Preview</th>
            <th>Updated</th>
            <th>Size</th>
            <th style="text-align:right;">Actions</th>
          </tr>
        </thead>
        <tbody id="notesTbody"></tbody>
      </table>
    </div>
  </div>

  <div class="modal-backdrop" id="renameModal">
    <div class="modal">
      <h3>Rename Page</h3>
      <p style="font-size:0.84rem;color:var(--text-muted);margin-bottom:0.75rem;">
        Renaming <code id="renameOldLabel"></code>
      </p>
      <input type="text" id="renameInput" class="input" placeholder="new-page-name" />
      <div class="error-msg" id="renameError"></div>
      <div class="modal-actions">
        <button class="btn" type="button" id="renameCancelBtn">Cancel</button>
        <button class="btn btn-primary" type="button" id="renameSaveBtn">Save Name</button>
      </div>
    </div>
  </div>

  <script>
    const STORAGE_KEY = "cloudpad_admin_pw";
    const loginWrap = document.getElementById("loginWrap");
    const loginForm = document.getElementById("loginForm");
    const passwordInput = document.getElementById("passwordInput");
    const loginError = document.getElementById("loginError");
    const dashboard = document.getElementById("dashboard");
    const logoutBtn = document.getElementById("logoutBtn");
    const notesTbody = document.getElementById("notesTbody");
    const statsText = document.getElementById("statsText");
    const searchInput = document.getElementById("searchInput");
    const refreshBtn = document.getElementById("refreshBtn");

    const renameModal = document.getElementById("renameModal");
    const renameOldLabel = document.getElementById("renameOldLabel");
    const renameInput = document.getElementById("renameInput");
    const renameError = document.getElementById("renameError");
    const renameCancelBtn = document.getElementById("renameCancelBtn");
    const renameSaveBtn = document.getElementById("renameSaveBtn");

    let adminPassword = sessionStorage.getItem(STORAGE_KEY) || "";
    let allNotes = [];
    let renameTargetId = null;

    function formatBytes(bytes) {
      if (!bytes) return "0 B";
      if (bytes < 1024) return bytes + " B";
      return (bytes / 1024).toFixed(1) + " KB";
    }

    function formatDateTime(ts) {
      if (!ts) return "—";
      return new Date(ts).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
    }

    function escapeHtml(s) {
      return String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
    }

    async function fetchNotes() {
      const res = await fetch("/api/admin/notes", {
        headers: { "X-Admin-Password": adminPassword },
      });
      if (res.status === 401) {
        sessionStorage.removeItem(STORAGE_KEY);
        adminPassword = "";
        dashboard.style.display = "none";
        logoutBtn.style.display = "none";
        loginWrap.style.display = "block";
        return false;
      }
      const data = await res.json();
      allNotes = data.notes || [];
      loginWrap.style.display = "none";
      dashboard.style.display = "block";
      logoutBtn.style.display = "inline-flex";
      renderTable();
      return true;
    }

    function renderTable() {
      const q = searchInput.value.trim().toLowerCase();
      const filtered = allNotes.filter((n) => {
        if (!q) return true;
        return (
          n.id.toLowerCase().includes(q) ||
          (n.title || "").toLowerCase().includes(q) ||
          (n.author || "").toLowerCase().includes(q) ||
          (n.snippet || "").toLowerCase().includes(q)
        );
      });

      const totalSize = allNotes.reduce((acc, n) => acc + (n.size || 0), 0);
      statsText.textContent = \`\${allNotes.length} page\${allNotes.length === 1 ? "" : "s"} · \${formatBytes(totalSize)} total\`;

      if (filtered.length === 0) {
        notesTbody.innerHTML = \`<tr><td colspan="5" class="empty-state">\${
          allNotes.length ? "No matching pages found." : "No notepad pages saved yet."
        }</td></tr>\`;
        return;
      }

      notesTbody.innerHTML = filtered
        .map((n) => {
          const url = "/" + encodeURIComponent(n.id);
          return \`<tr>
            <td>
              <a class="slug-link" href="\${url}" target="_blank" rel="noopener">/\${escapeHtml(n.id)}</a>
            </td>
            <td>
              <div class="note-title">\${escapeHtml(n.title || "(Untitled)")}\${
                n.author ? \` <span style="font-weight:400;color:var(--text-muted);">· \${escapeHtml(n.author)}</span>\` : ""
              }</div>
              <div class="note-snippet">\${escapeHtml(n.snippet || "Empty note")}</div>
            </td>
            <td style="white-space:nowrap;color:var(--text-muted);">\${formatDateTime(n.updatedAt)}</td>
            <td style="white-space:nowrap;color:var(--text-muted);">\${formatBytes(n.size)}</td>
            <td>
              <div class="actions">
                <a class="btn" href="\${url}" target="_blank" rel="noopener">Open</a>
                <button class="btn" type="button" data-action="copy" data-id="\${escapeHtml(n.id)}">Copy URL</button>
                <button class="btn" type="button" data-action="rename" data-id="\${escapeHtml(n.id)}">Edit Name</button>
                <button class="btn btn-danger" type="button" data-action="delete" data-id="\${escapeHtml(n.id)}">Delete</button>
              </div>
            </td>
          </tr>\`;
        })
        .join("");
    }

    loginForm.addEventListener("submit", async (e) => {
      e.preventDefault();
      loginError.style.display = "none";
      adminPassword = passwordInput.value;
      const ok = await fetchNotes();
      if (ok) {
        sessionStorage.setItem(STORAGE_KEY, adminPassword);
        passwordInput.value = "";
      } else {
        loginError.style.display = "block";
        passwordInput.select();
      }
    });

    logoutBtn.addEventListener("click", () => {
      sessionStorage.removeItem(STORAGE_KEY);
      adminPassword = "";
      dashboard.style.display = "none";
      logoutBtn.style.display = "none";
      loginWrap.style.display = "block";
      passwordInput.focus();
    });

    searchInput.addEventListener("input", renderTable);
    refreshBtn.addEventListener("click", fetchNotes);

    notesTbody.addEventListener("click", async (e) => {
      const btn = e.target.closest("button[data-action]");
      if (!btn) return;
      const action = btn.dataset.action;
      const id = btn.dataset.id;

      if (action === "copy") {
        const fullUrl = window.location.origin + "/" + encodeURIComponent(id);
        await navigator.clipboard.writeText(fullUrl);
        btn.textContent = "Copied ✓";
        setTimeout(() => (btn.textContent = "Copy URL"), 1500);
      } else if (action === "rename") {
        renameTargetId = id;
        renameOldLabel.textContent = "/" + id;
        renameInput.value = id;
        renameError.style.display = "none";
        renameModal.classList.add("visible");
        setTimeout(() => renameInput.select(), 40);
      } else if (action === "delete") {
        if (!confirm(\`Permanently delete "/\${id}"?\`)) return;
        const res = await fetch("/api/admin/notes/" + encodeURIComponent(id), {
          method: "DELETE",
          headers: { "X-Admin-Password": adminPassword },
        });
        if (res.ok) {
          allNotes = allNotes.filter((n) => n.id !== id);
          renderTable();
        } else {
          alert("Delete failed.");
        }
      }
    });

    function closeRenameModal() {
      renameModal.classList.remove("visible");
      renameTargetId = null;
    }

    renameCancelBtn.addEventListener("click", closeRenameModal);
    renameModal.addEventListener("click", (e) => {
      if (e.target === renameModal) closeRenameModal();
    });

    async function submitRename() {
      const newId = renameInput.value
        .trim()
        .replace(/\\s+/g, "-")
        .replace(/[^a-zA-Z0-9_-]/g, "");
      if (!newId) {
        renameError.textContent = "Please enter a valid page name.";
        renameError.style.display = "block";
        return;
      }
      if (newId === renameTargetId) {
        closeRenameModal();
        return;
      }
      const res = await fetch(
        "/api/admin/notes/" + encodeURIComponent(renameTargetId) + "/rename",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Admin-Password": adminPassword,
          },
          body: JSON.stringify({ newId }),
        }
      );
      const data = await res.json();
      if (!res.ok) {
        renameError.textContent = data.error || "Rename failed.";
        renameError.style.display = "block";
        return;
      }
      closeRenameModal();
      await fetchNotes();
    }

    renameSaveBtn.addEventListener("click", submitRename);
    renameInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); submitRename(); }
      if (e.key === "Escape") closeRenameModal();
    });

    if (adminPassword) {
      fetchNotes();
    }
  </script>
</body>
</html>`;
}
