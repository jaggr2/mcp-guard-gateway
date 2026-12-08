import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Deps } from "../deps";
import type { CallToolResult, Tool } from "../types";
import { errorResult, jsonResult } from "../types";
import { checkApproval, startApproval } from "../guards/hitl";
import { githubTokenFor } from "../brokers/github-app";
import { readMemoryFile, syncAgentMemory } from "../memory/files";
import { processLearningProposal } from "../memory/learning";
import { SecretBox } from "../secrets";

/** Gateway-native tools exposed alongside the namespaced upstream tools. */
export const GATEWAY_TOOLS: Tool[] = [
  {
    name: "check_approval_status",
    description:
      "Poll the outcome of a human-in-the-loop approval. Returns { approval_id, status: pending|approved|denied|expired }. " +
      "On approved, executes the upstream call and returns its real result; pending means wait and retry.",
    inputSchema: {
      type: "object",
      properties: {
        approval_id: {
          type: "string",
          description: "Approval id returned by a guarded tools/call.",
        },
      },
      required: ["approval_id"],
    },
  },
  {
    name: "approvals_list",
    description: "List HITL approvals, optionally filtered by status.",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["pending", "approved", "denied", "expired"],
          description: "Filter by approval status. Omit to list all.",
        },
      },
    },
  },
  {
    name: "audit_query",
    description: "Query the immutable audit log. Returns calls with tool, reason, decision, caller.",
    inputSchema: {
      type: "object",
      properties: {
        tool: { type: "string", description: "Filter by namespaced tool name." },
        since: { type: "string", description: "ISO-8601 timestamp; only rows at or after this." },
        caller_id: { type: "string", description: "Filter by caller identity." },
        limit: { type: "number", description: "Max rows to return (default 100)." },
      },
    },
  },
  {
    name: "warden_propose_learning",
    description:
      "Persist a reusable engineering gotcha, domain memory, or SKILL.md update into the central jaggr2/agent-memory repository so all OpenCode sandboxes benefit.",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["gotcha", "memory", "skill"],
          description: "Classification of the learning.",
        },
        target_path: {
          type: "string",
          description: "Relative path in jaggr2/agent-memory (e.g. 'memories/aws-cdk-gotchas.md' or 'skills/my-skill/SKILL.md').",
        },
        title: {
          type: "string",
          description: "Concise heading/title of the lesson or skill.",
        },
        content: {
          type: "string",
          description: "Markdown body to append (or full SKILL.md content when mode='replace').",
        },
        mode: {
          type: "string",
          enum: ["append", "replace"],
          description: "Whether to append a section to target_path (default) or replace the file.",
        },
        rationale: {
          type: "string",
          description: "Why this learning is reusable across sessions/projects.",
        },
      },
      required: ["kind", "target_path", "title", "content"],
    },
  },
  {
    name: "warden_memory_list",
    description:
      "List all skills, domain memories, and daily journal files in the shared jaggr2/agent-memory repository (pulls latest from GitHub first).",
    inputSchema: {
      type: "object",
      properties: {
        sync: {
          type: "boolean",
          description: "Force a git pull from origin/main before listing (default true).",
        },
      },
    },
  },
  {
    name: "warden_memory_read",
    description:
      "Read a file from the shared jaggr2/agent-memory repository (e.g. 'MEMORY.md', 'memories/user-context.md', 'skills/daily-briefing/SKILL.md', or 'journal/2026-11-15.md').",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "Relative path inside jaggr2/agent-memory.",
        },
      },
      required: ["path"],
    },
  },
  {
    name: "warden_daily_briefing_context",
    description:
      "Gather the unified daily briefing inputs for a given date (YYYY-MM-DD): Home Assistant calendar appointments (placeholders/focus blocks excluded, formatted as Logseq outliner lines), Homelab Ops & GitHub issues/PRs digest, pending HITL approvals, and the previous days' journal/YYYY-MM-DD.md briefings so already-briefed items are not repeated.",
    inputSchema: {
      type: "object",
      properties: {
        date: {
          type: "string",
          description: "Target date in YYYY-MM-DD format (defaults to today in Europe/Zurich).",
        },
        days_back: {
          type: "number",
          description: "How many previous days of journal/YYYY-MM-DD.md to include for anti-repetition (default 4, max 7).",
        },
      },
    },
  },
  {
    name: "warden_propose_scope",
    description:
      "Propose an extension (or reduction) of this project's SSH command scope on a host. Patterns are whitespace-separated command argv starting with '/'; only the final token may end in '*'. The proposal is gated by a human-in-the-loop approval; poll check_approval_status(approval_id) until it resolves, then the new scope takes effect within a few minutes on the host.",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string", description: "Target host (default derog-server)." },
        add: {
          type: "array",
          items: { type: "string" },
          description: "Command patterns to grant (e.g. '/usr/bin/systemctl restart traefik*').",
        },
        remove: {
          type: "array",
          items: { type: "string" },
          description: "Command patterns to revoke.",
        },
        rationale: {
          type: "string",
          description: "Why this scope change is needed (human-read; fills the approval reason).",
        },
        expires_minutes: {
          type: "number",
          description: "Optional self-expiry in minutes for the added rules.",
        },
      },
      required: ["rationale"],
    },
  },
  {
    name: "warden_scope_list",
    description: "List the active SSH command scope for this project (expired and revoked rules excluded).",
    inputSchema: {
      type: "object",
      properties: {
        host: { type: "string", description: "Target host (default derog-server)." },
      },
    },
  },
];

