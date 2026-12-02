import type Database from "better-sqlite3";
import type {
  ApprovalRow,
  AuditFilter,
  AuditRow,
  NewApprovalRow,
  NewAuditRow,
  SetApprovalStatusOptions,
  SshScopeRuleRow,
  SshSessionFilter,
  SshSessionRow,
  Store,
} from "./types";

const APPROVAL_COLUMNS =
  "id, tool, args, reason, status, timeout_action, ttl_minutes, created_at, expires_at, result, hermes_message_key, hermes_user_id";

function rowToApproval(row: Record<string, unknown>): ApprovalRow {
  return {
    id: String(row.id),
    tool: String(row.tool),
    args: String(row.args),
    reason: String(row.reason),
    status: row.status as ApprovalRow["status"],
    timeout_action: (row.timeout_action as ApprovalRow["timeout_action"]) ?? null,
    ttl_minutes: row.ttl_minutes == null ? null : Number(row.ttl_minutes),
    created_at: String(row.created_at),
    expires_at: row.expires_at == null ? null : String(row.expires_at),
    result: row.result == null ? null : String(row.result),
    hermes_message_key: row.hermes_message_key == null ? null : String(row.hermes_message_key),
    hermes_user_id: row.hermes_user_id == null ? null : String(row.hermes_user_id),
  };
}

function rowToAudit(row: Record<string, unknown>): AuditRow {
  return {
    id: Number(row.id),
    ts: String(row.ts),
    caller_id: String(row.caller_id),
    tool: String(row.tool),
    args: String(row.args),
    reason: row.reason == null ? null : String(row.reason),
    decision: row.decision as AuditRow["decision"],
    approved_by: row.approved_by == null ? null : String(row.approved_by),
    upstream_status: row.upstream_status == null ? null : String(row.upstream_status),
    expires_at: row.expires_at == null ? null : String(row.expires_at),
  };
}

function rowToSshSession(row: Record<string, unknown>): SshSessionRow {
  return {
    id: String(row.id),
    project: String(row.project),
    host: String(row.host),
    principal: String(row.principal),
    cert_serial: row.cert_serial == null ? null : String(row.cert_serial),
    issued_at: String(row.issued_at),
    valid_before: String(row.valid_before),
    session_start: row.session_start == null ? null : String(row.session_start),
    session_end: row.session_end == null ? null : String(row.session_end),
    exit_code: row.exit_code == null ? null : Number(row.exit_code),
    command_count: row.command_count == null ? null : Number(row.command_count),
    summary: row.summary == null ? null : String(row.summary),
    transcript_ref: row.transcript_ref == null ? null : String(row.transcript_ref),
    status: String(row.status),
  };
}

function rowToSshScopeRule(row: Record<string, unknown>): SshScopeRuleRow {
  return {
    id: String(row.id),
    project: String(row.project),
    host: String(row.host),
    rule: String(row.rule),
    created_at: String(row.created_at),
    created_by: row.created_by == null ? null : String(row.created_by),
    expires_at: row.expires_at == null ? null : String(row.expires_at),
    revoked_at: row.revoked_at == null ? null : String(row.revoked_at),
  };
}

/** Operational store (audit + approvals) over SQLite. */
export class SqliteStore implements Store {
  constructor(private db: Database.Database) {}

