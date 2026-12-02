import { createHash } from "node:crypto";
import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerApi } from "../src/api";
import { handleSshCredsBroker } from "../src/brokers/ssh";
import { openDatabase } from "../src/db/connection";
import { SecretBox } from "../src/secrets";
import { SqliteStore } from "../src/store/sqlite";
import { FakeHermes, makeDeps, testConfig, trustedEnv, type TestDeps } from "./helpers";

const mocks = vi.hoisted(() => ({
  calls: [] as { cmd: string; argv: string[] }[],
}));

// Fake `ssh-keygen`: records invocations and, for the signing call, writes the
// cert artifact with the REAL ssh-keygen naming convention: for a key file
// `foo.pub` the cert lands at `foo-cert.pub` (`.pub` is stripped first). The
// stub must mirror reality exactly - a stub that writes where the broker looks
// hides naming bugs (this caught a real `foo.pub-cert.pub` path bug on deploy).
// Spread the original module so other `node:child_process` consumers
// (e.g. sandboxes/proxy.ts's `promisify(execFile)`) stay intact.
vi.mock("node:child_process", async (importOriginal) => {
  const fs = await import("node:fs");
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    execFileSync: (cmd: string, argv: string[], _opts?: unknown): string => {
      mocks.calls.push({ cmd, argv });
      if (cmd === "ssh-keygen" && argv.includes("-s")) {
        const pubkeyFile = argv[argv.length - 1];
        const certFile = pubkeyFile.endsWith(".pub")
          ? `${pubkeyFile.slice(0, -4)}-cert.pub`
          : `${pubkeyFile}-cert.pub`;
        fs.writeFileSync(certFile, "ssh-ed25519-cert-v01@openssh.com FAKE_CERT_BLOB warden-ssh\n");
        return "";
      }
      if (cmd === "ssh-keygen" && argv.includes("-t")) {
        const idx = argv.indexOf("-f");
        const keyPath = argv[idx + 1];
        fs.writeFileSync(keyPath, "-----BEGIN OPENSSH PRIVATE KEY-----\nFAKE\n-----END OPENSSH PRIVATE KEY-----\n");
        fs.writeFileSync(`${keyPath}.pub`, "ssh-ed25519 FAKE_PUBKEY fake\n");
        return "";
      }
      return "";
    },
  };
});

function seedProject(deps: TestDeps, slug: string, token: string, sourceCidrs = ""): void {
  const tokenHash = createHash("sha256").update(token).digest("hex");
  deps.configStore.upsertProject({
    slug,
    displayName: slug,
    repoUrl: `https://github.com/jaggr2/${slug}`,
    template: "import",
    lifecycleMode: "auto-stop",
    idleTimeoutMinutes: 120,
    dailyBudgetUsd: 5,
    monthlyBudgetUsd: 30,
    hourlyTokenCap: 500_000,
    dailyTokenCap: 2_500_000,
    awsRoleArn: null,
    awsDeployRoleArn: null,
    allowedUpstreams: "*",
    tokenHash,
    status: "running",
    branch: "main",
    dirtyFiles: 0,
    lastActiveAt: new Date().toISOString(),
    sourceCidrs,
  });
}

function makeRequest(token: string, params: Record<string, string>): Request {
  const url = new URL("http://localhost/ssh-creds");
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  return new Request(url, { headers: { Authorization: `Bearer ${token}` } });
}