export const GATEWAY_TOOL_NAMES = new Set(GATEWAY_TOOLS.map((tool) => tool.name));

export async function callGatewayTool(
  deps: Deps,
  name: string,
  args: Record<string, unknown>
): Promise<CallToolResult> {
  switch (name) {
    case "check_approval_status": {
      const approvalId = args.approval_id;
      if (typeof approvalId !== "string" || approvalId.length === 0) {
        return errorResult('Missing required argument "approval_id"');
      }
      return checkApproval(deps, approvalId);
    }
    case "approvals_list": {
      const status = args.status;
      const approvals = await deps.store.listApprovals(
        status === undefined ? undefined : (status as "pending" | "approved" | "denied" | "expired")
      );
      return jsonResult({
        approvals: approvals.map((row) => ({
          approval_id: row.id,
          tool: row.tool,
          status: row.status,
          reason: row.reason,
          created_at: row.created_at,
          expires_at: row.expires_at,
        })),
      });
    }
    case "audit_query": {
      const rows = await deps.store.queryAudit({
        tool: typeof args.tool === "string" ? args.tool : undefined,
        since: typeof args.since === "string" ? args.since : undefined,
        caller_id: typeof args.caller_id === "string" ? args.caller_id : undefined,
        limit: typeof args.limit === "number" ? args.limit : undefined,
      });
      return jsonResult({ rows });
    }
    case "warden_propose_learning": {
      const kind = args.kind as "gotcha" | "memory" | "skill";
      const targetPath = typeof args.target_path === "string" ? args.target_path : "";
      const title = typeof args.title === "string" ? args.title : "";
      const content = typeof args.content === "string" ? args.content : "";
      if (!targetPath || !title || !content) {
        return errorResult("Missing required fields: kind, target_path, title, content");
      }

      const secretBox = new SecretBox(deps.config.masterKey);
      const decryptedSecrets: string[] = [];
      for (const ct of deps.configStore.listSecretCiphertexts()) {
        try {
          decryptedSecrets.push(secretBox.decrypt(ct));
        } catch {
          /* ignore */
        }
      }

      const res = processLearningProposal(
        deps.configStore,
        deps.config.agentMemoryDir,
        {
          sourceProject: deps.callerId || "unknown",
          kind: kind === "skill" || kind === "memory" ? kind : "gotcha",
          targetPath,
          title,
          content,
          mode: args.mode === "replace" ? "replace" : "append",
          rationale: typeof args.rationale === "string" ? args.rationale : undefined,
        },
        decryptedSecrets
      );

      if (!res.ok) {
        return errorResult(res.error);
      }
      await deps.hermes.notify(
        `🧠 New learning recorded from '${deps.callerId}': ${title} (${res.learning.targetPath})`
      );
      return jsonResult({
        ok: true,
        learning_id: res.learning.id,
        target_path: res.learning.targetPath,
        commit_ref: res.learning.commitRef,
        status: res.learning.status,
      });
    }
    case "warden_memory_list": {
      const dir = deps.config.agentMemoryDir;
      if (!dir || !existsSync(dir)) {
        return errorResult("agent-memory not mounted on Warden");
      }
      const syncRes = syncAgentMemory(dir, args.sync !== false);
      const listDir = (sub: string): string[] => {
        try {
          return readdirSync(join(dir, sub)).filter((n) => !n.startsWith(".")).sort();
        } catch {
          return [];
        }
      };
      return jsonResult({
        sync: syncRes,
        memories: listDir("memories").map((n) => `memories/${n}`),
        skills: listDir("skills").map((n) => `skills/${n}/SKILL.md`),
        journals: listDir("journal").map((n) => `journal/${n}`),
      });
    }
    case "warden_memory_read": {
      const dir = deps.config.agentMemoryDir;
      if (!dir || !existsSync(dir)) {
        return errorResult("agent-memory not mounted on Warden");
      }
      const rawPath = typeof args.path === "string" ? args.path : "";
      if (!rawPath) return errorResult("Missing required argument 'path'");
      syncAgentMemory(dir, false);
      const res = readMemoryFile(dir, rawPath);
      if ("error" in res) return errorResult(res.error);
      return jsonResult(res);
    }
    case "warden_daily_briefing_context": {
      return buildDailyBriefingContext(deps, args);
    }
    case "warden_propose_scope": {
      return proposeScope(deps, args);
    }
    case "warden_scope_list": {
      return listScope(deps, args);
    }
    default:
      return errorResult(`Unknown gateway tool: ${name}`);
  }
}

