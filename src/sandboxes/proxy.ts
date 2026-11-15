import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ConfigStore, ProjectRow } from "../store/config";

const execFileAsync = promisify(execFile);

/** `/home/opencode/workspace` — the fixed workspace path inside every sandbox. */
export const WORKSPACE_PATH = "/home/opencode/workspace";

/**
 * Wake-on-Visit Reverse Proxy & Idle Sandbox Manager.
 *
 * Supports three routing modes simultaneously (so no Cloudflare wildcard is required!):
 *   1. Single-hostname mode on `oc.jaggi.xyz` (and `derog-opencode.jaggi.xyz`):
 *      - `GET /s/<project>` sets cookie `warden_sandbox=<project>` and redirects to `/`
 *      - All subsequent requests on `/*` proxy to the active `warden_sandbox` cookie!
 *      - `GET /picker` (or `/` with no cookie) renders a fast Sandbox Switcher page.
 *   2. Flat subdomain mode (`oc-<project>.jaggi.xyz`).
 *   3. Nested subdomain mode (`<project>.oc.jaggi.xyz`).
 */

export function extractSandboxSlugFromHost(hostHeader: string | null | undefined): string | null {
  if (!hostHeader) return null;
  const host = hostHeader.split(":")[0].trim().toLowerCase();
  const nested = /^([a-z0-9][a-z0-9-]{0,48}[a-z0-9])\.oc\.jaggi\.xyz$/.exec(host);
  if (nested) return nested[1];
  const flat = /^oc-([a-z0-9][a-z0-9-]{0,48}[a-z0-9])\.jaggi\.xyz$/.exec(host);
  if (flat) return flat[1];
  return null;
}

export function extractSandboxCookie(cookieHeader: string | null | undefined): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === "warden_sandbox") {
      const val = rest.join("=").trim().toLowerCase();
      if (/^[a-z0-9][a-z0-9-]{0,48}[a-z0-9]$/.test(val)) {
        return val;
      }
    }
  }
  return null;
}

