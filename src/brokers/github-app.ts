import { createSign } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { ConfigStore } from "../store/config";

/**
 * GitHub App installation-token minting (the temporal replacement for the
 * shared `GITHUB_SANDBOX_TOKEN` PAT).
 *
 * Warden holds ONE long-lived credential - the App's RSA private key (the same
 * trust model as the SSH CA at /data/ssh-ca/ca) - and mints short-lived
 * (60 min) installation tokens, optionally restricted to an explicit repository
 * subset of the installation. That makes the `/git-creds` claim "scoped to
 * jaggr2/<project>" true by construction: the mint body names exactly the
 * project's repo and the response is rejected unless GitHub honours it.
 *
 * Config (settings keys with env fallbacks):
 *   github.appId          GITHUB_APP_ID
 *   github.installationId GITHUB_APP_INSTALLATION_ID
 *   github.appKeyPath     GITHUB_APP_KEY_PATH (default /data/github-app/app.pem)
 *
 * No tokens are ever logged; the only copies leave via the HTTP response.
 */

export interface GithubAppConfig {
  appId: string;
  installationId: string;
  keyPath: string;
}

export interface MintedGithubToken {
  token: string;
  expiresAt: string;
  repositories: string[];
  /** who asked - for the audit trail only */
  requested: string[];
}

const GITHUB_API = "https://api.github.com";

/** In-memory mint cache: tokens are valid 60 min; reuse until 5 min before expiry. */
const mintCache = new Map<string, { minted: MintedGithubToken; cachedAtMs: number }>();
const CACHE_MARGIN_MS = 5 * 60_000;

export function resolveGithubAppConfig(configStore: ConfigStore): GithubAppConfig | null {
  const appId = configStore.getSetting("github.appId") ?? process.env.GITHUB_APP_ID ?? "";
  const installationId =
    configStore.getSetting("github.installationId") ?? process.env.GITHUB_APP_INSTALLATION_ID ?? "";
  const keyPath =
    configStore.getSetting("github.appKeyPath") ??
    process.env.GITHUB_APP_KEY_PATH ??
    "/data/github-app/app.pem";
  if (!appId || !installationId || !existsSync(keyPath)) {
    return null;
  }
  return { appId, installationId, keyPath };
}

/** RS256 app JWT (iss = App ID, 9-minute life, GitHub caps app JWTs at 10 min). */
export function signAppJwt(appId: string, keyPem: string, nowMs: number = Date.now()): string {
  const b64 = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const iat = Math.floor(nowMs / 1000) - 30; // 30 s leeway for clock skew
  const exp = iat + 9 * 60;
  const signingInput = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iss: appId, iat, exp })}`;
  const signer = createSign("RSA-SHA256");
  signer.update(signingInput);
  signer.end();
  return `${signingInput}.${signer.sign(keyPem).toString("base64url")}`;
}

/**
 * Mint an installation token restricted to `repoNames` (bare repo names, the
 * subset of the installation). Fails closed: if GitHub's response does not
 * contain exactly the requested repositories, no token is returned.
 */
export async function mintInstallationToken(
  app: GithubAppConfig,
  repoNames: string[],
  nowMs: number = Date.now()
): Promise<MintedGithubToken> {
  const requested = [...new Set(repoNames)].sort();
  const cacheKey = `${app.installationId}:${requested.join(",")}`;
  const cached = mintCache.get(cacheKey);
  if (cached && Date.parse(cached.minted.expiresAt) - CACHE_MARGIN_MS > nowMs) {
    return cached.minted;
  }

  const keyPem = readFileSync(app.keyPath, "utf8");
  const jwt = signAppJwt(app.appId, keyPem, nowMs);

  const res = await fetch(
    `${GITHUB_API}/app/installations/${encodeURIComponent(app.installationId)}/access_tokens`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "warden-credential-broker",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ repositories: requested }),
      signal: AbortSignal.timeout(10_000),
    }
  );
  const bodyText = await res.text();
  if (!res.ok) {
    throw new Error(`GitHub app token mint failed: HTTP ${res.status} ${bodyText.slice(0, 200)}`);
  }
  let parsed: {
    token?: string;
    expires_at?: string;
    repositories?: { name?: string }[];
  };
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    throw new Error("GitHub app token mint returned non-JSON");
  }

  const granted = (parsed.repositories ?? [])
    .map((r) => r.name ?? "")
    .filter(Boolean)
    .sort();
  // Fail closed: a token that is broader (or narrower) than requested is a bug
  // in our scoping - never hand it out.
  if (
    !parsed.token ||
    !parsed.expires_at ||
    granted.length !== requested.length ||
    !requested.every((name, i) => granted[i] === name)
  ) {
    throw new Error(
      `GitHub app token scope mismatch: requested [${requested.join(", ")}] granted [${granted.join(", ")}]`
    );
  }

  const minted: MintedGithubToken = {
    token: parsed.token,
    expiresAt: parsed.expires_at,
    repositories: granted,
    requested,
  };
  mintCache.set(cacheKey, { minted, cachedAtMs: nowMs });
  return minted;
}

/**
 * App installation token for GitHub REST work, restricted to the given
 * "owner/name" repos. Returns null when no App is configured - callers then
 * fall back to the legacy shared PAT resolution they already implement.
 */
export async function githubTokenFor(
  configStore: ConfigStore,
  repoFullNames: string[]
): Promise<{ token: string; expiresAt: string; source: "app" } | null> {
  const app = resolveGithubAppConfig(configStore);
  if (!app) {
    return null;
  }
  const names = repoFullNames.map((r) => r.split("/").pop() ?? r);
  const minted = await mintInstallationToken(app, names);
  return { token: minted.token, expiresAt: minted.expiresAt, source: "app" };
}

export function _mintCacheForTests(): Map<string, { minted: MintedGithubToken; cachedAtMs: number }> {
  return mintCache;
}