/** Coerces an array-typed arg into a trimmed string list (drops non-strings). */
function normalizePatterns(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string") out.push(item.trim());
  }
  return out;
}

/** A scope pattern must be a non-empty, single-line, absolute command path. */
function isValidPattern(pattern: string): boolean {
  if (pattern.length === 0) return false;
  if (pattern.includes("\n") || pattern.includes("\r")) return false;
  if (!pattern.startsWith("/")) return false;
  return true;
}

async function proposeScope(deps: Deps, args: Record<string, unknown>): Promise<CallToolResult> {
  const project = deps.callerId;
  const host = typeof args.host === "string" && args.host.trim() ? args.host.trim() : "derog-server";
  const rationale = typeof args.rationale === "string" ? args.rationale.trim() : "";
  if (!rationale) {
    return errorResult('Missing required argument "rationale": why is this scope extension needed?');
  }

  const add = normalizePatterns(args.add);
  const remove = normalizePatterns(args.remove);
  if (add.length === 0 && remove.length === 0) {
    return errorResult("Provide at least one command pattern in 'add' or 'remove'.");
  }
  for (const pattern of [...add, ...remove]) {
    if (!isValidPattern(pattern)) {
      return errorResult(
        `Invalid scope pattern "${pattern}": must start with '/', contain no newlines, and be non-empty.`
      );
    }
  }

  const expiresMinutes =
    typeof args.expires_minutes === "number" && args.expires_minutes > 0 ? args.expires_minutes : undefined;

  // Diff against the project's current active rules (for the operator to review).
  const active = await deps.store.listSshScopeRules(project, host);
  const activePatterns = new Set(active.map((r) => r.rule));
  const diff = {
    added: add.filter((p) => !activePatterns.has(p)),
    removed: remove.filter((p) => activePatterns.has(p)),
  };

  const tool = `scope_extend:${host}:${project}`;
  const started = await startApproval(
    deps,
    tool,
    { host, add, remove, expires_minutes: expiresMinutes, diff },
    rationale,
    { enabled: true, guard: "hitl", timeout_action: "deny", ttl_minutes: 30 }
  );
  return jsonResult({
    approval_id: started.approval_id,
    status: "pending",
    hint: "Call check_approval_status(approval_id) until it resolves.",
  });
}

async function listScope(deps: Deps, args: Record<string, unknown>): Promise<CallToolResult> {
  const project = deps.callerId;
  const host = typeof args.host === "string" && args.host.trim() ? args.host.trim() : "derog-server";
  const rules = await deps.store.listSshScopeRules(project, host);
  return jsonResult({
    project,
    host,
    updated_at: rules.length > 0 ? rules[rules.length - 1].created_at : new Date().toISOString(),
    rules: rules.map((r) => ({ id: r.id, pattern: r.rule, expires_at: r.expires_at })),
  });
}

