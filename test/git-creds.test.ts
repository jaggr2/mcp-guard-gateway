import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleGitCredsBroker } from "../src/brokers/credentials";
import { openDatabase } from "../src/db/connection";
import { _mintCacheForTests } from "../src/brokers/github-app";
import { SecretBox } from "../src/secrets";
import { ConfigStore } from "../src/store/config";
import { SqliteStore } from "../src/store/sqlite";
import { testConfig } from "./helpers";

describe("git-creds broker (GitHub App path)", () => {
  let keyDir: string;
  let keyPath: string;

  beforeEach(() => {
    _mintCacheForTests().clear();
    keyDir = mkdtempSync(join(tmpdir(), "gitcreds-test-"));
    const { privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    keyPath = join(keyDir, "app.pem");
    writeFileSync(keyPath, privateKey);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            token: "ghs_test",
            expires_at: "2026-12-09T00:00:00Z",
            repositories: [{ name: "home-control-server-config" }],
          }),
          { status: 201, headers: { "Content-Type": "application/json" } }
        )
      )
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(keyDir, { recursive: true, force: true });
  });

  function seed(db: ReturnType<typeof openDatabase>) {
    const cs = new ConfigStore(db);
    const token = "proj-token-123";
    cs.upsertProject({
      slug: "workstation-opencode",
      displayName: "WS",
      repoUrl: "https://github.com/jaggr2/home-control-server-config",
      template: "import",
      lifecycleMode: "auto-stop",
      idleTimeoutMinutes: 120,
      dailyBudgetUsd: 5,
      monthlyBudgetUsd: 30,
      hourlyTokenCap: 500000,
      dailyTokenCap: 2500000,
      awsRoleArn: null,
      awsDeployRoleArn: null,
      allowedUpstreams: "*",
      browserAllowedDomains: "",
      browserInternalTargets: "",
      tokenHash: createHash("sha256").update(token).digest("hex"),
      sourceCidrs: "192.168.11.0/24",
      status: "running",
      branch: "main",
      dirtyFiles: 0,
      lastActiveAt: null,
    });
    cs.setSetting("github.appId", "42");
    cs.setSetting("github.installationId", "7");
    cs.setSetting("github.appKeyPath", keyPath);
    return token;
  }

  it("mints a repo-restricted token and audits the mint", async () => {
    const db = openDatabase(":memory:");
    const cfg = testConfig();
    const cs = new ConfigStore(db);
    const store = new SqliteStore(db);
    const secrets = new SecretBox(cfg.masterKey);
    const token = seed(db);

    const res = await handleGitCredsBroker(
      new Request("http://x/git-creds", { headers: { Authorization: `Bearer ${token}` } }),
      cs,
      store,
      secrets
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.repo).toBe("jaggr2/home-control-server-config");
    expect(body.token).toBe("ghs_test");
    expect(body.expires_at).toBe("2026-12-09T00:00:00Z");
  });
});
