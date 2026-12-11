export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";

    // 1. Admin API routes
    if (path === "/api/admin/notes" || path.startsWith("/api/admin/notes/")) {
      return handleAdminApi(request, env, path);
    }

    // 2. Public Note API routes
    if (path.startsWith("/api/notes/")) {
      return handleNoteApi(request, env, path);
    }

    // 3. Admin Dashboard Page
    if (path === "/admin") {
      return new Response(renderAdminHTML(), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // 4. Root "/" -> Blank unnamed notepad (user defines page name before saving)
    if (path === "/") {
      return new Response(renderEditorHTML(""), {
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }

    // Ignore browser utility requests
    if (path === "/favicon.ico" || path === "/robots.txt") {
      return new Response(null, { status: 204 });
    }

    // 5. Named Notepad Page ("/:slug")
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
  } catch {
    // Legacy plain-text fallback
  }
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

  // GET /api/admin/notes -> list all notes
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
        // Fallback for keys saved without metadata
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

  // POST /api/admin/notes/:id/rename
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

  // DELETE /api/admin/notes/:id
  if (parts.length === 1 && request.method === "DELETE") {
    await env.NOTES.delete(targetId);
    return Response.json({ ok: true, deleted: targetId });
  }

  // GET /api/admin/notes/:id (preview single note)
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
  const safeTitle = initialSlug ? `${initialSlug} — Cloudpad` : "New Note — Cloudpad";
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${safeTitle}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #ffffff;
      --surface: #f7f7f8;
      --surface-hover: #ececef;
      --text: #1c1c1e;
      --text-secondary: #6e6e73;
      --border: #e5e5ea;
      --accent: #f38020;
      --accent-soft: rgba(243, 128, 32, 0.12);
      --danger: #e5484d;
      --success: #2a9d5c;
      --toolbar-bg: #1c1c1e;
      --toolbar-text: #ffffff;
      --code-bg: #f4f4f6;
      --serif: "Charter", "Georgia", "Cambria", "Times New Roman", serif;
      --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #111113;
        --surface: #1a1a1d;
        --surface-hover: #26262a;
        --text: #f2f2f5;
        --text-secondary: #9a9aa3;
        --border: #2a2a2f;
        --toolbar-bg: #2a2a30;
        --code-bg: #1d1d21;
      }
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: var(--bg);
      color: var(--text);
      font-family: var(--sans);
      min-height: 100dvh;
      display: flex;
      flex-direction: column;
      -webkit-font-smoothing: antialiased;
    }

    /* Sticky Navbar */
    .navbar {
      position: sticky;
      top: 0;
      z-index: 40;
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 0.75rem;
      padding: 0.65rem 1.25rem;
      background: color-mix(in srgb, var(--bg) 88%, transparent);
      backdrop-filter: blur(12px);
      -webkit-backdrop-filter: blur(12px);
      border-bottom: 1px solid var(--border);
      flex-wrap: wrap;
    }
    .nav-left {
      display: flex;
      align-items: center;
      gap: 0.6rem;
      min-width: 0;
      flex: 1;
    }
    .brand {
      font-weight: 700;
      font-size: 0.95rem;
      color: var(--text);
      text-decoration: none;
      letter-spacing: -0.02em;
      display: inline-flex;
      align-items: center;
      gap: 0.4rem;
      flex-shrink: 0;
    }
    .brand-dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      background: var(--accent);
      display: inline-block;
    }

    /* Editable Name Pill */
    .name-pill {
      display: inline-flex;
      align-items: center;
      background: var(--surface);
      border: 1.5px solid var(--border);
      border-radius: 999px;
      padding: 0.25rem 0.65rem;
      transition: border-color 0.15s, box-shadow 0.15s;
      max-width: 260px;
      width: 100%;
    }
    .name-pill:focus-within {
      border-color: var(--accent);
      box-shadow: 0 0 0 3px var(--accent-soft);
    }
    .name-pill.needs-name {
      border-color: var(--accent);
    }
    .name-pill.error {
      border-color: var(--danger);
    }
    .pill-slash {
      color: var(--text-secondary);
      font-family: var(--mono);
      font-size: 0.85rem;
      margin-right: 0.15rem;
      user-select: none;
    }
    #slugInput {
      border: none;
      outline: none;
      background: transparent;
      color: var(--text);
      font-family: var(--mono);
      font-size: 0.85rem;
      width: 100%;
      min-width: 100px;
    }
    #slugInput::placeholder {
      color: var(--text-secondary);
      opacity: 0.85;
    }

    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.35rem;
      padding: 0.38rem 0.78rem;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      font-size: 0.82rem;
      font-weight: 500;
      cursor: pointer;
      text-decoration: none;
      transition: background 0.15s, border-color 0.15s, color 0.15s;
      white-space: nowrap;
    }
    .btn:hover { background: var(--surface-hover); }
    .btn-primary {
      background: var(--text);
      color: var(--bg);
      border-color: var(--text);
    }
    .btn-primary:hover { opacity: 0.88; background: var(--text); }
    .btn-copied {
      border-color: var(--success);
      color: var(--success);
    }

    .nav-right {
      display: flex;
      align-items: center;
      gap: 0.55rem;
      flex-wrap: wrap;
    }
    .status-badge {
      font-size: 0.78rem;
      color: var(--text-secondary);
      display: inline-flex;
      align-items: center;
      gap: 0.35rem;
      padding: 0 0.25rem;
    }
    .status-dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--text-secondary);
    }
    .status-badge.saved .status-dot { background: var(--success); }
    .status-badge.saving .status-dot { background: var(--accent); }
    .status-badge.warn .status-dot { background: var(--accent); }
    .status-badge.warn { color: var(--accent); font-weight: 500; }
    .status-badge.error .status-dot { background: var(--danger); }
    .status-badge.error { color: var(--danger); }

    /* Name Prompt Banner when unnamed */
    .unnamed-banner {
      background: var(--accent-soft);
      border-bottom: 1px solid color-mix(in srgb, var(--accent) 25%, transparent);
      color: var(--text);
      font-size: 0.84rem;
      text-align: center;
      padding: 0.5rem 1rem;
      display: none;
    }
    .unnamed-banner.visible { display: block; }
    .unnamed-banner strong { color: var(--accent); }

    /* Telegra.ph Editorial Canvas */
    main {
      width: 100%;
      max-width: 760px;
      margin: 0 auto;
      padding: 2.5rem 1.5rem 6rem;
      flex: 1;
      position: relative;
    }
    .article-title {
      width: 100%;
      border: none;
      outline: none;
      background: transparent;
      color: var(--text);
      font-family: var(--sans);
      font-size: clamp(1.9rem, 4vw, 2.35rem);
      font-weight: 700;
      line-height: 1.2;
      letter-spacing: -0.025em;
      resize: none;
      overflow: hidden;
      margin-bottom: 0.5rem;
    }
    .article-title::placeholder { color: var(--text-secondary); opacity: 0.45; }

    .article-meta-row {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      margin-bottom: 1.75rem;
      color: var(--text-secondary);
      font-size: 0.95rem;
    }
    .article-author {
      border: none;
      outline: none;
      background: transparent;
      color: var(--text-secondary);
      font-family: var(--sans);
      font-size: 0.95rem;
      min-width: 140px;
      flex: 1;
    }
    .article-author::placeholder { color: var(--text-secondary); opacity: 0.55; }
    .article-date {
      font-size: 0.85rem;
      color: var(--text-secondary);
      white-space: nowrap;
    }

    /* Rich Editor (Telegra.ph style) */
    .editor-wrapper {
      position: relative;
    }
    #editor {
      min-height: 55vh;
      outline: none;
      font-family: var(--serif);
      font-size: 1.125rem;
      line-height: 1.72;
      color: var(--text);
      word-wrap: break-word;
    }
    #editor.is-empty::before {
      content: attr(data-placeholder);
      color: var(--text-secondary);
      opacity: 0.48;
      pointer-events: none;
      position: absolute;
    }
    #editor p { margin-bottom: 1rem; }
    #editor h3 {
      font-family: var(--sans);
      font-size: 1.6rem;
      font-weight: 700;
      line-height: 1.3;
      margin: 1.75rem 0 0.7rem;
      letter-spacing: -0.02em;
    }
    #editor h4 {
      font-family: var(--sans);
      font-size: 1.25rem;
      font-weight: 600;
      line-height: 1.35;
      margin: 1.4rem 0 0.55rem;
    }
    #editor blockquote {
      border-left: 3px solid var(--text);
      margin: 1.25rem 0;
      padding: 0.25rem 0 0.25rem 1.1rem;
      font-style: italic;
      color: var(--text-secondary);
    }
    #editor blockquote.pullquote {
      border-left: none;
      text-align: center;
      font-size: 1.35rem;
      padding: 0.75rem 1.5rem;
      color: var(--text);
    }
    #editor a {
      color: inherit;
      text-decoration: underline;
      text-underline-offset: 3px;
      text-decoration-color: var(--accent);
    }
    #editor code {
      font-family: var(--mono);
      font-size: 0.88em;
      background: var(--code-bg);
      padding: 0.15em 0.38em;
      border-radius: 5px;
    }
    #editor pre {
      background: var(--code-bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 1rem 1.15rem;
      margin: 1.25rem 0;
      overflow-x: auto;
      font-family: var(--mono);
      font-size: 0.88rem;
      line-height: 1.55;
    }
    #editor pre code {
      background: transparent;
      padding: 0;
      font-size: inherit;
    }
    #editor ul, #editor ol {
      margin: 0.8rem 0 1.1rem 1.6rem;
    }
    #editor li { margin-bottom: 0.35rem; }
    #editor hr {
      border: none;
      text-align: center;
      margin: 2rem 0;
      height: 1.2rem;
    }
    #editor hr::after {
      content: "•  •  •";
      color: var(--text-secondary);
      letter-spacing: 0.45em;
      font-size: 0.9rem;
    }
    #editor figure {
      margin: 1.5rem 0;
      text-align: center;
    }
    #editor figure img {
      max-width: 100%;
      height: auto;
      border-radius: 8px;
      display: block;
      margin: 0 auto;
    }
    #editor figure .embed-box {
      position: relative;
      width: 100%;
      padding-bottom: 56.25%;
      height: 0;
      overflow: hidden;
      border-radius: 8px;
      background: var(--surface);
    }
    #editor figure .embed-box iframe {
      position: absolute;
      top: 0; left: 0;
      width: 100%; height: 100%;
      border: 0;
    }
    #editor figcaption {
      margin-top: 0.5rem;
      font-family: var(--sans);
      font-size: 0.85rem;
      color: var(--text-secondary);
      outline: none;
    }
    #editor figcaption:empty::before {
      content: "Caption (optional)";
      opacity: 0.55;
    }

    /* Preview Mode */
    body.preview-mode .article-title,
    body.preview-mode .article-author { pointer-events: none; }
    body.preview-mode .floating-toolbar,
    body.preview-mode .block-toolbar { display: none !important; }

    /* Telegra.ph Floating Selection Toolbar */
    .floating-toolbar {
      position: absolute;
      z-index: 60;
      display: none;
      align-items: center;
      gap: 0.15rem;
      background: var(--toolbar-bg);
      color: var(--toolbar-text);
      padding: 0.3rem 0.4rem;
      border-radius: 8px;
      box-shadow: 0 8px 24px rgba(0, 0, 0, 0.22);
      transform: translateX(-50%);
    }
    .floating-toolbar.visible { display: flex; }
    .floating-toolbar button {
      background: transparent;
      border: none;
      color: var(--toolbar-text);
      font-size: 0.88rem;
      font-weight: 600;
      min-width: 30px;
      height: 30px;
      padding: 0 0.45rem;
      border-radius: 5px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
    }
    .floating-toolbar button:hover { background: rgba(255, 255, 255, 0.14); }
    .floating-toolbar .sep {
      width: 1px;
      height: 18px;
      background: rgba(255, 255, 255, 0.2);
      margin: 0 0.2rem;
    }
    .link-input-wrap {
      display: none;
      align-items: center;
      gap: 0.3rem;
    }
    .link-input-wrap.visible { display: flex; }
    .link-input-wrap input {
      background: rgba(255, 255, 255, 0.12);
      border: none;
      outline: none;
      color: #fff;
      font-size: 0.82rem;
      padding: 0.3rem 0.55rem;
      border-radius: 5px;
      width: 210px;
    }

    /* Telegra.ph Inline Block Inserter Toolbar */
    .block-toolbar {
      display: flex;
      align-items: center;
      gap: 0.4rem;
      padding: 0.45rem 0;
      margin-bottom: 0.9rem;
      border-top: 1px solid var(--border);
      border-bottom: 1px solid var(--border);
      flex-wrap: wrap;
    }
    .block-btn {
      display: inline-flex;
      align-items: center;
      gap: 0.3rem;
      padding: 0.32rem 0.62rem;
      border-radius: 6px;
      border: none;
      background: transparent;
      color: var(--text-secondary);
      font-size: 0.8rem;
      font-weight: 500;
      cursor: pointer;
      transition: background 0.15s, color 0.15s;
    }
    .block-btn:hover {
      background: var(--surface);
      color: var(--text);
    }
    .block-toolbar .counts {
      margin-left: auto;
      font-size: 0.78rem;
      color: var(--text-secondary);
    }

    /* Simple Modal for Image / Embed */
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.45);
      z-index: 80;
      display: none;
      align-items: center;
      justify-content: center;
      padding: 1rem;
    }
    .modal-backdrop.visible { display: flex; }
    .modal {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 1.25rem;
      width: 100%;
      max-width: 420px;
      box-shadow: 0 20px 50px rgba(0, 0, 0, 0.25);
    }
    .modal h3 { font-size: 1rem; margin-bottom: 0.75rem; }
    .modal p { font-size: 0.85rem; color: var(--text-secondary); margin-bottom: 0.75rem; }
    .modal input[type="text"], .modal input[type="url"] {
      width: 100%;
      padding: 0.6rem 0.75rem;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      font-size: 0.9rem;
      outline: none;
      margin-bottom: 0.85rem;
    }
    .modal input:focus { border-color: var(--accent); }
    .modal-actions {
      display: flex;
      justify-content: flex-end;
      gap: 0.5rem;
    }

    /* Toast */
    .toast {
      position: fixed;
      bottom: 1.25rem;
      left: 50%;
      transform: translateX(-50%) translateY(20px);
      background: var(--toolbar-bg);
      color: #fff;
      font-size: 0.84rem;
      padding: 0.55rem 1rem;
      border-radius: 999px;
      opacity: 0;
      pointer-events: none;
      transition: opacity 0.2s, transform 0.2s;
      z-index: 90;
    }
    .toast.visible {
      opacity: 1;
      transform: translateX(-50%) translateY(0);
    }

    @media (max-width: 640px) {
      .navbar { padding: 0.55rem 0.85rem; }
      main { padding: 1.5rem 1rem 4rem; }
      .name-pill { max-width: 175px; }
      .counts { display: none; }
    }
  </style>