describe("handleSshCredsBroker", () => {
  beforeEach(() => {
    mocks.calls.length = 0;
  });

  it("rejects an unknown sandbox token", async () => {
    const deps = makeDeps();
    const res = await handleSshCredsBroker(
      makeRequest("unknown-token", { reason: "configure" }),
      deps.configStore,
      deps.store,
      new SecretBox(deps.config.masterKey),
      deps.hermes
    );
    expect(res.status).toBe(401);
  });

  it("requires a reason", async () => {
    const deps = makeDeps();
    seedProject(deps, "dev-vm", "sandbox-token-123");
    const res = await handleSshCredsBroker(
      makeRequest("sandbox-token-123", {}),
      deps.configStore,
      deps.store,
      new SecretBox(deps.config.masterKey),
      deps.hermes
    );
    expect(res.status).toBe(400);
    const body = (await res.json()) as { message: string };
    expect(body.message).toContain('Missing required argument "reason"');
  });

  it("creates a pending approval and notifies on first request", async () => {
    const deps = makeDeps();
    seedProject(deps, "dev-vm", "sandbox-token-123");
    const res = await handleSshCredsBroker(
      makeRequest("sandbox-token-123", { reason: "configure traefik" }),
      deps.configStore,
      deps.store,
      new SecretBox(deps.config.masterKey),
      deps.hermes
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code: string; approval_id: string };
    expect(body.code).toBe("ApprovalPending");
    expect(body.approval_id).toMatch(/^apr_/);

    const approvals = await deps.store.listApprovals("pending");
    expect(approvals).toHaveLength(1);
    expect(approvals[0].tool).toBe("ssh_access:derog-server:dev-vm");
    expect(deps.hermes.cards).toHaveLength(1);
  });

  it("suppresses auto-retry after a recent denial", async () => {
    const deps = makeDeps();
    seedProject(deps, "dev-vm", "sandbox-token-123");
    await deps.store.createApproval({
      id: "apr_denied1",
      tool: "ssh_access:derog-server:dev-vm",
      args: JSON.stringify({ host: "derog-server", ttl_minutes: 20 }),
      reason: "configure traefik",
      status: "denied",
      timeout_action: "deny",
      ttl_minutes: 30,
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
    });

    const res = await handleSshCredsBroker(
      makeRequest("sandbox-token-123", { reason: "configure traefik" }),
      deps.configStore,
      deps.store,
      new SecretBox(deps.config.masterKey),
      deps.hermes
    );
    expect(res.status).toBe(403);
    const body = (await res.json()) as { code: string; message: string };
    expect(body.code).toBe("ApprovalDenied");
    expect(body.message).toContain("denied");
    // no new approval was created
    expect(await deps.store.listApprovals("pending")).toHaveLength(0);
  });

  it("mints a cert bound to the approval id, principal, force-command and source-address", async () => {
    const deps = makeDeps();
    seedProject(deps, "dev-vm", "sandbox-token-123", "10.30.0.0/16");
    const approvalId = "apr_abc123";
    await deps.store.createApproval({
      id: approvalId,
      tool: "ssh_access:derog-server:dev-vm",
      args: JSON.stringify({ host: "derog-server", ttl_minutes: 20 }),
      reason: "configure traefik",
      status: "approved",
      timeout_action: "deny",
      ttl_minutes: 30,
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
      hermes_user_id: "operator",
    });

    const res = await handleSshCredsBroker(
      makeRequest("sandbox-token-123", {
        reason: "configure traefik",
        public_key: "ssh-ed25519 AAAACLIENTKEY warden-ssh:dev-vm",
      }),
      deps.configStore,
      deps.store,
      new SecretBox(deps.config.masterKey),
      deps.hermes
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.key_id).toBe(approvalId);
    expect(body.approval_id).toBe(approvalId);
    expect(body.user).toBe("agent-dev-vm");
    expect(body.principal).toBe("dev-vm:dev-vm");
    expect(body.cert).toContain("ssh-ed25519-cert");
    expect(body.key).toBeUndefined(); // client supplied the public key
    expect(body.ssh_command).toContain("agent-dev-vm@derog-server");

    const signCall = mocks.calls.find((c) => c.argv.includes("-s"));
    expect(signCall).toBeTruthy();
    const argv = signCall!.argv;
    expect(argv[argv.indexOf("-I") + 1]).toBe(approvalId);
    expect(argv[argv.indexOf("-n") + 1]).toBe("dev-vm:dev-vm");
    expect(argv).toContain("source-address=10.30.0.0/16");
    expect(argv).toContain(`force-command=/usr/local/bin/warden-session-recorder ${approvalId}`);

    const session = await deps.store.getSshSession(approvalId);
    expect(session?.status).toBe("issued");
    expect(session?.principal).toBe("dev-vm:dev-vm");
  });

  it("omits source-address when the project has no source CIDRs", async () => {
    const deps = makeDeps();
    seedProject(deps, "dev-vm", "sandbox-token-123");
    await deps.store.createApproval({
      id: "apr_nocidr",
      tool: "ssh_access:derog-server:dev-vm",
      args: JSON.stringify({ host: "derog-server", ttl_minutes: 20 }),
      reason: "configure",
      status: "approved",
      timeout_action: "deny",
      ttl_minutes: 30,
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 30 * 60_000).toISOString(),
    });

    const res = await handleSshCredsBroker(
      makeRequest("sandbox-token-123", { reason: "configure", public_key: "ssh-ed25519 AAAACLIENTKEY x" }),
      deps.configStore,
      deps.store,
      new SecretBox(deps.config.masterKey),
      deps.hermes
    );
    expect(res.status).toBe(200);
    const signCall = mocks.calls.find((c) => c.argv.includes("-s"));
    expect(signCall!.argv.some((a) => a.startsWith("source-address="))).toBe(false);
  });
});