const PLACEHOLDER_CALENDAR_RE =
  /\b(placeholder|platzhalter|blocker|fokuszeit|focus\s*time|hold|dns|out\s*of\s*office|busy|keine\s*termine)\b/i;

const ACTIVE_CALENDARS = [
  "calendar.roger_jaggi_gmail_com",
  "calendar.familie",
  "calendar.special",
  "calendar.geburtstage",
  "calendar.post",
  "calendar.feiertage_in_der_schweiz",
  "calendar.holidays_switzerland_bern",
];

function formatZurichDate(d: Date): string {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone: "Europe/Zurich",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(d);
}

function formatZurichTime(isoOrDate: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(isoOrDate)) return "Ganztägig";
  const d = new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) return isoOrDate;
  return new Intl.DateTimeFormat("de-CH", {
    timeZone: "Europe/Zurich",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);
}

async function buildDailyBriefingContext(
  deps: Deps,
  args: Record<string, unknown>
): Promise<CallToolResult> {
  const targetDate =
    typeof args.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(args.date.trim())
      ? args.date.trim()
      : formatZurichDate(new Date());
  const daysBack = Math.max(1, Math.min(typeof args.days_back === "number" ? args.days_back : 4, 7));

  const dir = deps.config.agentMemoryDir;
  if (dir && existsSync(dir)) {
    syncAgentMemory(dir, true);
  }

  // 1. Read previous days' journal/YYYY-MM-DD.md files (anti-repetition context)
  const priorJournals: { date: string; content: string }[] = [];
  let existingTodayJournal: string | null = null;
  if (dir && existsSync(dir)) {
    const todayFile = join(dir, "journal", `${targetDate}.md`);
    if (existsSync(todayFile) && statSync(todayFile).isFile()) {
      existingTodayJournal = readFileSync(todayFile, "utf8").slice(0, 16_000);
    }
    const baseMs = new Date(`${targetDate}T12:00:00Z`).getTime();
    for (let i = 1; i <= daysBack; i++) {
      const prevDate = formatZurichDate(new Date(baseMs - i * 86_400_000));
      const p = join(dir, "journal", `${prevDate}.md`);
      if (existsSync(p) && statSync(p).isFile()) {
        priorJournals.push({
          date: prevDate,
          content: readFileSync(p, "utf8").slice(0, 8_000),
        });
      }
    }
  }

  // 2. Fetch Home Assistant calendar events for targetDate
  const hassUrl = (deps.config.hassUrl ?? deps.configStore.getSetting("hass.url") ?? "").replace(/\/$/, "");
  const hassToken = deps.config.hassToken ?? deps.configStore.getSetting("hass.token") ?? "";
  const calendarEvents: {
    calendar: string;
    timeRange: string;
    summary: string;
    location?: string;
    description?: string;
    markdownLine: string;
  }[] = [];

  if (hassUrl && hassToken) {
    const startIso = `${targetDate}T00:00:00Z`;
    const endIso = `${targetDate}T23:59:59Z`;
    for (const cal of ACTIVE_CALENDARS) {
      try {
        const res = await fetch(
          `${hassUrl}/api/calendars/${encodeURIComponent(cal)}?start=${encodeURIComponent(startIso)}&end=${encodeURIComponent(endIso)}`,
          {
            headers: { Authorization: `Bearer ${hassToken}` },
            signal: AbortSignal.timeout(8_000),
          }
        );
        if (!res.ok) continue;
        const events = (await res.json()) as {
          summary?: string;
          start?: { dateTime?: string; date?: string };
          end?: { dateTime?: string; date?: string };
          location?: string;
          description?: string;
        }[];
        for (const ev of events) {
          const summary = (ev.summary ?? "").trim();
          if (!summary || PLACEHOLDER_CALENDAR_RE.test(summary)) continue;
          const rawStart = ev.start?.dateTime ?? ev.start?.date ?? "";
          const rawEnd = ev.end?.dateTime ?? ev.end?.date ?? "";
          const timeRange =
            ev.start?.date && !ev.start?.dateTime
              ? "Ganztägig"
              : `${formatZurichTime(rawStart)}–${formatZurichTime(rawEnd)}`;
          const peopleOrLoc = [ev.location?.trim(), extractPeopleHint(ev.description)]
            .filter(Boolean)
            .join(", ");
          const suffix = peopleOrLoc ? ` — ${peopleOrLoc}` : "";
          calendarEvents.push({
            calendar: cal.replace(/^calendar\./, ""),
            timeRange,
            summary,
            ...(ev.location ? { location: ev.location } : {}),
            ...(ev.description ? { description: ev.description.slice(0, 400) } : {}),
            markdownLine: `- **${timeRange}** — ${summary}${suffix}\n  - Notizen: `,
          });
        }
      } catch {
        /* ignore individual calendar errors */
      }
    }
    calendarEvents.sort((a, b) => a.timeRange.localeCompare(b.timeRange));
  }

  // 3. Read homelab deterministic ops digest snapshot + open GitHub issues
  let opsDigestSnapshot: Record<string, unknown> | null = null;
  const opsSnapshotPath = "/var/lib/warden/ops-digest-latest.json";
  if (existsSync(opsSnapshotPath)) {
    try {
      opsDigestSnapshot = JSON.parse(readFileSync(opsSnapshotPath, "utf8")) as Record<string, unknown>;
    } catch {
      opsDigestSnapshot = null;
    }
  }

  const secretBox = new SecretBox(deps.config.masterKey);
  // GitHub App installation token preferred (repo-restricted, ~60 min); the
  // shared PAT remains only as the deprecated fallback.
  const ghRepos = ["jaggr2/home-control-server-config", "jaggr2/rsearch"];
  let ghToken: string | null = null;
  try {
    ghToken = (await githubTokenFor(deps.configStore, ghRepos))?.token ?? null;
  } catch {
    ghToken = null;
  }
  if (!ghToken) {
    const ghCipher = deps.configStore.getSecret("GITHUB_SANDBOX_TOKEN");
    ghToken = ghCipher
      ? (() => {
          try {
            return secretBox.decrypt(ghCipher);
          } catch {
            return null;
          }
        })()
      : process.env.GITHUB_SANDBOX_TOKEN ?? process.env.GITHUB_TOKEN ?? null;
  }

  const githubIssues: { repo: string; number: number; title: string; labels: string[]; updatedAt: string; url: string }[] = [];
  if (ghToken) {
    for (const repo of ["jaggr2/home-control-server-config", "jaggr2/rsearch"]) {
      try {
        const res = await fetch(`https://api.github.com/repos/${repo}/issues?state=open&per_page=30`, {
          headers: {
            Authorization: `Bearer ${ghToken}`,
            Accept: "application/vnd.github+json",
            "User-Agent": "warden-gateway",
          },
          signal: AbortSignal.timeout(8_000),
        });
        if (!res.ok) continue;
        const rows = (await res.json()) as {
          number: number;
          title: string;
          labels?: { name?: string }[];
          updated_at?: string;
          html_url?: string;
          pull_request?: unknown;
        }[];
        for (const r of rows) {
          // Issue #96 is the permanent secops watch item — exclude from daily noise unless modified
          if (repo.endsWith("home-control-server-config") && r.number === 96) continue;
          githubIssues.push({
            repo,
            number: r.number,
            title: r.title,
            labels: (r.labels ?? []).map((l) => l.name ?? "").filter(Boolean),
            updatedAt: r.updated_at ?? "",
            url: r.html_url ?? "",
          });
        }
      } catch {
        /* ignore */
      }
    }
  }

  const pendingApprovals = await deps.store.listApprovals("pending");
  const globalUsage = deps.configStore.getGlobalUsageSummary();

  return jsonResult({
    date: targetDate,
    timezone: "Europe/Zurich",
    existingTodayJournal,
    priorJournals,
    calendarEvents,
    githubIssues,
    opsDigestSnapshot,
    wardenStatus: {
      pendingApprovals: pendingApprovals.map((a) => ({
        id: a.id,
        tool: a.tool,
        reason: a.reason,
        createdAt: a.created_at,
      })),
      llmCostTodayUsd: globalUsage.costTodayUsd,
      llmCostMonthUsd: globalUsage.costMonthUsd,
    },
  });
}

function extractPeopleHint(description: string | undefined): string {
  if (!description) return "";
  const emails = description.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) ?? [];
  const filtered = emails.filter((e) => !e.toLowerCase().includes("roger.jaggi"));
  return filtered.slice(0, 5).join(", ");
}