export async function runSandboxCtl(
  scriptPath: string,
  args: string[]
): Promise<{ ok: boolean; data?: Record<string, unknown>; error?: string }> {
  try {
    const { stdout } = await execFileAsync("python3", [scriptPath, ...args], { timeout: 60_000 });
    const parsed = JSON.parse(stdout.trim()) as Record<string, unknown>;
    return { ok: parsed.ok !== false, data: parsed };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/*
 * Project naming is handled host-side by `sandbox-ctl.py` (`init_opencode_project`),
 * which talks to OpenCode V2's `/api/project` API with the sandbox's service
 * credentials. The old V1 `/project/current` initializer that used to run here
 * is gone: V2's server API is an intentional breaking change.
 */

/**
 * External JS served at `/__warden-init.js` (permitted by OpenCode's `script-src 'self'` CSP).
 * Adds a floating Warden project-switcher pill to OpenCode V2's web UI and sets the
 * document title to the project name. (The V1 sidebar pre-seed/router hacks are gone —
 * V2's web UI is a different single-page app with its own state model.)
 */
export function renderWardenInitJs(project: ProjectRow): string {
  const slugJson = JSON.stringify(project.slug);
  const titleJson = JSON.stringify(`${project.displayName} · OpenCode`);

  return `(function(){
  try {
    var slug = ${slugJson};
    document.title = ${titleJson};
    window.addEventListener("DOMContentLoaded", function() {
      if (document.getElementById("warden-switcher-pill")) return;
      var pill = document.createElement("div");
      pill.id = "warden-switcher-pill";
      pill.style.cssText = "position:fixed;bottom:10px;right:12px;z-index:99999;background:#161b22ee;border:1px solid #30363d;color:#e6edf3;padding:4px 10px;border-radius:999px;font:12px/1.4 -apple-system, BlinkMacSystemFont, sans-serif;display:flex;gap:8px;align-items:center;box-shadow:0 2px 8px rgba(0,0,0,0.4)";
      var label = document.createElement("span");
      label.textContent = "🛡️ " + slug;
      label.style.fontWeight = "600";
      var link = document.createElement("a");
      link.href = "https://oc.jaggi.xyz/picker";
      link.textContent = "Switch Project";
      link.style.cssText = "color:#58a6ff;text-decoration:none";
      pill.appendChild(label);
      pill.appendChild(link);
      document.body.appendChild(pill);
    });
  } catch (e) {}
})();\n`;
}

/*
 * The OpenCode SPA ships a Workbox service worker (precache +
 * createHandlerBoundToURL -> navigations are served from cache). That is the
 * "zombie tab" root cause behind an edge like Cloudflare Access: a cached shell
 * keeps booting while every API call dies at the edge, and HTML-injected hooks
 * would never load either. The proxy therefore answers /sw.js with this inert
 * replacement (same approach as oc-auth-bridge.py in home-control-server-config,
 * which solved the identical problem for oc-server.jaggi.xyz on 2026-11-15): it
 * drops the old precache on activate and never intercepts fetches, so from then
 * on every request goes to the network and injected scripts stay fresh.
 */
export const SW_PATH = "/sw.js";
export const SW_NEUTRAL_JS = `/* warden sandbox proxy: neutralized service worker (replaces OpenCode's Workbox SW). */
self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("activate", function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.map(function (k) { return caches.delete(k); }));
  }));
});
`;

/*
 * CF Access session recovery hook (injected into HTML as <script src>, which
 * OpenCode's `script-src 'self'` CSP permits). When the CF Access session dies,
 * same-origin fetches are 302-redirected to the Access login page and the SPA
 * spins forever on a dead event stream. The wrapper probes failing same-origin
 * fetches with redirect:'manual' - an opaque redirect means the edge bounced us -
 * and bounces the top-level navigation through the login once, then falls back
 * to a click-to-login banner. Ported 1:1 from oc-auth-bridge.py (substring
 * check instead of the regex literal keeps this template escape-free).
 */
export const RECOVERY_PATH = "/_cf-access-recovery.js";
export const RECOVERY_JS = `/* warden sandbox proxy: CF Access session recovery for the OpenCode SPA. */
(function () {
  if (window.__cfAccessRecovery) return;
  window.__cfAccessRecovery = true;
  var LOGIN_URL = "cloudflareaccess.com/cdn-cgi/access/login";
  var lastProbe = 0;
  var raw = window.fetch;
  function navigate() {
    var key = "__cf_access_recovery_nav";
    try {
      if (sessionStorage.getItem(key)) { banner(); return; }
      sessionStorage.setItem(key, String(Date.now()));
    } catch (e) {}
    location.replace(location.pathname + "?_cfrecovery=" + Date.now());
  }
  function banner() {
    if (document.getElementById("__cf_access_banner")) return;
    var el = document.createElement("div");
    el.id = "__cf_access_banner";
    el.textContent = "CF Access-Session abgelaufen \u2014 hier klicken, um dich erneut anzumelden";
    el.style.cssText = "position:fixed;top:0;left:0;right:0;z-index:2147483647;" +
      "background:#b91c1c;color:#fff;font:14px/1.5 sans-serif;padding:10px 16px;" +
      "cursor:pointer;text-align:center";
    el.onclick = function () {
      try { sessionStorage.removeItem("__cf_access_recovery_nav"); } catch (e) {}
      location.replace(location.pathname + "?_cfrecovery=" + Date.now());
    };
    (document.body || document.documentElement).appendChild(el);
  }
  function probe(url) {
    var now = Date.now();
    if (now - lastProbe < 5000) return;
    lastProbe = now;
    try {
      raw(url, { redirect: "manual" }).then(function (r) {
        if (r && r.type === "opaqueredirect") navigate();
      }).catch(function () {});
    } catch (e) {}
  }
  window.fetch = function (input, init) {
    return raw.apply(this, arguments).catch(function (err) {
      try {
        var u = typeof input === "string" ? input : (input && input.url) || "";
        if (u.charAt(0) === "/" || u.indexOf(location.origin) === 0) probe(u);
      } catch (e) {}
      throw err;
    });
  };
  var XO = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (m, u) {
    this.__cfUrl = u;
    return XO.apply(this, arguments);
  };
  var XS = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () {
    try {
      this.addEventListener("loadend", function () {
        if (this.responseURL && this.responseURL.indexOf(LOGIN_URL) !== -1) navigate();
      });
    } catch (e) {}
    return XS.apply(this, arguments);
  };
})();
`;

export function renderSandboxPickerHtml(projects: ProjectRow[], activeSlug: string | null): string {
  const cards = projects
    .map(
      (p) => `
      <div class="entry">
        <a class="card" href="/s/${p.slug}">
          <div class="row">
            <strong>${p.displayName}</strong>
            <span class="badge ${p.status === "running" ? "running" : ""}">${p.status}</span>
          </div>
          <div class="meta"><code>jaggr2/${p.slug}</code> · branch <code>${p.branch}</code> · ${p.lifecycleMode}</div>
        </a>
        <a class="pair" href="/s/${p.slug}?pair=1" title="Mint a fresh login session (use when the web UI shows &quot;Connect to a server&quot;)">Sign in</a>
      </div>`
    )
    .join("\n");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>OpenCode Sandboxes · oc.jaggi.xyz</title>
  <style>
    :root { color-scheme: dark; }
    body {
      margin: 0; min-height: 100vh; padding: 2.5rem 1.5rem;
      background: #0d1117; color: #e6edf3;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      display: flex; flex-direction: column; align-items: center;
    }
    .wrap { width: 100%; max-width: 680px; }
    h1 { font-size: 1.5rem; margin: 0 0 0.3rem; }
    p.sub { color: #8b949e; margin: 0 0 1.5rem; font-size: 0.92rem; }
    .grid { display: flex; flex-direction: column; gap: 0.75rem; }
    .entry { display: flex; gap: 0.75rem; align-items: stretch; }
    .entry .card { flex: 1; }
    a.pair {
      display: flex; align-items: center; padding: 0 1.1rem; text-decoration: none;
      color: #58a6ff; background: #161b22; border: 1px solid #30363d; border-radius: 12px;
      font-size: 0.85rem; white-space: nowrap; transition: border-color 0.15s;
    }
    a.pair:hover { border-color: #58a6ff; }
    a.card {
      display: block; text-decoration: none; color: inherit;
      background: #161b22; border: 1px solid #30363d; border-radius: 12px;
      padding: 1rem 1.25rem; transition: border-color 0.15s, transform 0.12s;
    }
    a.card:hover { border-color: #58a6ff; transform: translateY(-2px); }
    .row { display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.35rem; }
    .meta { color: #8b949e; font-size: 0.82rem; }
    .badge {
      padding: 2px 8px; border-radius: 10px; font-size: 0.72rem;
      background: #30363d; color: #c9d1d9; text-transform: uppercase;
    }
    .badge.running { background: #1f6feb33; color: #58a6ff; border: 1px solid #1f6feb; }
    .footer { margin-top: 1.75rem; font-size: 0.85rem; color: #8b949e; }
    .footer a { color: #58a6ff; text-decoration: none; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>🛡️ OpenCode Project Sandboxes</h1>
    <p class="sub">Select a project to open its pre-configured workspace on <code>oc.jaggi.xyz</code>${activeSlug ? ` (current: <code>${activeSlug}</code>)` : ""}.</p>
    <div class="grid">${cards}</div>
    <div class="footer">
      Manage budgets, MCP policies &amp; provision new repos in <a href="https://warden.jaggi.xyz/sandboxes">Warden Control Plane ↗</a>
    </div>
  </div>
</body>
</html>`;
}

export function renderWakeSplashHtml(project: ProjectRow): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="refresh" content="2">
  <title>Waking ${project.displayName} · Warden Sandbox</title>
  <style>
    :root { color-scheme: dark; }
    body {
      margin: 0; min-height: 100vh; display: flex; flex-direction: column;
      align-items: center; justify-content: center;
      background: #0d1117; color: #e6edf3;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    }
    .card {
      background: #161b22; border: 1px solid #30363d; border-radius: 14px;
      padding: 2rem 2.5rem; text-align: center; max-width: 440px;
    }
    .spinner {
      width: 36px; height: 36px; margin: 0 auto 1.2rem;
      border: 3px solid #30363d; border-top-color: #58a6ff;
      border-radius: 50%; animation: spin 0.9s linear infinite;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    h1 { font-size: 1.2rem; margin: 0 0 0.5rem; }
    p { color: #8b949e; font-size: 0.9rem; margin: 0.3rem 0; }
    code { color: #58a6ff; }
    a { color: #58a6ff; font-size: 0.8rem; }
  </style>
</head>
<body>
  <div class="card">
    <div class="spinner"></div>
    <h1>Waking up <code>${project.slug}</code> sandbox…</h1>
    <p>Incus is starting <code>oc-${project.slug}</code>. This page will connect automatically in ~2 seconds.</p>
    <p style="margin-top:1rem"><a href="/picker">Switch project</a></p>
  </div>
</body>
</html>`;
}

export async function handleSandboxReverseProxy(
  request: Request,
  slug: string,
  configStore: ConfigStore,
  sandboxCtlScript: string
): Promise<Response> {
  const project = configStore.getProject(slug);
  if (!project) {
    return new Response(
      `Sandbox '${slug}' is not registered in Warden. Provision it at https://warden.jaggi.xyz/sandboxes`,
      { status: 404 }
    );
  }

  const reqUrl = new URL(request.url);
  if (reqUrl.pathname === "/__warden-init.js") {
    return new Response(renderWardenInitJs(project), {
      status: 200,
      headers: {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }
  // Never proxy these to the upstream: the neutral SW replaces OpenCode's
  // Workbox SW (zombie-tab fix), the recovery hook re-logins dead CF Access
  // sessions. Both are described in the block comments above.
  if (reqUrl.pathname === SW_PATH) {
    return new Response(SW_NEUTRAL_JS, {
      status: 200,
      headers: {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }
  if (reqUrl.pathname === RECOVERY_PATH) {
    return new Response(RECOVERY_JS, {
      status: 200,
      headers: {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  configStore.touchProjectActivity(slug, "running");

  const upstreamOrigin =
    configStore.getSetting(`sandbox.${slug}.upstreamUrl`) ?? `http://oc-${slug}.warden.internal:4096`;
  const targetUrl = `${upstreamOrigin.replace(/\/$/, "")}${reqUrl.pathname}${reqUrl.search}`;

  // Use a 2.5s timeout ONLY for establishing the connection / receiving response headers
  // so long-lived SSE streams (/global/event, /event) stay connected indefinitely!
  const controller = new AbortController();
  const connectTimer = setTimeout(() => controller.abort(), 2500);

  try {
    const forwardHeaders = new Headers(request.headers);
    forwardHeaders.set("accept-encoding", "identity");
    // The browser talks to this proxy same-origin, so its requests carry
    // `Origin`/`Referer`/`Sec-Fetch-*` for the PUBLIC host (e.g.
    // https://oc-server.jaggi.xyz). OpenCode enforces same-origin strictly on
    // its API: any request whose Origin does not match the upstream URL it is
    // reached at is rejected with 401 — every web-UI mutation dies that way,
    // while GETs (no Origin) keep working. fetch() below rewrites `Host` to the
    // upstream URL anyway, so these browser-hop headers are meaningless
    // upstream. Drop them so proxied requests look like plain same-origin API
    // calls; CSRF stays covered by the OpenCode session cookie (SameSite=Lax,
    // HttpOnly) and this gateway's own edge auth.
    for (const h of ["origin", "referer", "sec-fetch-site", "sec-fetch-mode", "sec-fetch-dest", "sec-fetch-user"]) {
      forwardHeaders.delete(h);
    }

    const res = await fetch(targetUrl, {
      method: request.method,
      headers: forwardHeaders,
      body: request.method !== "GET" && request.method !== "HEAD" ? request.body : undefined,
      duplex: "half",
      // Forward redirects (e.g. OpenCode V2's pair-redeem 302 + Set-Cookie) to the
      // browser instead of following them here — following would drop the session cookie.
      redirect: "manual",
      signal: controller.signal,
    } as RequestInit);
    clearTimeout(connectTimer);

    // Always strip content-encoding and content-length because Node's fetch (undici)
    // transparently decompresses gzip/br response streams while leaving the original headers intact.
    const outHeaders = new Headers(res.headers);
    outHeaders.delete("content-length");
    outHeaders.delete("content-encoding");

    const contentType = res.headers.get("content-type") ?? "";
    if (request.method === "GET" && contentType.includes("text/html")) {
      const html = await res.text();
      const injected = html.replace(
        "<script type=\"module\"",
        `<script src="/__warden-init.js"></script><script src="${RECOVERY_PATH}"></script><script type="module"`
      );
      return new Response(injected, { status: res.status, headers: outHeaders });
    }

    return new Response(res.body, { status: res.status, headers: outHeaders });
  } catch {
    clearTimeout(connectTimer);
    void runSandboxCtl(sandboxCtlScript, ["start", slug]);
    return new Response(renderWakeSplashHtml(project), {
      status: 200,
      headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
}

/** Stops any `auto-stop` sandboxes whose `last_active_at` is older than `idle_timeout_minutes`. */
export async function sweepIdleSandboxes(
  configStore: ConfigStore,
  sandboxCtlScript: string,
  nowMs = Date.now()
): Promise<string[]> {
  const stopped: string[] = [];
  for (const proj of configStore.listProjects()) {
    if (proj.lifecycleMode !== "auto-stop" || proj.status !== "running") {
      continue;
    }
    const lastMs = proj.lastActiveAt ? Date.parse(proj.lastActiveAt) : 0;
    const timeoutMs = Math.max(5, proj.idleTimeoutMinutes) * 60_000;
    if (lastMs > 0 && nowMs - lastMs > timeoutMs) {
      await runSandboxCtl(sandboxCtlScript, ["stop", proj.slug]);
      configStore.upsertProject({ ...proj, status: "stopped" });
      stopped.push(proj.slug);
    }
  }
  return stopped;
}
