import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { registerApi } from "../src/api";
import { openDatabase } from "../src/db/connection";
import { NoopHermesBridge } from "../src/hermes/bridge";
import { checkApproval } from "../src/guards/hitl";
import { SqliteStore } from "../src/store/sqlite";
import { callGatewayTool } from "../src/tools/gateway";
import { makeDeps, testConfig, trustedEnv } from "./helpers";

describe("warden_propose_scope", () => {
  it("rejects malformed patterns and a missing rationale", async () => {
    const deps = makeDeps({ callerId: "dev-vm" });

    const noRationale = await callGatewayTool(deps, "warden_propose_scope", { add: ["/usr/bin/ls"] });
    expect(noRationale.isError).toBe(true);

    const leading = await callGatewayTool(deps, "warden_propose_scope", {
      add: ["not-a-path"],
      rationale: "need it",
    });
    expect(leading.isError).toBe(true);

    const empty = await callGatewayTool(deps, "warden_propose_scope", { add: [""], rationale: "need it" });
    expect(empty.isError).toBe(true);

    const newline = await callGatewayTool(deps, "warden_propose_scope", {
      add: ["/usr/bin/ls\nrm -rf /"],
      rationale: "need it",
    });
    expect(newline.isError).toBe(true);
  });

  it("creates a pending scope_extend approval on propose", async () => {
    const deps = makeDeps({ callerId: "dev-vm" });
    const result = await callGatewayTool(deps, "warden_propose_scope", {
      host: "derog-server",
      add: ["/usr/bin/systemctl restart traefik*"],
      rationale: "restart traefik after a config change",
    });
    const parsed = JSON.parse(result.content[0].text as string);
    expect(parsed.status).toBe("pending");
    expect(parsed.approval_id).toBeTruthy();

    const approvals = await deps.store.listApprovals("pending");
    expect(approvals).toHaveLength(1);
    expect(approvals[0].tool).toBe("scope_extend:derog-server:dev-vm");
    expect(deps.hermes.cards).toHaveLength(1);
    expect(deps.hermes.cards[0].tool).toBe("scope_extend:derog-server:dev-vm");
  });
});

describe("scope_extend approval effect", () => {
  it("adds and revokes rules exactly once on approval", async () => {
    const deps = makeDeps({ callerId: "dev-vm" });
    await deps.store.insertSshScopeRule({
      id: "rule-old",
      project: "dev-vm",
      host: "derog-server",
      rule: "/usr/bin/systemctl restart oldunit*",
      created_at: new Date().toISOString(),
      created_by: null,
      expires_at: null,
      revoked_at: null,
    });

    const approvalId = "apr_scope1";
    await deps.store.createApproval({
      id: approvalId,
      tool: "scope_extend:derog-server:dev-vm",
      args: JSON.stringify({
        host: "derog-server",
        add: ["/usr/bin/systemctl restart traefik*"],
        remove: ["/usr/bin/systemctl restart oldunit*"],
      }),
      reason: "restart traefik",
      status: "approved",
      timeout_action: "deny",
      ttl_minutes: 30,
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
    });

    const result = await checkApproval(deps, approvalId);
    const parsed = JSON.parse(result.content[0].text as string);
    expect(parsed.ok).toBe(true);
    expect(parsed.applied.added).toEqual(["/usr/bin/systemctl restart traefik*"]);
    expect(parsed.applied.removed).toEqual(["/usr/bin/systemctl restart oldunit*"]);

    const active = await deps.store.listSshScopeRules("dev-vm", "derog-server");
    expect(active.map((r) => r.rule)).toEqual(["/usr/bin/systemctl restart traefik*"]);
    expect(deps.hermes.notifications.some((n) => n.includes("scope extended"))).toBe(true);

    // Second poll serves the cached result and does not double-apply.
    await checkApproval(deps, approvalId);
    expect(await deps.store.listSshScopeRules("dev-vm", "derog-server")).toHaveLength(1);
  });
});

describe("GET /api/ssh-scope/:project", () => {
  it("returns only active rules (expired and revoked excluded)", async () => {
    const cfg = testConfig();
    const db = openDatabase(cfg.dbPath);
    const store = new SqliteStore(db);
    await store.insertSshScopeRule({
      id: "r1",
      project: "dev-vm",
      host: "derog-server",
      rule: "/usr/bin/active",
      created_at: "2026-01-01T00:00:00.000Z",
      created_by: null,
      expires_at: null,
      revoked_at: null,
    });
    await store.insertSshScopeRule({
      id: "r2",
      project: "dev-vm",
      host: "derog-server",
      rule: "/usr/bin/expired",
      created_at: "2026-01-01T00:00:00.000Z",
      created_by: null,
      expires_at: "2026-01-01T00:00:01.000Z",
      revoked_at: null,
    });
    await store.insertSshScopeRule({
      id: "r3",
      project: "dev-vm",
      host: "derog-server",
      rule: "/usr/bin/revoked",
      created_at: "2026-01-01T00:00:00.000Z",
      created_by: null,
      expires_at: null,
      revoked_at: "2026-01-01T00:00:02.000Z",
    });

    const app = new Hono();
    registerApi(app, cfg, db, new NoopHermesBridge());

    const res = await app.request(
      "https://warden.jaggi.xyz/api/ssh-scope/dev-vm",
      { headers: { "Remote-Email": "roger@jaggi.xyz", "Remote-Groups": "operators" } },
      trustedEnv()
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { project: string; rules: { pattern: string }[] };
    expect(body.project).toBe("dev-vm");
    expect(body.rules.map((r) => r.pattern)).toEqual(["/usr/bin/active"]);
  });
});
