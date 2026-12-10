export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    // API Route: GET / POST / PUT /api/notes/:id
    if (path.startsWith("/api/notes/")) {
      const rawId = path.slice("/api/notes/".length);
      const noteId = sanitizeId(rawId);

      if (!noteId) {
        return new Response("Invalid note ID", { status: 400 });
      }

      if (request.method === "GET") {
        const content = (await env.NOTES.get(noteId)) ?? "";
        return Response.json({ id: noteId, content });
      }

      if (request.method === "POST" || request.method === "PUT") {
        const content = await request.text();
        await env.NOTES.put(noteId, content);
        return Response.json({ ok: true, savedAt: Date.now() });
      }

      return new Response("Method Not Allowed", { status: 405 });
    }

    // Redirect root "/" to "/default"
    if (path === "/") {
      return Response.redirect(new URL("/default", url.origin), 302);
    }

    // Serve Notepad UI for any other path (e.g., /shopping-list)
    const noteId = sanitizeId(path.slice(1));
    if (!noteId) {
      return new Response("Use letters, numbers, hyphens, or underscores in the URL.", {
        status: 400,
      });
    }

    return new Response(renderHTML(noteId), {
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  },
};

function sanitizeId(id) {
  const cleaned = decodeURIComponent(id).trim();
  return /^[a-zA-Z0-9_-]{1,64}$/.test(cleaned) ? cleaned : null;
}

function renderHTML(noteId) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Notepad — ${noteId}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #ffffff;
      --surface: #f4f4f5;
      --text: #18181b;
      --muted: #71717a;
      --border: #e4e4e7;
      --accent: #f38020;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #09090b;
        --surface: #18181b;
        --text: #fafafa;
        --muted: #a1a1aa;
        --border: #27272a;
      }
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: system-ui, -apple-system, sans-serif;
      background: var(--bg);
      color: var(--text);
      height: 100dvh;
      display: flex;
      flex-direction: column;
    }
    header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 0.75rem 1.25rem;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      font-size: 0.9rem;
    }
    .title { font-weight: 600; display: flex; align-items: center; gap: 0.5rem; }
    .badge {
      background: var(--border);
      padding: 0.15rem 0.5rem;
      border-radius: 6px;
      font-family: ui-monospace, monospace;
      font-size: 0.85rem;
    }
    .meta { display: flex; align-items: center; gap: 1rem; color: var(--muted); }
    #status { font-weight: 500; }
    #status.saving { color: var(--accent); }
    #status.error { color: #ef4444; }
    textarea {
      flex: 1;
      width: 100%;
      padding: 1.5rem;
      border: none;
      outline: none;
      resize: none;
      background: transparent;
      color: var(--text);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 1rem;
      line-height: 1.6;
    }
  </style>
</head>
<body>
  <header>
    <div class="title">
      Cloud Notepad <span class="badge">/${noteId}</span>
    </div>
    <div class="meta">
      <span id="counts">0 chars</span>
      <span id="status">Loading...</span>
    </div>
  </header>
  <textarea id="editor" placeholder="Start typing... changes save automatically." disabled></textarea>

  <script>
    const noteId = ${JSON.stringify(noteId)};
    const apiUrl = "/api/notes/" + encodeURIComponent(noteId);
    const editor = document.getElementById("editor");
    const statusEl = document.getElementById("status");
    const countsEl = document.getElementById("counts");

    let saveTimer = null;
    let isDirty = false;

    function setStatus(text, className = "") {
      statusEl.textContent = text;
      statusEl.className = className;
    }

    function updateCounts() {
      const len = editor.value.length;
      const words = editor.value.trim() ? editor.value.trim().split(/\s+/).length : 0;
      countsEl.textContent = \`\${words} words · \${len} chars\`;
    }

    async function loadNote() {
      try {
        const res = await fetch(apiUrl);
        if (!res.ok) throw new Error("Load failed");
        const data = await res.json();
        editor.value = data.content || "";
        editor.disabled = false;
        editor.focus();
        updateCounts();
        setStatus("Saved");
      } catch {
        setStatus("Error loading", "error");
      }
    }

    async function saveNote() {
      if (!isDirty) return;
      clearTimeout(saveTimer);
      setStatus("Saving...", "saving");
      const payload = editor.value;

      try {
        const res = await fetch(apiUrl, {
          method: "PUT",
          body: payload,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
        if (!res.ok) throw new Error("Save failed");
        if (editor.value === payload) {
          isDirty = false;
          setStatus("Saved");
        }
      } catch {
        setStatus("Save failed", "error");
      }
    }

    editor.addEventListener("input", () => {
      isDirty = true;
      updateCounts();
      setStatus("Unsaved...");
      clearTimeout(saveTimer);
      saveTimer = setTimeout(saveNote, 1000);
    });

    // Save with Ctrl+S / Cmd+S
    window.addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        saveNote();
      }
    });

    // Best-effort save when closing or switching tabs
    window.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden" && isDirty) {
        clearTimeout(saveTimer);
        fetch(apiUrl, {
          method: "POST",
          body: editor.value,
          keepalive: true,
        });
        isDirty = false;
      }
    });

    loadNote();
  </script>
</body>
</html>`;
}
