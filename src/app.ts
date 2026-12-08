import { Hono } from "hono";
import type Database from "better-sqlite3";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { serveStatic } from "@hono/node-server/serve-static";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { loadConfig, type GatewayConfig } from "./config";
import { openDatabase } from "./db/connection";
import { buildDeps, buildMcpServer } from "./mcp";
import { authenticateMcp } from "./auth/middleware";
import { normalizeAddr } from "./auth/peer";
import { getConnInfo } from "@hono/node-server/conninfo";
import { authServerMetadata, bearerChallenge, protectedResourceMetadata } from "./auth/metadata";
import { registerApi } from "./api";
import { bootstrap } from "./bootstrap";
import { type HermesBridge } from "./hermes/bridge";
import { HomeAssistantNotifier } from "./notify/homeassistant";
import { ConfigStore } from "./store/config";
import { SecretBox } from "./secrets";
import { handleLlmProxy } from "./llm/proxy";
import { handleAwsCredsBroker, handleGitCredsBroker } from "./brokers/credentials";
import { handleSshCredsBroker, resolveSshCaPath } from "./brokers/ssh";
import {
  extractSandboxCookie,
  extractSandboxSlugFromHost,
  handleSandboxReverseProxy,
  renderSandboxPickerHtml,
  sweepIdleSandboxes,
} from "./sandboxes/proxy";

export interface AppRuntime {
  config: GatewayConfig;
  db: Database.Database;
  hermes: HermesBridge;
}

const WEB_ROOT = join(process.cwd(), "web", "dist", "web", "browser");

/** True when the browser already carries an OpenCode web-session cookie (any port variant). */
function hasOpenCodeSession(cookieHeader: string | undefined): boolean {
  return /(?:^|;\s*)opencode_session/.test(cookieHeader ?? "");
}

/**
 * Mints a one-time pair code from a project's OpenCode API (Basic auth with the
 * `OPENCODE_SERVER_PASSWORD` that sandbox-ctl syncs into `sandbox.<slug>.uiPassword`).
 * Returns null when the upstream is unconfigured or unreachable.
 */
