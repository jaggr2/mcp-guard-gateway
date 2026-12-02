import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HermesBridge } from "../hermes/bridge";
import { extractBearerOrApiKey, resolveCallerProject } from "../llm/proxy";
import { isValidReason, recordAudit } from "../guards/reason";
import type { SecretBox } from "../secrets";
import type { ConfigStore } from "../store/config";
import type { Store } from "../store/types";

/** Cooling window during which a denied/expired request is not auto-recreated. */
const DENIAL_COOLING_MS = 30 * 60_000;

/** Resolves the SSH CA private-key path (setting > env > default). */
export function resolveSshCaPath(configStore: ConfigStore): string {
  return (
    configStore.getSetting("ssh.caPath") ??
    process.env.WARDEN_SSH_CA_PATH ??
    "/var/lib/warden/ssh-ca/ca"
  );
}

/** Clamps the client-supplied cert validity to 1..30 minutes (default 20). */
function parseTtlMinutes(raw: string | null): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 20;
  return Math.min(Math.max(Math.floor(n), 1), 30);
}

/**
 * Temporal SSH access broker (`GET /ssh-creds`).
 *
 * Mirrors the `mode=deploy` branch of `handleAwsCredsBroker`: an active approved
 * `ssh_access:<host>:<slug>` HITL approval mints a short-lived SSH certificate
 * bound to the project's source CIDRs; otherwise a pending approval is created
 * and Home Assistant is notified. Denied/expired requests are not re-created
 * within a 30-minute cooling window (the agent must ask a human instead).
 */
export async function handleSshCredsBroker(
  request: Request,
  configStore: ConfigStore,
  store: Store,
  _secrets: SecretBox,
  notifier: HermesBridge
): Promise<Response> {
  const token = extractBearerOrApiKey(request) ?? request.headers.get("Authorization")?.trim() ?? null;
  const project = resolveCallerProject(configStore, token);
  if (!project) {
    return Response.json({ message: "Unauthorized sandbox token" }, { status: 401 });
  }

  configStore.touchProjectActivity(project.slug);
  const url = new URL(request.url);
  const host = url.searchParams.get("host")?.trim() || "derog-server";
  const reason = url.searchParams.get("reason") ?? undefined;
  const ttlMinutes = parseTtlMinutes(url.searchParams.get("ttl_minutes"));
  const publicKey = url.searchParams.get("public_key") ?? undefined;

  if (!isValidReason(reason)) {
    return Response.json(
      { message: 'Missing required argument "reason": why is SSH access needed?' },
      { status: 400 }
    );
  }

  const slug = project.slug;
  const toolKey = `ssh_access:${host}:${slug}`;
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const recent = (await store.listApprovals()).find((a) => a.tool === toolKey);

  // Terminal gate: a recently denied/expired request suppresses auto-retry so a
  // denied agent cannot approval-spam the human. Only after the cooling window
  // may a fresh request create a new pending approval.
  if (recent && (recent.status === "denied" || recent.status === "expired")) {
    if (nowMs - Date.parse(recent.created_at) < DENIAL_COOLING_MS) {
      const code = recent.status === "denied" ? "ApprovalDenied" : "ApprovalExpired";
      return Response.json(
        {
          code,
          approval_id: recent.id,
          message: `[Warden HITL Guard] SSH access to '${host}' for '${slug}' was ${recent.status} (ID: ${recent.id}) — do not retry automatically; ask the operator to approve a fresh request.`,
        },
        { status: 403 }
      );
    }
  }

  const active =
    recent?.status === "approved" && (!recent.expires_at || recent.expires_at > nowIso)
      ? recent
      : undefined;

  if (!active) {
    let pending =
      recent?.status === "pending" && (!recent.expires_at || recent.expires_at > nowIso)
        ? recent
        : undefined;
    if (!pending) {
      const approvalId = `apr_${randomUUID().slice(0, 12)}`;
      const expiresAt = new Date(nowMs + 30 * 60_000).toISOString();
      await store.createApproval({
        id: approvalId,
        tool: toolKey,
        args: JSON.stringify({ host, ttl_minutes: ttlMinutes }),
        reason: reason as string,
        status: "pending",
        timeout_action: "deny",
        ttl_minutes: 30,
        created_at: nowIso,
        expires_at: expiresAt,
      });
      await notifier.sendApprovalCard(toolKey, reason as string, { host, ttl_minutes: ttlMinutes }, approvalId);
      pending = (await store.getApproval(approvalId)) ?? undefined;
    }
    return Response.json(
      {
        code: "ApprovalPending",
        message: `[Warden HITL Guard] SSH access to '${host}' for '${slug}' requires approval (ID: ${pending?.id}). Approve via Home Assistant or warden.jaggi.xyz/approvals.`,
        approval_id: pending?.id,
      },
      { status: 403 }
    );
  }

  return mintCertificate(configStore, store, {
    project,
    approvalId: active.id,
    approvedBy: active.hermes_user_id,
    host,
    reason: reason as string,
    ttlMinutes,
    publicKey,
  });
}