describe("attribution mismatch on report endpoints", () => {
  function setup() {
    const cfg = testConfig();
    const db = openDatabase(cfg.dbPath);
    const store = new SqliteStore(db);
    const hermes = new FakeHermes();
    const app = new Hono();
    registerApi(app, cfg, db, hermes);
    return { store, hermes, app };
  }

  async function seedSession(store: SqliteStore, id: string, project: string): Promise<void> {
    await store.insertSshSession({
      id,
      project,
      host: "derog-server",
      principal: `dev-vm:${project}`,
      cert_serial: null,
      issued_at: new Date().toISOString(),
      valid_before: new Date(Date.now() + 20 * 60_000).toISOString(),
      session_start: null,
      session_end: null,
      exit_code: null,
      command_count: null,
      summary: null,
      transcript_ref: null,
      status: "issued",
    });
  }

  const recorderHeaders = {
    "Content-Type": "application/json",
    "Remote-Email": "recorder@jaggi.xyz",
    "Remote-Groups": "operators",
  };

  it("flags but records a report whose approval id belongs to another project", async () => {
    const { store, hermes, app } = setup();
    await seedSession(store, "apr_devvm", "dev-vm");

    const res = await app.request(
      "https://warden.jaggi.xyz/api/ssh-sessions/apr_devvm/report",
      {
        method: "POST",
        headers: recorderHeaders,
        body: JSON.stringify({
          project: "other-proj",
          session_end: new Date().toISOString(),
          exit_code: 0,
          command_count: 3,
        }),
      },
      trustedEnv()
    );
    expect(res.status).toBe(200); // never rejected
    const body = (await res.json()) as { warning?: string; session: { status: string; exit_code: number } };
    expect(body.warning).toBe("attribution mismatch");
    expect(body.session.status).toBe("ended"); // data still recorded
    expect(body.session.exit_code).toBe(0);

    expect(hermes.notifications.some((n) => n.includes("attribution mismatch"))).toBe(true);
    expect(hermes.notifications.some((n) => n.includes("owned by project dev-vm"))).toBe(true);

    const audits = await store.queryAudit({ tool: "ssh_report:dev-vm" });
    expect(audits).toHaveLength(1);
    expect(audits[0].upstream_status).toBe("attribution mismatch");
  });

  it("flags but records an exec whose approval id belongs to another project", async () => {
    const { store, hermes, app } = setup();
    await seedSession(store, "apr_devvm", "dev-vm");

    const res = await app.request(
      "https://warden.jaggi.xyz/api/ssh-sessions/exec",
      {
        method: "POST",
        headers: recorderHeaders,
        body: JSON.stringify({
          project: "other-proj",
          approval_id: "apr_devvm",
          argv: ["/usr/bin/systemctl", "restart", "traefik"],
          allowed: true,
        }),
      },
      trustedEnv()
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { warning?: string };
    expect(body.warning).toBe("attribution mismatch");
    expect(hermes.notifications.some((n) => n.includes("attribution mismatch"))).toBe(true);

    const audits = await store.queryAudit({ tool: "ssh_exec:other-proj" });
    expect(audits).toHaveLength(1);
    expect(audits[0].upstream_status).toBe("attribution mismatch");
  });

  it("records an unknown approval id quietly (no mismatch warning)", async () => {
    const { store, hermes, app } = setup();

    const res = await app.request(
      "https://warden.jaggi.xyz/api/ssh-sessions/exec",
      {
        method: "POST",
        headers: recorderHeaders,
        body: JSON.stringify({
          project: "dev-vm",
          approval_id: "apr_unknown",
          argv: ["/usr/bin/ls"],
          allowed: true,
        }),
      },
      trustedEnv()
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { warning?: string };
    expect(body.warning).toBeUndefined();
    expect(hermes.notifications.some((n) => n.includes("attribution mismatch"))).toBe(false);

    const audits = await store.queryAudit({ tool: "ssh_exec:dev-vm" });
    expect(audits).toHaveLength(1);
    expect(audits[0].upstream_status).toBe("ok");
  });
});