</head>
<body>
  <nav class="navbar">
    <div class="nav-left">
      <a href="/" class="brand" title="Start a new blank page">
        <span class="brand-dot"></span>Cloudpad
      </a>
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
      <button class="btn" id="copyBtn" type="button" title="Copy page URL">Copy URL</button>
    </div>

    <div class="nav-right">
      <span class="status-badge" id="statusBadge">
        <span class="status-dot"></span>
        <span id="statusText">Ready</span>
      </span>
      <button class="btn btn-primary" id="modeBtn" type="button">Preview</button>
      <a href="/" class="btn" title="New blank note">+ New</a>
      <a href="/admin" class="btn" title="Admin Dashboard">Admin</a>
    </div>
  </nav>

  <div class="unnamed-banner" id="unnamedBanner">
    <strong>Page not saved yet:</strong> Enter a page name in the top pill (e.g. <code>my-notes</code>) and press Enter to enable auto-save.
  </div>

  <main>
    <textarea id="titleInput" class="article-title" rows="1" placeholder="Title"></textarea>
    <div class="article-meta-row">
      <input type="text" id="authorInput" class="article-author" placeholder="Your name" />
      <span class="article-date" id="dateDisplay"></span>
    </div>

    <!-- Telegra.ph-inspired block inserter -->
    <div class="block-toolbar" id="blockToolbar">
      <button class="block-btn" type="button" data-insert="h3" title="Heading">H1</button>
      <button class="block-btn" type="button" data-insert="h4" title="Subheading">H2</button>
      <button class="block-btn" type="button" data-insert="quote" title="Blockquote">“ Quote</button>
      <button class="block-btn" type="button" data-insert="list" title="Bullet List">• List</button>
      <button class="block-btn" type="button" data-insert="code" title="Code Block">&lt;/&gt; Code</button>
      <button class="block-btn" type="button" data-insert="image" title="Insert Image">Photo</button>
      <button class="block-btn" type="button" data-insert="embed" title="Embed YouTube / Vimeo">Embed</button>
      <button class="block-btn" type="button" data-insert="hr" title="Divider">— Divider</button>
      <span class="counts" id="counts">0 words</span>
    </div>

    <div class="editor-wrapper">
      <!-- Floating Selection Toolbar (Telegra.ph style) -->
      <div class="floating-toolbar" id="floatingToolbar">
        <div id="formatButtons" style="display:flex;align-items:center;gap:0.15rem;">
          <button type="button" data-cmd="bold" title="Bold (Ctrl+B)"><b>B</b></button>
          <button type="button" data-cmd="italic" title="Italic (Ctrl+I)"><i>I</i></button>
          <button type="button" data-cmd="link" title="Add Link (Ctrl+K)">Link</button>
          <span class="sep"></span>
          <button type="button" data-cmd="h3" title="Large Heading">T</button>
          <button type="button" data-cmd="h4" title="Small Heading" style="font-size:0.76rem;">T</button>
          <button type="button" data-cmd="quote" title="Toggle Quote / Pullquote">“</button>
          <button type="button" data-cmd="inlineCode" title="Inline Code">&lt;/&gt;</button>
        </div>
        <div class="link-input-wrap" id="linkInputWrap">
          <input type="url" id="linkUrlInput" placeholder="https://example.com" />
          <button type="button" id="applyLinkBtn">✓</button>
          <button type="button" id="cancelLinkBtn">✕</button>
        </div>
      </div>

      <div
        id="editor"
        contenteditable="true"
        data-placeholder="Your story... (select text to format, paste images, or use toolbar above)"
      ></div>
    </div>
  </main>

  <input type="file" id="imageFileInput" accept="image/*" hidden />

  <!-- Modal for Image URL / Video Embed -->
  <div class="modal-backdrop" id="insertModal">
    <div class="modal">
      <h3 id="modalTitle">Insert Media</h3>
      <p id="modalDesc"></p>
      <input type="url" id="modalUrlInput" placeholder="https://..." />
      <div class="modal-actions">
        <button class="btn" type="button" id="modalUploadBtn" style="display:none;margin-right:auto;">Upload File</button>
        <button class="btn" type="button" id="modalCancelBtn">Cancel</button>
        <button class="btn btn-primary" type="button" id="modalConfirmBtn">Insert</button>
      </div>
    </div>
  </div>

  <div class="toast" id="toast"></div>

  <script>
    const INITIAL_SLUG = ${JSON.stringify(initialSlug)};
    const RESERVED = new Set(["admin", "api", "favicon.ico", "robots.txt"]);

    const slugInput = document.getElementById("slugInput");
    const namePill = document.getElementById("namePill");
    const copyBtn = document.getElementById("copyBtn");
    const statusBadge = document.getElementById("statusBadge");
    const statusText = document.getElementById("statusText");
    const unnamedBanner = document.getElementById("unnamedBanner");
    const modeBtn = document.getElementById("modeBtn");

    const titleInput = document.getElementById("titleInput");
    const authorInput = document.getElementById("authorInput");
    const dateDisplay = document.getElementById("dateDisplay");
    const editor = document.getElementById("editor");
    const countsEl = document.getElementById("counts");

    const floatingToolbar = document.getElementById("floatingToolbar");
    const formatButtons = document.getElementById("formatButtons");
    const linkInputWrap = document.getElementById("linkInputWrap");
    const linkUrlInput = document.getElementById("linkUrlInput");
    const applyLinkBtn = document.getElementById("applyLinkBtn");
    const cancelLinkBtn = document.getElementById("cancelLinkBtn");

    const imageFileInput = document.getElementById("imageFileInput");
    const insertModal = document.getElementById("insertModal");
    const modalTitle = document.getElementById("modalTitle");
    const modalDesc = document.getElementById("modalDesc");
    const modalUrlInput = document.getElementById("modalUrlInput");
    const modalUploadBtn = document.getElementById("modalUploadBtn");
    const modalCancelBtn = document.getElementById("modalCancelBtn");
    const modalConfirmBtn = document.getElementById("modalConfirmBtn");
    const toastEl = document.getElementById("toast");

    let currentSlug = INITIAL_SLUG;
    let hasSavedToServer = false;
    let isDirty = false;
    let saveTimer = null;
    let isPreview = false;
    let savedSelectionRange = null;
    let activeModalMode = null;

    function showToast(msg) {
      toastEl.textContent = msg;
      toastEl.classList.add("visible");
      clearTimeout(showToast._t);
      showToast._t = setTimeout(() => toastEl.classList.remove("visible"), 2400);
    }

    function setStatus(text, type = "") {
      statusText.textContent = text;
      statusBadge.className = "status-badge" + (type ? " " + type : "");
    }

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

    function updateEditorEmptyState() {
      const text = editor.innerText.trim();
      const hasMedia = editor.querySelector("img, iframe, hr, pre");
      editor.classList.toggle("is-empty", !text && !hasMedia);
      const words = text ? text.split(/\\s+/).length : 0;
      const mins = Math.max(1, Math.ceil(words / 200));
      countsEl.textContent = words ? \`\${words} words · \${mins} min read\` : "0 words";
    }

    function updateUnnamedUI() {
      const unnamed = !currentSlug;
      unnamedBanner.classList.toggle("visible", unnamed);
      namePill.classList.toggle("needs-name", unnamed);
      if (unnamed) {
        setStatus("Name page to save", "warn");
      }
      document.title = currentSlug
        ? \`\${titleInput.value.trim() || currentSlug} — Cloudpad\`
        : "New Note — Cloudpad";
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
        month: "short",
        day: "numeric",
        year: "numeric",
      });
    }

    async function loadNote(slug) {
      setStatus("Loading...", "saving");
      try {
        const res = await fetch("/api/notes/" + encodeURIComponent(slug));
        if (!res.ok) throw new Error("Failed to load");
        const data = await res.json();
        titleInput.value = data.title || "";
        authorInput.value = data.author || "";
        editor.innerHTML = data.content || "";
        hasSavedToServer = Boolean(data.exists);
        dateDisplay.textContent = data.updatedAt ? formatDate(data.updatedAt) : "";
        autoGrowTitle();
        updateEditorEmptyState();
        updateUnnamedUI();
        setStatus(data.exists ? "Saved" : "New page", data.exists ? "saved" : "");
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
      const serialized = JSON.stringify(payload);

      try {
        const res = await fetch("/api/notes/" + encodeURIComponent(currentSlug), {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: serialized,
        });
        if (!res.ok) throw new Error("Save failed");
        const data = await res.json();
        hasSavedToServer = true;
        isDirty = false;
        dateDisplay.textContent = formatDate(data.savedAt);
        setStatus("Saved", "saved");
      } catch {
        setStatus("Save failed", "error");
      }
    }

    function scheduleAutoSave() {
      isDirty = true;
      updateEditorEmptyState();
      if (!currentSlug) {
        updateUnnamedUI();
        return;
      }
      setStatus("Unsaved...", "saving");
      clearTimeout(saveTimer);
      saveTimer = setTimeout(saveNote, 900);
    }

    // Handle Editable Name Pill commit (define initial name OR rename existing note)
    async function commitSlugChange() {
      const candidate = cleanSlugInput(slugInput.value);
      slugInput.value = candidate;
      namePill.classList.remove("error");

      if (!candidate) {
        if (currentSlug) {
          slugInput.value = currentSlug;
        }
        return;
      }

      if (!isValidSlug(candidate)) {
        namePill.classList.add("error");
        showToast("Invalid or reserved page name.");
        slugInput.value = currentSlug;
        return;
      }

      if (candidate === currentSlug) return;

      // Case 1: Page was not named yet
      if (!currentSlug) {
        try {
          const check = await fetch("/api/notes/" + encodeURIComponent(candidate));
          const data = await check.json();
          if (data.exists) {
            if (!hasContent()) {
              currentSlug = candidate;
              history.replaceState(null, "", "/" + encodeURIComponent(candidate));
              await loadNote(candidate);
              showToast("Loaded existing page /" + candidate);
              return;
            } else {
              const overwrite = confirm(
                \`Page "/\${candidate}" already exists. Click OK to open it (discarding current draft), or Cancel to pick another name.\`
              );
              if (overwrite) {
                currentSlug = candidate;
                history.replaceState(null, "", "/" + encodeURIComponent(candidate));
                await loadNote(candidate);
              } else {
                slugInput.value = "";
                slugInput.focus();
              }
              return;
            }
          }
          currentSlug = candidate;
          history.replaceState(null, "", "/" + encodeURIComponent(candidate));
          updateUnnamedUI();
          await saveNote();
          showToast("Page created at /" + candidate);
        } catch {
          showToast("Could not verify page name.");
        }
        return;
      }

      // Case 2: Page already exists on server -> rename in KV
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
          if (isDirty) {
            await saveNote();
          } else {
            setStatus("Saved", "saved");
          }
          showToast("Renamed to /" + candidate);
        } catch {
          showToast("Rename failed");
          slugInput.value = currentSlug;
        }
      } else {
        currentSlug = candidate;
        history.replaceState(null, "", "/" + encodeURIComponent(candidate));
        updateUnnamedUI();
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
        showToast("Enter a page name first to get a shareable URL");
        slugInput.focus();
        return;
      }
      const shareUrl = window.location.origin + "/" + encodeURIComponent(currentSlug);
      try {
        await navigator.clipboard.writeText(shareUrl);
        copyBtn.textContent = "Copied ✓";
        copyBtn.classList.add("btn-copied");
        setTimeout(() => {
          copyBtn.textContent = "Copy URL";
          copyBtn.classList.remove("btn-copied");
        }, 1800);
      } catch {
        showToast(shareUrl);
      }
    });

    // Preview / Edit Toggle
    modeBtn.addEventListener("click", async () => {
      if (!isPreview && currentSlug && isDirty) {
        await saveNote();
      }
      isPreview = !isPreview;
      document.body.classList.toggle("preview-mode", isPreview);
      editor.contentEditable = isPreview ? "false" : "true";
      titleInput.readOnly = isPreview;
      authorInput.readOnly = isPreview;
      modeBtn.textContent = isPreview ? "Edit" : "Preview";
      hideFloatingToolbar();
    });

    // Inputs & Auto-save listeners
    titleInput.addEventListener("input", () => {
      autoGrowTitle();
      document.title = \`\${titleInput.value.trim() || currentSlug || "New Note"} — Cloudpad\`;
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
      handleMarkdownShortcuts();
      scheduleAutoSave();
    });

    // Markdown-like block shortcuts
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

    // Floating Selection Toolbar (Telegra.ph)
    function hideFloatingToolbar() {
      floatingToolbar.classList.remove("visible");
      linkInputWrap.classList.remove("visible");
      formatButtons.style.display = "flex";
    }

    function positionFloatingToolbar() {
      if (isPreview) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) {
        if (!linkInputWrap.classList.contains("visible")) hideFloatingToolbar();
        return;
      }
      const range = sel.getRangeAt(0);
      if (!editor.contains(range.commonAncestorContainer)) {
        hideFloatingToolbar();
        return;
      }
      const rect = range.getBoundingClientRect();
      const wrapRect = editor.parentElement.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) return;

      floatingToolbar.style.left = rect.left - wrapRect.left + rect.width / 2 + "px";
      floatingToolbar.style.top = rect.top - wrapRect.top - 46 + "px";
      floatingToolbar.classList.add("visible");
    }

    document.addEventListener("selectionchange", () => {
      setTimeout(positionFloatingToolbar, 10);
    });

    floatingToolbar.addEventListener("mousedown", (e) => {
      if (e.target.tagName !== "INPUT") e.preventDefault();
    });

    floatingToolbar.addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-cmd]");
      if (!btn) return;
      const cmd = btn.dataset.cmd;

      if (cmd === "bold") document.execCommand("bold");
      else if (cmd === "italic") document.execCommand("italic");
      else if (cmd === "h3") toggleBlock("h3");
      else if (cmd === "h4") toggleBlock("h4");
      else if (cmd === "quote") toggleQuoteStyle();
      else if (cmd === "inlineCode") wrapInlineCode();
      else if (cmd === "link") {
        const sel = window.getSelection();
        if (sel.rangeCount) savedSelectionRange = sel.getRangeAt(0).cloneRange();
        formatButtons.style.display = "none";
        linkInputWrap.classList.add("visible");
        linkUrlInput.value = "";
        linkUrlInput.focus();
        return;
      }
      scheduleAutoSave();
    });

    function toggleBlock(tag) {
      const current = document.queryCommandValue("formatBlock").toLowerCase();
      document.execCommand("formatBlock", false, current === tag ? "p" : tag);
    }

    function toggleQuoteStyle() {
      const sel = window.getSelection();
      const el = sel?.anchorNode?.parentElement?.closest("blockquote");
      if (el) {
        if (!el.classList.contains("pullquote")) {
          el.classList.add("pullquote");
        } else {
          el.classList.remove("pullquote");
          document.execCommand("formatBlock", false, "p");
        }
      } else {
        document.execCommand("formatBlock", false, "blockquote");
      }
    }

    function wrapInlineCode() {
      const sel = window.getSelection();
      if (!sel || !sel.rangeCount) return;
      const text = sel.toString();
      if (!text) return;
      const code = document.createElement("code");
      code.textContent = text;
      const range = sel.getRangeAt(0);
      range.deleteContents();
      range.insertNode(code);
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

    // Block Inserter Toolbar
    document.getElementById("blockToolbar").addEventListener("click", (e) => {
      const btn = e.target.closest("button[data-insert]");
      if (!btn || isPreview) return;
      const type = btn.dataset.insert;
      editor.focus();

      if (type === "h3") document.execCommand("formatBlock", false, "h3");
      else if (type === "h4") document.execCommand("formatBlock", false, "h4");
      else if (type === "quote") toggleQuoteStyle();
      else if (type === "list") document.execCommand("insertUnorderedList");
      else if (type === "code") {
        document.execCommand("insertHTML", false, "<pre><code>// code here</code></pre><p><br></p>");
      } else if (type === "hr") {
        document.execCommand("insertHTML", false, "<hr><p><br></p>");
      } else if (type === "image") {
        openMediaModal("image");
        return;
      } else if (type === "embed") {
        openMediaModal("embed");
        return;
      }
      scheduleAutoSave();
    });

    // Media / Embed Modal
    function openMediaModal(mode) {
      const sel = window.getSelection();
      if (sel && sel.rangeCount && editor.contains(sel.anchorNode)) {
        savedSelectionRange = sel.getRangeAt(0).cloneRange();
      } else {
        savedSelectionRange = null;
      }
      activeModalMode = mode;
      modalUrlInput.value = "";
      if (mode === "image") {
        modalTitle.textContent = "Insert Photo";
        modalDesc.textContent = "Paste an image URL or upload an image from your device.";
        modalUrlInput.placeholder = "https://example.com/photo.jpg";
        modalUploadBtn.style.display = "inline-flex";
      } else {
        modalTitle.textContent = "Embed Video";
        modalDesc.textContent = "Paste a YouTube or Vimeo link to embed it directly in your page.";
        modalUrlInput.placeholder = "https://www.youtube.com/watch?v=...";
        modalUploadBtn.style.display = "none";
      }
      insertModal.classList.add("visible");
      setTimeout(() => modalUrlInput.focus(), 40);
    }

    function closeMediaModal() {
      insertModal.classList.remove("visible");
      activeModalMode = null;
    }

    function insertHtmlAtCursor(html) {
      editor.focus();
      if (savedSelectionRange) {
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(savedSelectionRange);
      }
      document.execCommand("insertHTML", false, html);
      scheduleAutoSave();
    }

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

    function insertImageFigure(src) {
      const safeSrc = src.replace(/"/g, "&quot;");
      insertHtmlAtCursor(
        \`<figure><img src="\${safeSrc}" alt="" /><figcaption contenteditable="true"></figcaption></figure><p><br></p>\`
      );
    }

    modalConfirmBtn.addEventListener("click", () => {
      const url = modalUrlInput.value.trim();
      if (!url) return;
      if (activeModalMode === "image") {
        insertImageFigure(url);
        closeMediaModal();
      } else if (activeModalMode === "embed") {
        const embedSrc = parseEmbedUrl(url);
        if (!embedSrc) {
          showToast("Please enter a valid YouTube or Vimeo URL.");
          return;
        }
        insertHtmlAtCursor(
          \`<figure><div class="embed-box"><iframe src="\${embedSrc}" allowfullscreen></iframe></div><figcaption contenteditable="true"></figcaption></figure><p><br></p>\`
        );
        closeMediaModal();
      }
    });

    modalCancelBtn.addEventListener("click", closeMediaModal);
    insertModal.addEventListener("click", (e) => {
      if (e.target === insertModal) closeMediaModal();
    });
    modalUrlInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); modalConfirmBtn.click(); }
      if (e.key === "Escape") closeMediaModal();
    });

    // Local image upload & paste (compressed via Canvas to keep notes fast)
    modalUploadBtn.addEventListener("click", () => imageFileInput.click());
    imageFileInput.addEventListener("change", () => {
      const file = imageFileInput.files?.[0];
      if (!file) return;
      compressAndInsertImage(file);
      imageFileInput.value = "";
      closeMediaModal();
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
          const dataUrl = canvas.toDataURL("image/jpeg", 0.82);
          insertImageFigure(dataUrl);
        };
        img.src = reader.result;
      };
      reader.readAsDataURL(file);
    }

    // Keyboard shortcuts (Ctrl+S, Ctrl+K)
    window.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        if (!currentSlug) {
          showToast("Enter a page name in the navbar to save.");
          slugInput.focus();
        } else {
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

    // Save on tab hide if named & dirty
    window.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden" && currentSlug && isDirty) {
        clearTimeout(saveTimer);
        fetch("/api/notes/" + encodeURIComponent(currentSlug), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(getPayload()),
          keepalive: true,
        });
        isDirty = false;
      }
    });

    // Initialize
    slugInput.value = currentSlug;
    updateEditorEmptyState();
    updateUnnamedUI();
    if (currentSlug) {
      loadNote(currentSlug);
    } else {
      setTimeout(() => slugInput.focus(), 50);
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
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Admin — Cloudpad</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #ffffff;
      --surface: #f7f7f8;
      --surface-hover: #ececef;
      --text: #1c1c1e;
      --text-secondary: #6e6e73;
      --border: #e5e5ea;
      --accent: #f38020;
      --danger: #e5484d;
      --danger-soft: rgba(229, 72, 77, 0.12);
      --sans: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #111113;
        --surface: #1a1a1d;
        --surface-hover: #26262a;
        --text: #f2f2f5;
        --text-secondary: #9a9aa3;
        --border: #2a2a2f;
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
      padding: 0.75rem 1.5rem;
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
      display: inline-flex;
      align-items: center;
      gap: 0.45rem;
    }
    .brand-dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      background: var(--accent);
    }
    .btn {
      display: inline-flex;
      align-items: center;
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

    /* Login Card */
    .login-wrap {
      max-width: 380px;
      margin: 14vh auto;
      padding: 2rem;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
    }
    .login-wrap h1 { font-size: 1.25rem; margin-bottom: 0.35rem; }
    .login-wrap p { font-size: 0.88rem; color: var(--text-secondary); margin-bottom: 1.25rem; }
    .input {
      width: 100%;
      padding: 0.65rem 0.85rem;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--bg);
      color: var(--text);
      font-size: 0.92rem;
      outline: none;
      margin-bottom: 0.85rem;
    }
    .input:focus { border-color: var(--accent); }
    .error-msg {
      color: var(--danger);
      font-size: 0.84rem;
      margin-bottom: 0.85rem;
      display: none;
    }

    /* Dashboard */
    .dashboard {
      display: none;
      max-width: 1080px;
      margin: 0 auto;
      padding: 2rem 1.5rem 4rem;
    }
    .dash-header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 1rem;
      margin-bottom: 1.25rem;
    }
    .dash-header h1 { font-size: 1.45rem; letter-spacing: -0.02em; }
    .stats {
      font-size: 0.86rem;
      color: var(--text-secondary);
      margin-top: 0.2rem;
    }
    .controls {
      display: flex;
      gap: 0.6rem;
      align-items: center;
      flex-wrap: wrap;
    }
    .search-input {
      padding: 0.48rem 0.85rem;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: var(--text);
      font-size: 0.86rem;
      outline: none;
      min-width: 220px;
    }
    .search-input:focus { border-color: var(--accent); }

    .table-wrap {
      border: 1px solid var(--border);
      border-radius: 12px;
      overflow-x: auto;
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
      color: var(--text-secondary);
      font-size: 0.78rem;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      font-weight: 600;
    }
    tr:last-child td { border-bottom: none; }
    tr:hover td { background: color-mix(in srgb, var(--surface) 60%, transparent); }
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
      color: var(--text-secondary);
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
      white-space: nowrap;
    }
    .empty-state {
      text-align: center;
      padding: 3rem 1rem;
      color: var(--text-secondary);
    }

    /* Rename Modal */
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(0, 0, 0, 0.45);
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
      border-radius: 12px;
      padding: 1.25rem;
      width: 100%;
      max-width: 400px;
    }
    .modal h3 { font-size: 1rem; margin-bottom: 0.65rem; }
    .modal-actions { display: flex; justify-content: flex-end; gap: 0.5rem; }
  </style>
</head>
<body>
  <nav class="navbar">
    <a href="/" class="brand"><span class="brand-dot"></span>Cloudpad Admin</a>
    <div style="display:flex;gap:0.5rem;">
      <a href="/" class="btn">+ New Note</a>
      <button class="btn" id="logoutBtn" style="display:none;" type="button">Logout</button>
    </div>
  </nav>

  <!-- Login Form -->
  <div class="login-wrap" id="loginWrap">
    <h1>Admin Access</h1>
    <p>Enter the admin password to view, rename, or delete notepad pages.</p>
    <form id="loginForm">
      <input type="password" id="passwordInput" class="input" placeholder="Password" required autofocus />
      <div class="error-msg" id="loginError">Incorrect password. Please try again.</div>
      <button type="submit" class="btn btn-primary" style="width:100%;justify-content:center;">Unlock Dashboard</button>
    </form>
  </div>

  <!-- Admin Dashboard -->
  <div class="dashboard" id="dashboard">
    <div class="dash-header">
      <div>
        <h1>All Notepad Pages</h1>
        <div class="stats" id="statsText">Loading...</div>
      </div>
      <div class="controls">
        <input type="text" id="searchInput" class="search-input" placeholder="Search by name, title, author..." />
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

  <!-- Rename Modal -->
  <div class="modal-backdrop" id="renameModal">
    <div class="modal">
      <h3>Rename Page</h3>
      <p style="font-size:0.84rem;color:var(--text-secondary);margin-bottom:0.75rem;">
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
                n.author ? \` <span style="font-weight:400;color:var(--text-secondary);">· \${escapeHtml(n.author)}</span>\` : ""
              }</div>
              <div class="note-snippet">\${escapeHtml(n.snippet || "Empty note")}</div>
            </td>
            <td style="white-space:nowrap;color:var(--text-secondary);">\${formatDateTime(n.updatedAt)}</td>
            <td style="white-space:nowrap;color:var(--text-secondary);">\${formatBytes(n.size)}</td>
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