interface MintParams {
  project: { slug: string; sourceCidrs: string };
  approvalId: string;
  approvedBy: string | null;
  host: string;
  reason: string;
  ttlMinutes: number;
  publicKey: string | undefined;
}

async function mintCertificate(
  configStore: ConfigStore,
  store: Store,
  params: MintParams
): Promise<Response> {
  const { project, approvalId, approvedBy, host, reason, ttlMinutes, publicKey } = params;
  const slug = project.slug;

  let key: string | undefined;
  let pubkeyFile: string;
  const tmpPrefix = join(tmpdir(), `warden-ssh-${approvalId}-${randomUUID().slice(0, 8)}`);
  if (publicKey && publicKey.trim()) {
    // The client generated its own ephemeral keypair and sent only the pubkey.
    pubkeyFile = `${tmpPrefix}.pub`;
    writeFileSync(pubkeyFile, `${publicKey.trim()}\n`, "utf8");
  } else {
    // Generate an ephemeral keypair server-side; return the private key once.
    const keyPath = `${tmpPrefix}-key`;
    execFileSync("ssh-keygen", ["-t", "ed25519", "-f", keyPath, "-N", "", "-C", ""], {
      encoding: "utf8",
      timeout: 10_000,
    });
    key = readFileSync(keyPath, "utf8");
    pubkeyFile = `${keyPath}.pub`;
  }

  const principal = `dev-vm:${slug}`;
  const caPath = resolveSshCaPath(configStore);
  const sourceCidrs = project.sourceCidrs.trim();
  const signArgs = [
    "-s",
    caPath,
    "-I",
    approvalId,
    "-n",
    principal,
    "-V",
    `+${ttlMinutes}m`,
    ...(sourceCidrs ? ["-O", `source-address=${sourceCidrs}`] : []),
    "-O",
    `force-command=/usr/local/bin/warden-session-recorder ${approvalId}`,
    "-O",
    "permit-pty",
    "-O",
    "no-port-forwarding",
    "-O",
    "no-agent-forwarding",
    "-O",
    "no-X11-forwarding",
    "-O",
    "no-user-rc",
    pubkeyFile,
  ];

  // ssh-keygen writes the cert next to the key with `.pub` STRIPPED: for a key
  // file `foo.pub` the cert lands at `foo-cert.pub` (NOT `foo.pub-cert.pub`).
  const certFile = pubkeyFile.endsWith(".pub")
    ? `${pubkeyFile.slice(0, -4)}-cert.pub`
    : `${pubkeyFile}-cert.pub`;

  let cert: string;
  try {
    execFileSync("ssh-keygen", signArgs, { encoding: "utf8", timeout: 10_000 });
    cert = readFileSync(certFile, "utf8");
  } catch (err) {
    return Response.json(
      { message: `SSH CA signing failed: ${err instanceof Error ? err.message : String(err)}` },
      { status: 502 }
    );
  }

  // Best-effort cleanup: never leave key material in the container's /tmp.
  for (const f of [pubkeyFile, certFile, `${tmpPrefix}-key`, `${tmpPrefix}-key.pub`]) {
    try {
      unlinkSync(f);
    } catch {
      /* already gone */
    }
  }

  const issuedAt = new Date().toISOString();
  const validBefore = new Date(Date.now() + ttlMinutes * 60_000).toISOString();

  await store.insertSshSession({
    id: approvalId,
    project: slug,
    host,
    principal,
    cert_serial: null,
    issued_at: issuedAt,
    valid_before: validBefore,
    session_start: null,
    session_end: null,
    exit_code: null,
    command_count: null,
    summary: null,
    transcript_ref: null,
    status: "issued",
  });

  await recordAudit(
    { store, callerId: slug },
    `ssh_access:${host}:${slug}`,
    { host, ttl_minutes: ttlMinutes },
    reason,
    "approved",
    { approvedBy, expiresAt: validBefore }
  );

  const user = `agent-${slug}`;
  const certHint = `warden-ssh-${host}-cert.pub`;
  const keyHint = key !== undefined ? `warden-ssh-${host}-key` : "<client-key-path>";
  const sshCommand = `ssh -o IdentitiesOnly=yes -o CertificateFile=${certHint} -i ${keyHint} ${user}@${host}`;

  const body: Record<string, unknown> = {
    host,
    user,
    principal,
    key_id: approvalId,
    cert,
    valid_before: validBefore,
    approval_id: approvalId,
    ssh_command: sshCommand,
  };
  if (key !== undefined) body.key = key;

  return Response.json(body, { status: 200 });
}