  insertAudit(row: NewAuditRow): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO audit (ts, caller_id, tool, args, reason, decision, approved_by, upstream_status, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.ts ?? new Date().toISOString(),
        row.caller_id,
        row.tool,
        row.args,
        row.reason ?? null,
        row.decision,
        row.approved_by ?? null,
        row.upstream_status ?? null,
        row.expires_at ?? null
      );
    return Promise.resolve();
  }

  queryAudit(filter: AuditFilter): Promise<AuditRow[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.tool !== undefined) {
      clauses.push("tool = ?");
      params.push(filter.tool);
    }
    if (filter.since !== undefined) {
      clauses.push("ts >= ?");
      params.push(filter.since);
    }
    if (filter.caller_id !== undefined) {
      clauses.push("caller_id = ?");
      params.push(filter.caller_id);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const limit = filter.limit ?? 100;
    const rows = this.db
      .prepare(`SELECT * FROM audit${where} ORDER BY id DESC LIMIT ?`)
      .all(...params, limit) as Record<string, unknown>[];
    return Promise.resolve(rows.map(rowToAudit));
  }

  createApproval(row: NewApprovalRow): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO approvals (${APPROVAL_COLUMNS})
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.id,
        row.tool,
        row.args,
        row.reason,
        row.status ?? "pending",
        row.timeout_action,
        row.ttl_minutes,
        row.created_at,
        row.expires_at,
        row.result ?? null,
        row.hermes_message_key ?? null,
        row.hermes_user_id ?? null
      );
    return Promise.resolve();
  }

  getApproval(id: string): Promise<ApprovalRow | undefined> {
    const row = this.db
      .prepare(`SELECT ${APPROVAL_COLUMNS} FROM approvals WHERE id = ?`)
      .get(id) as Record<string, unknown> | undefined;
    return Promise.resolve(row ? rowToApproval(row) : undefined);
  }

  setApprovalStatus(
    id: string,
    status: ApprovalRow["status"],
    opts?: SetApprovalStatusOptions
  ): Promise<void> {
    this.db
      .prepare(
        `UPDATE approvals
         SET status = ?,
             hermes_user_id = COALESCE(?, hermes_user_id),
             result = COALESCE(?, result)
         WHERE id = ?`
      )
      .run(status, opts?.hermesUserId ?? null, opts?.result ?? null, id);
    return Promise.resolve();
  }

  claimApprovalResult(id: string, sentinel: string): Promise<boolean> {
    const res = this.db
      .prepare(
        `UPDATE approvals
         SET result = ?
         WHERE id = ? AND status IN ('approved', 'denied') AND result IS NULL`
      )
      .run(sentinel, id);
    return Promise.resolve(res.changes > 0);
  }

  setApprovalResult(id: string, result: string): Promise<void> {
    this.db.prepare(`UPDATE approvals SET result = ? WHERE id = ?`).run(result, id);
    return Promise.resolve();
  }

  setApprovalHermesKey(id: string, messageKey: string): Promise<void> {
    this.db.prepare(`UPDATE approvals SET hermes_message_key = ? WHERE id = ?`).run(messageKey, id);
    return Promise.resolve();
  }

  listApprovals(status?: ApprovalRow["status"]): Promise<ApprovalRow[]> {
    const rows = (
      status
        ? this.db
            .prepare(`SELECT ${APPROVAL_COLUMNS} FROM approvals WHERE status = ? ORDER BY created_at DESC LIMIT 100`)
            .all(status)
        : this.db
            .prepare(`SELECT ${APPROVAL_COLUMNS} FROM approvals ORDER BY created_at DESC LIMIT 100`)
            .all()
    ) as Record<string, unknown>[];
    return Promise.resolve(rows.map(rowToApproval));
  }

  // SSH sessions ----------------------------------------------------------------
  insertSshSession(row: SshSessionRow): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO ssh_sessions (
           id, project, host, principal, cert_serial, issued_at, valid_before,
           session_start, session_end, exit_code, command_count, summary, transcript_ref, status
         ) VALUES (
           @id, @project, @host, @principal, @certSerial, @issuedAt, @validBefore,
           @sessionStart, @sessionEnd, @exitCode, @commandCount, @summary, @transcriptRef, @status
         )
         ON CONFLICT(id) DO UPDATE SET
           project = @project, host = @host, principal = @principal, cert_serial = @certSerial,
           issued_at = @issuedAt, valid_before = @validBefore,
           session_start = @sessionStart, session_end = @sessionEnd, exit_code = @exitCode,
           command_count = @commandCount, summary = @summary, transcript_ref = @transcriptRef,
           status = @status`
      )
      .run({
        id: row.id,
        project: row.project,
        host: row.host,
        principal: row.principal,
        certSerial: row.cert_serial,
        issuedAt: row.issued_at,
        validBefore: row.valid_before,
        sessionStart: row.session_start,
        sessionEnd: row.session_end,
        exitCode: row.exit_code,
        commandCount: row.command_count,
        summary: row.summary,
        transcriptRef: row.transcript_ref,
        status: row.status,
      });
    return Promise.resolve();
  }

  getSshSession(id: string): Promise<SshSessionRow | undefined> {
    const row = this.db.prepare("SELECT * FROM ssh_sessions WHERE id = ?").get(id) as
      | Record<string, unknown>
      | undefined;
    return Promise.resolve(row ? rowToSshSession(row) : undefined);
  }

  updateSshSession(id: string, patch: Partial<SshSessionRow>): Promise<void> {
    const columns: Record<string, string> = {
      project: "project",
      host: "host",
      principal: "principal",
      cert_serial: "cert_serial",
      issued_at: "issued_at",
      valid_before: "valid_before",
      session_start: "session_start",
      session_end: "session_end",
      exit_code: "exit_code",
      command_count: "command_count",
      summary: "summary",
      transcript_ref: "transcript_ref",
      status: "status",
    };
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const [key, col] of Object.entries(columns)) {
      const value = patch[key as keyof SshSessionRow];
      if (value !== undefined) {
        sets.push(`${col} = ?`);
        params.push(value);
      }
    }
    if (sets.length === 0) return Promise.resolve();
    params.push(id);
    this.db.prepare(`UPDATE ssh_sessions SET ${sets.join(", ")} WHERE id = ?`).run(...params);
    return Promise.resolve();
  }

  listSshSessions(filter: SshSessionFilter = {}): Promise<SshSessionRow[]> {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (filter.since !== undefined) {
      clauses.push("issued_at >= ?");
      params.push(filter.since);
    }
    if (filter.project !== undefined) {
      clauses.push("project = ?");
      params.push(filter.project);
    }
    const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
    const limit = filter.limit ?? 100;
    const rows = this.db
      .prepare(`SELECT * FROM ssh_sessions${where} ORDER BY issued_at DESC LIMIT ?`)
      .all(...params, limit) as Record<string, unknown>[];
    return Promise.resolve(rows.map(rowToSshSession));
  }

  // SSH scope rules -------------------------------------------------------------
  insertSshScopeRule(row: SshScopeRuleRow): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO ssh_scope_rules (id, project, host, rule, created_at, created_by, expires_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(row.id, row.project, row.host, row.rule, row.created_at, row.created_by, row.expires_at, row.revoked_at);
    return Promise.resolve();
  }

  listSshScopeRules(project: string, host?: string): Promise<SshScopeRuleRow[]> {
    const now = new Date().toISOString();
    const rows = (
      host
        ? this.db
            .prepare(
              `SELECT * FROM ssh_scope_rules
               WHERE project = ? AND host = ? AND revoked_at IS NULL
                 AND (expires_at IS NULL OR expires_at > ?)
               ORDER BY created_at ASC`
            )
            .all(project, host, now)
        : this.db
            .prepare(
              `SELECT * FROM ssh_scope_rules
               WHERE project = ? AND revoked_at IS NULL
                 AND (expires_at IS NULL OR expires_at > ?)
               ORDER BY created_at ASC`
            )
            .all(project, now)
    ) as Record<string, unknown>[];
    return Promise.resolve(rows.map(rowToSshScopeRule));
  }

  revokeSshScopeRules(project: string, host: string, rules: string[]): Promise<void> {
    if (rules.length === 0) return Promise.resolve();
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      `UPDATE ssh_scope_rules SET revoked_at = ?
       WHERE project = ? AND host = ? AND rule = ? AND revoked_at IS NULL`
    );
    this.db.transaction(() => {
      for (const rule of rules) stmt.run(now, project, host, rule);
    })();
    return Promise.resolve();
  }
}
