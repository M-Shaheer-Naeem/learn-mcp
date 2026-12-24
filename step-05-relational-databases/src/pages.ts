function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function layout(title: string, body: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)} — Stockroom</title>
  <style>
    :root { color-scheme: light dark; font-family: system-ui, -apple-system, sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #0f172a; color: #e2e8f0; padding: 16px; }
    .card { width: 100%; max-width: 420px; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; box-shadow: 0 20px 50px rgba(0,0,0,.35); }
    h1 { margin: 0 0 8px; font-size: 1.35rem; }
    p { margin: 0 0 18px; color: #94a3b8; font-size: 0.92rem; line-height: 1.45; }
    label { display: block; font-size: 0.85rem; margin: 12px 0 4px; color: #cbd5e1; }
    input { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px; border: 1px solid #475569; background: #0f172a; color: #f8fafc; font-size: 0.95rem; }
    button { width: 100%; margin-top: 16px; padding: 11px 14px; border: 0; border-radius: 8px; background: #3b82f6; color: white; font-weight: 600; font-size: 0.95rem; cursor: pointer; }
    button.secondary { background: #334155; color: #e2e8f0; }
    .row { display: flex; gap: 10px; }
    .tabs { display: flex; gap: 8px; margin-bottom: 12px; }
    .tabs button { margin-top: 0; background: #334155; font-size: 0.85rem; padding: 8px; }
    .tabs button.active { background: #3b82f6; }
    .error { margin-top: 12px; padding: 10px; border-radius: 8px; background: rgba(239,68,68,.15); color: #fca5a5; font-size: 0.86rem; display: none; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; background: #334155; color: #e2e8f0; font-size: 0.8rem; margin-right: 4px; }
  </style>
</head>
<body>
  <main class="card">${body}</main>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
}

export function renderSignInPage(): Response {
  return layout(
    "Sign in",
    `<h1>Stockroom Sales</h1>
     <p>Sign in or create an account to connect Claude or ChatGPT to your company's sales database. First sign-in creates a personal workspace.</p>
     <div class="tabs">
       <button id="tab-signin" class="active" type="button">Sign in</button>
       <button id="tab-signup" type="button">Create account</button>
     </div>
     <form id="auth-form">
       <div id="name-wrap" style="display:none">
         <label for="name">Full name</label>
         <input id="name" name="name" autocomplete="name" placeholder="Shaheer" />
       </div>
       <label for="email">Email</label>
       <input id="email" name="email" type="email" required autocomplete="email" placeholder="you@company.com" />
       <label for="password">Password</label>
       <input id="password" name="password" type="password" required minlength="8" autocomplete="current-password" placeholder="At least 8 characters" />
       <button id="submit-btn" type="submit">Sign in</button>
       <div id="err" class="error"></div>
     </form>
     <script>
       let mode = "signin";
       const tabIn = document.getElementById("tab-signin");
       const tabUp = document.getElementById("tab-signup");
       const nameWrap = document.getElementById("name-wrap");
       const submitBtn = document.getElementById("submit-btn");
       const err = document.getElementById("err");
       const setMode = (m) => {
         mode = m;
         tabIn.classList.toggle("active", m === "signin");
         tabUp.classList.toggle("active", m === "signup");
         nameWrap.style.display = m === "signup" ? "block" : "none";
         submitBtn.textContent = m === "signup" ? "Create account & continue" : "Sign in";
         err.style.display = "none";
       };
       tabIn.onclick = () => setMode("signin");
       tabUp.onclick = () => setMode("signup");

       document.getElementById("auth-form").onsubmit = async (e) => {
         e.preventDefault();
         err.style.display = "none";
         submitBtn.disabled = true;
         try {
           const email = document.getElementById("email").value.trim();
           const password = document.getElementById("password").value;
           const name = document.getElementById("name").value.trim() || email.split("@")[0];
           const endpoint = mode === "signup" ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email";
           const payload = mode === "signup" ? { name, email, password } : { email, password };
           const res = await fetch(endpoint, {
             method: "POST",
             headers: { "content-type": "application/json" },
             body: JSON.stringify(payload),
             credentials: "include",
           });
           if (!res.ok) {
             const data = await res.json().catch(() => ({}));
             throw new Error(data.message || "Authentication failed (" + res.status + ").");
           }
           // Resume the Better Auth OAuth authorization request using the original query string.
           const params = new URLSearchParams(window.location.search);
           if (params.has("response_type") || params.has("client_id")) {
             window.location.href = "/api/auth/oauth2/authorize?" + params.toString();
           } else {
             const next = params.get("callbackURL") || "/";
             window.location.href = next.startsWith("/") ? next : "/";
           }
         } catch (ex) {
           err.textContent = ex.message || String(ex);
           err.style.display = "block";
           submitBtn.disabled = false;
         }
       };
     </script>`,
  );
}

export function renderConsentPage(searchParams: URLSearchParams): Response {
  const scopeRaw = searchParams.get("scope") ?? "openid profile email offline_access";
  const scopes = scopeRaw
    .split(/\s+/)
    .filter(Boolean)
    .map((s) => `<span class="badge">${escapeHtml(s)}</span>`)
    .join(" ");

  return layout(
    "Authorize access",
    `<h1>Allow access to Stockroom Sales?</h1>
     <p>An AI client is requesting read-only access to your company's normalized sales database.</p>
     <p>Requested permissions:<br />${scopes}</p>
     <div class="row">
       <button id="deny" class="secondary" type="button">Deny</button>
       <button id="allow" type="button">Allow</button>
     </div>
     <div id="err" class="error"></div>
     <script>
       const err = document.getElementById("err");
       const submit = async (accept) => {
         err.style.display = "none";
         const params = new URLSearchParams(window.location.search);
         const oauth_query = params.toString();
         const res = await fetch("/api/auth/oauth2/consent", {
           method: "POST",
           headers: { "content-type": "application/json" },
           credentials: "include",
           body: JSON.stringify({ accept, oauth_query }),
         });
         const data = await res.json().catch(() => ({}));
         if (!res.ok) {
           err.textContent = data.message || "Could not complete consent (" + res.status + ").";
           err.style.display = "block";
           return;
         }
         if (data.url) {
           window.location.href = data.url;
         }
       };
       document.getElementById("allow").onclick = () => submit(true);
       document.getElementById("deny").onclick = () => submit(false);
     </script>`,
  );
}

export function renderHomePage(origin: string): Response {
  return layout(
    "Remote MCP Server",
    `<h1>Stockroom Sales (Step 05)</h1>
     <p>This MCP server is protected by OAuth 2.1 (Better Auth + D1) and backed by Neon Postgres. Add the URL below as a custom connector in Claude or ChatGPT to sign in.</p>
     <p><code>${escapeHtml(origin)}/mcp</code></p>
     <p><a href="/sign-in" style="color:#60a5fa">Sign in / Create account →</a></p>`,
  );
}
