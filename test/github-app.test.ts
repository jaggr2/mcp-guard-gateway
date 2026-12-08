import { createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  _mintCacheForTests,
  mintInstallationToken,
  resolveGithubAppConfig,
  signAppJwt,
  type GithubAppConfig,
} from "../src/brokers/github-app";
import { openDatabase } from "../src/db/connection";
import { ConfigStore } from "../src/store/config";

function decodeJwtPart(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

describe("github-app", () => {
  let keyDir: string;
  let keyPath: string;
  let publicPem: string;

  beforeEach(() => {
    _mintCacheForTests().clear();
    keyDir = mkdtempSync(join(tmpdir(), "ghapp-test-"));
    const { publicKey, privateKey } = generateKeyPairSync("rsa", {
      modulusLength: 2048,
      publicKeyEncoding: { type: "spki", format: "pem" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    keyPath = join(keyDir, "app.pem");
    writeFileSync(keyPath, privateKey);
    publicPem = publicKey;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    rmSync(keyDir, { recursive: true, force: true });
  });

  describe("signAppJwt", () => {
    it("produces a verifiable RS256 JWT with the app id and a 9-minute window", () => {
      const now = Date.UTC(2026, 11, 8, 12, 0, 0);
      const real = signAppJwt("123456", readFileSync(keyPath, "utf8"), now).split(".") as string[];

      expect(real).toHaveLength(3);
      expect(decodeJwtPart(real[0])).toEqual({ alg: "RS256", typ: "JWT" });
      const claims = decodeJwtPart(real[1]);
      expect(claims.iss).toBe("123456");
      expect(Number(claims.exp) - Number(claims.iat)).toBe(9 * 60);
      expect(Number(claims.iat)).toBe(Math.floor(now / 1000) - 30);

      const verifier = createVerify("RSA-SHA256");
      verifier.update(`${real[0]}.${real[1]}`);
      verifier.end();
      expect(verifier.verify(publicPem, Buffer.from(real[2], "base64url"))).toBe(true);
    });
  });

  describe("resolveGithubAppConfig", () => {
    it("returns null when unconfigured and the full config when set", () => {
      const db = openDatabase(":memory:");
      const store = new ConfigStore(db);
      expect(resolveGithubAppConfig(store)).toBeNull();

      store.setSetting("github.appId", "42");
      store.setSetting("github.installationId", "7");
      store.setSetting("github.appKeyPath", keyPath);
      expect(resolveGithubAppConfig(store)).toEqual({
        appId: "42",
        installationId: "7",
        keyPath,
      });
    });
  });

  describe("mintInstallationToken", () => {
    const app = (): GithubAppConfig => ({
      appId: "42",
      installationId: "7",
      keyPath: "", // filled per-test
    });

    function stubMint(response: { status?: number; body?: unknown }) {
      const calls: { url: string; init: RequestInit }[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string, init: RequestInit) => {
          calls.push({ url, init });
          return new Response(JSON.stringify(response.body ?? {}), {
            status: response.status ?? 201,
            headers: { "Content-Type": "application/json" },
          });
        })
      );
      return calls;
    }

    it("mints a repo-restricted installation token with a JWT bearer", async () => {
      const calls = stubMint({
        body: {
          token: "ghs_temp",
          expires_at: "2026-12-08T13:00:00Z",
          repositories: [{ name: "myrepo" }],
        },
      });
      const minted = await mintInstallationToken({ ...app(), keyPath }, ["myrepo"]);

      expect(minted).toEqual({
        token: "ghs_temp",
        expiresAt: "2026-12-08T13:00:00Z",
        repositories: ["myrepo"],
        requested: ["myrepo"],
      });
      expect(calls).toHaveLength(1);
      expect(String(calls[0].url)).toContain("/app/installations/7/access_tokens");
      const headers = calls[0].init.headers as Record<string, string>;
      expect(headers.Authorization).toMatch(/^Bearer eyJ/);
      expect(JSON.parse(String(calls[0].init.body))).toEqual({ repositories: ["myrepo"] });
    });

    it("fails closed when GitHub grants a different repo set than requested", async () => {
      stubMint({
        body: {
          token: "ghs_broad",
          expires_at: "2026-12-08T13:00:00Z",
          repositories: [{ name: "myrepo" }, { name: "other" }],
        },
      });
      await expect(mintInstallationToken({ ...app(), keyPath }, ["myrepo"])).rejects.toThrow(
        /scope mismatch/
      );
    });

    it("propagates GitHub errors as mint failures", async () => {
      stubMint({ status: 422, body: { message: "Repository not found" } });
      await expect(mintInstallationToken({ ...app(), keyPath }, ["missing"])).rejects.toThrow(
        /HTTP 422/
      );
    });

    it("caches minted tokens per repo set until near expiry", async () => {
      const calls = stubMint({
        body: {
          token: "ghs_temp",
          expires_at: "2026-12-08T13:00:00Z",
          repositories: [{ name: "myrepo" }],
        },
      });
      const cfg = { ...app(), keyPath };
      await mintInstallationToken(cfg, ["myrepo"], Date.UTC(2026, 11, 8, 12, 0, 0));
      await mintInstallationToken(cfg, ["myrepo"], Date.UTC(2026, 11, 8, 12, 30, 0));
      expect(calls).toHaveLength(1);
      // 54 minutes in: still inside the 5-minute margin -> cached
      await mintInstallationToken(cfg, ["myrepo"], Date.UTC(2026, 11, 8, 12, 54, 0));
      expect(calls).toHaveLength(1);
      // past expiry minus margin -> new mint
      await mintInstallationToken(cfg, ["myrepo"], Date.UTC(2026, 11, 8, 12, 56, 0));
      expect(calls).toHaveLength(2);
    });
  });
});