async function mintPairCode(configStore: ConfigStore, slug: string): Promise<string | null> {
  const upstream = configStore.getSetting(`sandbox.${slug}.upstreamUrl`);
  const uiPassword = configStore.getSetting(`sandbox.${slug}.uiPassword`);
  if (!upstream || !uiPassword) return null;
  try {
    const res = await fetch(`${upstream.replace(/\/$/, "")}/api/pair`, {
      method: "POST",
      headers: { Authorization: `Basic ${Buffer.from(`opencode:${uiPassword}`).toString("base64")}` },
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { code?: unknown };
    return typeof body.code === "string" && body.code.length > 0 ? body.code : null;
  } catch {
    return null;
  }
}

export function createApp(env: Record<string, string | undefined>): Hono {
  const config = loadConfig(env);
  const db = openDatabase(config.dbPath);
  bootstrap(config, db);

  const configStore = new ConfigStore(db);
  const secrets = new SecretBox(config.masterKey);
  const baseDeps = buildDeps(config, db, "system", []);
  const notifier = new HomeAssistantNotifier({
    hassUrl: config.hassUrl ?? configStore.getSetting("hass.url"),
    hassToken: config.hassToken,
    notifyService: config.hassNotifyService,
    publicUrl: config.publicUrl,
    store: baseDeps.store,
  });
  void notifier.start().catch(() => undefined);

  const runtime: AppRuntime = { config, db, hermes: notifier };
  const app = new Hono();

  startBackgroundTasks(config, db, notifier);

  // Wake-on-visit reverse proxy (`oc.jaggi.xyz/s/<slug>`, `oc-<slug>.jaggi.xyz`, `<slug>.oc.jaggi.xyz`)
  app.use("*", async (c, next) => {
    const host = c.req.header("host")?.split(":")[0].trim().toLowerCase() ?? "";

    // 0. Machine endpoints (MCP, LLM proxy, credential brokers) are host-independent —
    //    never swallow them into the sandbox reverse proxy. Note: `/api/*` is NOT
    //    exempted because OpenCode Web's own API lives there and must stay proxied.
    const machineEndpoint = /^\/(mcp|llm\/|aws-creds|git-creds|ssh-creds|healthz|\.well-known\/)/.test(c.req.path);
    if (machineEndpoint) {
      await next();
      return;
    }

    // 1. Direct `/s/<slug>` switcher route (works on oc.jaggi.xyz, derog-opencode.jaggi.xyz, or warden.jaggi.xyz).
    //    `/s/<slug>/<path>` sets the cookie and forwards to `/<path>` — this is what makes
    //    `opencode pair --url https://oc.jaggi.xyz/s/<slug>` login links work on the
    //    single-hostname mode (only oc.jaggi.xyz has DNS; the subdomain modes need records).
    //    Browsers without a sandbox session get a fresh one-time pairing link minted via
    //    sandbox-ctl (`pair --json`) so the V2 web UI opens straight into the IDE instead
    //    of its "Connect to a server" screen. `?pair=1` forces a fresh sign-in.
    const switchMatch = /^\/s\/([a-z0-9][a-z0-9-]{0,48}[a-z0-9])(\/.*)?$/.exec(c.req.path);
    if (switchMatch) {
      const targetSlug = switchMatch[1];
      if (!configStore.getProject(targetSlug)) {
        return c.text(`Sandbox '${targetSlug}' not found`, 404);
      }
      const rest = switchMatch[2] ?? "";
      const search = new URL(c.req.url).searchParams;
      const nextParam = search.get("next") ?? "";
      const location =
        rest && rest !== "/"
          ? rest
          : nextParam.startsWith("/") && !nextParam.startsWith("//")
            ? nextParam
            : "/";
      const sandboxRedirect = (to: string) =>
        new Response(null, {
          status: 302,
          headers: {
            Location: to,
            "Set-Cookie": `warden_sandbox=${targetSlug}; Path=/; Max-Age=2592000; HttpOnly; SameSite=Lax`,
          },
        });
      if (!rest.startsWith("/auth/connect/")) {
        if (search.get("pair") === "1" || (!rest && !hasOpenCodeSession(c.req.header("cookie")))) {
          const code = await mintPairCode(configStore, targetSlug);
          if (code) {
            return sandboxRedirect(`/s/${targetSlug}/auth/connect/${code}`);
          }
        }
      }
      return sandboxRedirect(location);
    }

    // 2. Host-based routing: subdomains (`oc-<slug>.jaggi.xyz` / `<slug>.oc.jaggi.xyz`) plus
    //    the dedicated `oc-server.jaggi.xyz` host for the host-native instance. Entry
    //    navigations without a web session get an auto sign-in pair code, like /s/<slug>.
    const hostSlug = host === "oc-server.jaggi.xyz" ? "oc-server" : extractSandboxSlugFromHost(host);
    if (hostSlug) {
      const isEntry = c.req.method === "GET" && (c.req.path === "/" || c.req.path === "");
      const forcePair = c.req.method === "GET" && new URL(c.req.url).searchParams.get("pair") === "1";
      if (forcePair || (isEntry && !hasOpenCodeSession(c.req.header("cookie")))) {
        const code = await mintPairCode(configStore, hostSlug);
        if (code) {
          return new Response(null, {
            status: 302,
            headers: { Location: `/auth/connect/${code}` },
          });
        }
      }
      return handleSandboxReverseProxy(c.req.raw, hostSlug, configStore, config.sandboxCtlScript);
    }

    // 3. Single-hostname routing on `oc.jaggi.xyz` or `derog-opencode.jaggi.xyz`
    if (host === "oc.jaggi.xyz" || host === "derog-opencode.jaggi.xyz") {
      const cookieSlug = extractSandboxCookie(c.req.header("cookie"));
      if (c.req.path === "/picker" || !cookieSlug) {
        return c.html(renderSandboxPickerHtml(configStore.listProjects(), cookieSlug));
      }
      return handleSandboxReverseProxy(c.req.raw, cookieSlug, configStore, config.sandboxCtlScript);
    }

    await next();
  });

  app.get("/healthz", (c) => {
    // Liveness only: deliberately minimal - no counts, versions or inventory
    // (the endpoint is edge-exempt and answers to the public internet).
    return c.json({ ok: true });
  });

  // OAuth discovery ----------------------------------------------------------
  app.get("/.well-known/oauth-protected-resource", (c) => c.json(protectedResourceMetadata(config)));
  app.get("/.well-known/oauth-authorization-server", async (c) => {
    const meta = await authServerMetadata(config);
    return meta ? c.json(meta) : c.json({ error: "no authorization server configured" }, 404);
  });

  // MCP Streamable HTTP ------------------------------------------------------
  app.all("/mcp", async (c) => {
    let peer = "";
    try {
      peer = normalizeAddr(getConnInfo(c).remote.address ?? "");
    } catch {
      /* no socket info */
    }
    return handleMcp(c.req.raw, runtime, peer);
  });

  // Agent LLM Cost & Subscription Quota Proxy (/llm/:provider/*) -------------
  app.all("/llm/:provider/*", async (c) => {
    const provider = c.req.param("provider");
    const prefix = `/llm/${provider}/`;
    const subpath = c.req.path.startsWith(prefix) ? c.req.path.slice(prefix.length) : "";
    return handleLlmProxy(c.req.raw, provider, subpath, config, configStore, secrets, notifier);
  });

  // Zero-Secret Sandbox Credential Brokers (/aws-creds, /git-creds, /ssh-creds)
  app.get("/aws-creds", async (c) =>
    handleAwsCredsBroker(c.req.raw, configStore, baseDeps.store, secrets, notifier)
  );
  app.get("/git-creds", async (c) =>
    handleGitCredsBroker(c.req.raw, configStore, baseDeps.store, secrets)
  );
  app.get("/ssh-creds", async (c) =>
    handleSshCredsBroker(c.req.raw, configStore, baseDeps.store, secrets, notifier)
  );

  // Open SSH CA public key (consumed by the host sshd TrustedUserCAKeys setup).
  app.get("/api/ssh-ca.pub", (c) => {
    const caPath = resolveSshCaPath(configStore);
    try {
      return c.text(readFileSync(`${caPath}.pub`, "utf8").trim());
    } catch {
      return c.json({ error: "SSH CA public key not found" }, 404);
    }
  });

  // Admin API ----------------------------------------------------------------
  registerApi(app, config, db, notifier);

  // Angular SPA --------------------------------------------------------------
  app.use("*", serveStatic({ root: WEB_ROOT }));
  app.use("*", async (c) => {
    if (c.req.method === "GET") {
      try {
        const index = await readFile(join(WEB_ROOT, "index.html"), "utf8");
        return new Response(index, { headers: { "Content-Type": "text/html; charset=utf-8" } });
      } catch {
        return c.text("UI not built — run `npm run build` in web/", 404);
      }
    }
    return c.text("Not Found", 404);
  });

  return app;
}

async function handleMcp(request: Request, runtime: AppRuntime, peer = ""): Promise<Response> {
  const { config, db, hermes } = runtime;
  const configStore = new ConfigStore(db);
  const ctx = await authenticateMcp(request, config, configStore, peer);
  if (config.issuers.length > 0 && ctx.callerId === "unauthenticated") {
    return new Response("Unauthorized", { status: 401, headers: bearerChallenge(config) });
  }

  const deps = buildDeps(config, db, ctx.callerId, ctx.groups, hermes);
  const server = buildMcpServer(deps);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return transport.handleRequest(request, { authInfo: ctx.authInfo });
}

/**
 * Background jobs:
 *   1. Pin any seeded/configured upstream that has no baseline yet (fail-closed if unreachable).
 *   2. Re-verify all upstreams' trust baselines every 10 minutes and notify Home Assistant on drift.
 *   3. Sweep idle `auto-stop` OpenCode sandboxes every 5 minutes.
 */
function startBackgroundTasks(config: GatewayConfig, db: Database.Database, notifier: HermesBridge): void {
  const deps = buildDeps(config, db, "system", [], notifier);

  void (async () => {
    for (const client of deps.registry.list()) {
      if (deps.configStore.getTrust(client.namespace)) {
        continue;
      }
      try {
        await deps.trust.pinUpstream(client.namespace);
      } catch {
        // upstream unreachable at boot — stays unpinned (fail-closed)
      }
    }
  })();

  const trustTimer = setInterval(() => {
    deps.trust.verifyAll().catch(() => undefined);
  }, 10 * 60_000);
  if (typeof trustTimer.unref === "function") {
    trustTimer.unref();
  }

  const idleTimer = setInterval(() => {
    sweepIdleSandboxes(deps.configStore, config.sandboxCtlScript).catch(() => undefined);
  }, 5 * 60_000);
  if (typeof idleTimer.unref === "function") {
    idleTimer.unref();
  }
}
