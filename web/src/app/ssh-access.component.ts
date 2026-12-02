import { Component, computed, DestroyRef, inject, signal } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import { RouterLink } from '@angular/router';
import { ApiService } from './api.service';
import type { SshScope, SshSession } from './models';

/** Pull a readable message out of the API's `{ error }` JSON bodies. */
function describeError(err: unknown): string {
  if (err instanceof HttpErrorResponse) {
    const body = err.error as { error?: unknown; detail?: unknown } | string | null;
    const detail =
      body && typeof body === 'object'
        ? [body.error, body.detail].find((v): v is string => typeof v === 'string')
        : typeof body === 'string' && body
          ? body
          : undefined;
    return detail ? `${detail} (HTTP ${err.status})` : err.message || `HTTP ${err.status}`;
  }
  return err instanceof Error ? err.message : String(err);
}

type RangeId = '24h' | '7d' | '30d' | 'all';
type Tab = 'sessions' | 'scope';

const RANGE_HOURS: Record<Exclude<RangeId, 'all'>, number> = { '24h': 24, '7d': 168, '30d': 720 };

/** ISO instant for a quick-range filter; `all` means "no lower bound". */
function sinceFor(range: RangeId): string | undefined {
  if (range === 'all') return undefined;
  return new Date(Date.now() - RANGE_HOURS[range] * 3600_000).toISOString();
}

/**
 * SSH Access — read-only visibility for Warden-issued SSH certificates.
 *
 * Sessions come from the `ssh_sessions` registry (one row per approval/cert),
 * scope from `/api/ssh-scope/:project` (the exact JSON the host's
 * `warden-scope-sync` renders). Both are history/state views: grants happen
 * through HITL approvals, scope changes through `warden_propose_scope`.
 */
@Component({
  selector: 'app-ssh-access',
  standalone: true,
  imports: [FormsModule, RouterLink],
  template: `
    <div class="page">
      <h2 class="page-title">SSH Access</h2>
      <p class="page-subtitle">
        Temporal SSH access to hosts — one short-lived certificate per <code>ssh_access:*</code> approval,
        minted against a mandatory reason and recorded end-to-end by the host-side recorder. Requests are
        reviewed under <a routerLink="/approvals">HITL Approvals</a>; this view is read-only.
      </p>

      <div class="row tabs">
        <button class="btn-ghost" [class.active]="tab() === 'sessions'" (click)="setTab('sessions')">
          Sessions
        </button>
        <button class="btn-ghost" [class.active]="tab() === 'scope'" (click)="setTab('scope')">Scope</button>
      </div>

      @if (authError()) {
        <p class="error">Authentication required - this UI is behind Authelia forward-auth.</p>
      }
      @if (loadError()) {
        <div class="banner error-banner">{{ loadError() }}</div>
      }

      @if (tab() === 'sessions') {
        <div class="header-row">
          <div class="row">
            <label>Project</label>
            <select [ngModel]="project()" (ngModelChange)="setProject($event)">
              <option value="">all projects</option>
              @for (p of projects(); track p) {
                <option [value]="p">{{ p }}</option>
              }
            </select>

            <label>Status</label>
            <select [ngModel]="status()" (ngModelChange)="status.set($event)">
              <option value="">any</option>
              @for (s of statuses; track s) {
                <option [value]="s">{{ s }}</option>
              }
            </select>

            <label>Since</label>
            @for (r of ranges; track r.id) {
              <button class="btn-ghost" [class.active]="range() === r.id" (click)="setRange(r.id)">
                {{ r.label }}
              </button>
            }
          </div>
          <button class="btn-ghost" [disabled]="loading()" (click)="reload()">Refresh</button>
        </div>

        <table>
          <thead>
            <tr>
              <th>Project</th>
              <th>Host / principal</th>
              <th>Status</th>
              <th>Session</th>
              <th>Exit</th>
              <th>Cmds</th>
              <th>Summary</th>
              <th>Issued</th>
            </tr>
          </thead>
          <tbody>
            @for (s of visible(); track s.id) {
              <tr
                [class]="s.id === selectedId() ? 'clickable selected' : 'clickable'"
                tabindex="0"
                (click)="select(s.id)"
                (keydown.enter)="select(s.id)"
              >
                <td class="mono">{{ s.project }}</td>
                <td>
                  <div class="mono">{{ s.host }}</div>
                  <div class="muted mono small">{{ s.principal }}</div>
                </td>
                <td><span [class]="statusClass(s.status)">{{ s.status }}</span></td>
                <td class="small">
                  @if (s.session_start) {
                    {{ fmtDuration(s.session_start, s.session_end) }}
                    <div class="muted mono">{{ fmtTs(s.session_start) }}</div>
                  } @else {
                    <span class="muted">not used</span>
                  }
                </td>
                <td class="mono">{{ s.exit_code ?? '—' }}</td>
                <td class="mono">{{ s.command_count ?? '—' }}</td>
                <td class="summary" [title]="s.summary || ''">{{ s.summary || '—' }}</td>
                <td class="muted mono small">{{ fmtTs(s.issued_at) }}</td>
              </tr>
            } @empty {
              <tr>
                <td colspan="8" class="muted">
                  <strong>No SSH sessions</strong>
                  <div>
                    Sessions appear here when an agent redeems an approved <span class="mono">ssh_access:*</span>
                    request via the <span class="mono">/ssh-creds</span> broker.
                  </div>
                </td>
              </tr>
            }
          </tbody>
        </table>

        @if (selected(); as s) {
          <div class="card detail">
            <div class="detail-head">
              <div>
                <h3 class="mono">{{ s.id }}</h3>
                <div class="muted">{{ s.project }} · {{ s.host }}</div>
              </div>
              <span [class]="statusClass(s.status)">{{ s.status }}</span>
            </div>

            <div class="kv">
              <div>
                <div class="k">Approval ID</div>
                <div class="mono">{{ s.id }}</div>
              </div>
              <div>
                <div class="k">Principal</div>
                <div class="mono">{{ s.principal }}</div>
              </div>
              <div>
                <div class="k">Host</div>
                <div class="mono">{{ s.host }}</div>
              </div>
              <div>
                <div class="k">Cert serial</div>
                <div class="mono">{{ s.cert_serial || '—' }}</div>
              </div>
              <div>
                <div class="k">Issued</div>
                <div>{{ fmtTs(s.issued_at) }}</div>
              </div>
              <div>
                <div class="k">Cert valid until</div>
                <div>{{ fmtTs(s.valid_before) }}</div>
              </div>
              <div>
                <div class="k">Session start</div>
                <div>{{ fmtTs(s.session_start) }}</div>
              </div>
              <div>
                <div class="k">Session end</div>
                <div>{{ fmtTs(s.session_end) }}</div>
              </div>
              <div>
                <div class="k">Duration</div>
                <div>{{ fmtDuration(s.session_start, s.session_end) }}</div>
              </div>
              <div>
                <div class="k">Exit code</div>
                <div class="mono">{{ s.exit_code ?? '—' }}</div>
              </div>
              <div>
                <div class="k">Commands</div>
                <div class="mono">{{ s.command_count ?? '—' }}</div>
              </div>
              <div>
                <div class="k">Cert window</div>
                <div>{{ certUse(s) }}</div>
              </div>
            </div>

            <div class="k">Summary</div>
            <p class="summary-full">{{ s.summary || 'No summary reported by the recorder.' }}</p>

            <div class="k">Transcript</div>
            @if (s.transcript_ref; as ref) {
              <div class="transcript">
                <code class="path">{{ ref }}</code>
                <button class="btn-ghost small" (click)="copyPath(ref)">
                  {{ copied() === ref ? 'copied' : 'copy' }}
                </button>
              </div>
              <p class="hint">
                Raw transcripts live on the host at this path (root-only, rotated) — Warden keeps the summary
                and this reference only.
              </p>
            } @else {
              <p class="muted">No transcript path reported yet.</p>
            }
          </div>
        }
      }

      @if (tab() === 'scope') {
        <div class="header-row">
          <div class="row">
            <label>Project</label>
            <select [ngModel]="scopeProject()" (ngModelChange)="loadScope($event)">
              @for (p of projects(); track p) {
                <option [value]="p">{{ p }}</option>
              }
            </select>
          </div>
          <button class="btn-ghost" [disabled]="scopeLoading()" (click)="loadScope(scopeProject())">
            Refresh
          </button>
        </div>

        <div class="note">
          Scope changes only via the <code>warden_propose_scope</code> MCP tool with HITL approval; this view
          is read-only. The host converges on the rendered scope within one <code>warden-scope-sync</code>
          tick (≈5 min) or at the next session start.
        </div>

        @if (scopeError()) {
          <div class="banner error-banner">{{ scopeError() }}</div>
        }

        @if (!projects().length) {
          <p class="muted">No projects registered yet — scope appears once a project exists.</p>
        } @else {
          @if (scopeLoading() && !scope()) {
            <p class="muted">Loading…</p>
          } @else if (scope(); as sc) {
            <table>
              <thead>
                <tr>
                  <th>Pattern (allowlisted argv)</th>
                  <th>Expires</th>
                  <th>Rule</th>
                </tr>
              </thead>
              <tbody>
                @for (r of sc.rules; track r.id) {
                  <tr>
                    <td class="mono">{{ r.pattern }}</td>
                    <td>
                      @if (r.expires_at) {
                        {{ fmtTs(r.expires_at) }}
                      } @else {
                        <span class="badge">permanent</span>
                      }
                    </td>
                    <td class="muted mono small">{{ r.id }}</td>
                  </tr>
                } @empty {
                  <tr>
                    <td colspan="3" class="muted">
                      No active rules for this project — every <span class="mono">warden-run</span> invocation
                      will be denied.
                    </td>
                  </tr>
                }
              </tbody>
            </table>
            <p class="muted small">
              Active rules only (expired and revoked excluded) · project <span class="mono">{{ sc.project }}</span>
              · updated {{ fmtTs(sc.updated_at) }}
            </p>
          } @else {
            <p class="muted">Select a project to view its active scope.</p>
          }
        }
      }
    </div>
  `,
  styles: `
    h2, h3 { font-family: var(--font-sans); }
    .row { display: flex; gap: var(--sp-2); align-items: center; flex-wrap: wrap; margin: var(--sp-3) 0; }
    .tabs { margin-bottom: var(--sp-2); }
    .header-row {
      display: flex; justify-content: space-between; align-items: center;
      gap: var(--sp-3); margin: var(--sp-3) 0; flex-wrap: wrap;
    }
    button.btn-ghost {
      font: inherit; font-weight: 600; background: transparent; color: var(--accent-strong);
      border: 1px solid var(--border-strong); border-radius: var(--r-sm);
      padding: var(--sp-2) var(--sp-3); cursor: pointer;
    }
    button.btn-ghost.active { background: var(--accent-bg); border-color: var(--accent); }
    button.btn-ghost:disabled { opacity: 0.5; cursor: not-allowed; }
    .error { color: var(--danger-text); }
    .banner { padding: 10px 14px; border-radius: 8px; margin-bottom: 16px; }
    .error-banner {
      background: color-mix(in srgb, var(--danger-graphic) 15%, transparent);
      border: 1px solid var(--danger-text); color: var(--danger-text);
    }
    tr.clickable { cursor: pointer; }
    tr.selected td { background: var(--accent-bg); }
    .small { font-size: var(--fs-xs); }
    .summary { max-width: 260px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .detail-head { display: flex; justify-content: space-between; align-items: flex-start; gap: var(--sp-3); }
    .detail-head h3 { margin: 0 0 var(--sp-1); font-size: var(--fs-md); }
    .kv {
      display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
      gap: var(--sp-3); margin: var(--sp-4) 0;
    }
    .k {
      color: var(--text-muted); font-size: var(--fs-xs); font-weight: 600;
      letter-spacing: 0.05em; text-transform: uppercase; margin-bottom: 2px;
    }
    .summary-full { margin: 0 0 var(--sp-4); white-space: pre-wrap; }
    .transcript { display: flex; align-items: center; gap: var(--sp-2); flex-wrap: wrap; }
    .path {
      font-family: var(--font-mono); font-size: var(--fs-xs); background: var(--bg-inset);
      border: 1px solid var(--border-strong); border-radius: var(--r-sm);
      padding: var(--sp-1) var(--sp-2); word-break: break-all;
    }
    .hint { color: var(--text-muted); font-size: var(--fs-xs); margin: var(--sp-2) 0 0; }
    .note {
      border: 1px solid var(--warn-graphic); border-left-width: 3px; border-radius: var(--r-sm);
      background: color-mix(in srgb, var(--warn-graphic) 10%, transparent);
      padding: var(--sp-3); margin: var(--sp-3) 0; font-size: var(--fs-sm);
    }
  `,
})
export class SshAccessComponent {
  private api = inject(ApiService);
  private destroyRef = inject(DestroyRef);
  private copyTimer: ReturnType<typeof setTimeout> | null = null;

  readonly ranges: { id: RangeId; label: string }[] = [
    { id: '24h', label: '24h' },
    { id: '7d', label: '7d' },
    { id: '30d', label: '30d' },
    { id: 'all', label: 'all' },
  ];
  readonly statuses = ['issued', 'started', 'ended', 'expired-unused'];

  readonly tab = signal<Tab>('sessions');

  readonly sessions = signal<SshSession[]>([]);
  readonly projects = signal<string[]>([]);
  readonly project = signal('');
  readonly status = signal('');
  readonly range = signal<RangeId>('7d');
  readonly loading = signal(false);
  readonly loadError = signal<string | null>(null);
  readonly authError = signal(false);
  readonly selectedId = signal<string | null>(null);
  readonly copied = signal<string | null>(null);

  readonly scopeProject = signal('');
  readonly scope = signal<SshScope | null>(null);
  readonly scopeLoading = signal(false);
  readonly scopeError = signal<string | null>(null);

  /** Status filtering is client-side: the API filters by project/since only. */
  readonly visible = computed(() => {
    const status = this.status();
    return status ? this.sessions().filter((s) => s.status === status) : this.sessions();
  });

  readonly selected = computed(
    () => this.sessions().find((s) => s.id === this.selectedId()) ?? null,
  );

  constructor() {
    void this.bootstrap();
    this.destroyRef.onDestroy(() => {
      if (this.copyTimer !== null) clearTimeout(this.copyTimer);
    });
  }

  private async bootstrap() {
    await this.loadProjects();
    await this.reload();
    const first = this.project() || this.projects()[0] || '';
    if (first) this.scopeProject.set(first);
  }

  /** Project list is the shared sandbox/project registry (`/api/sandboxes`). */
  private async loadProjects() {
    try {
      const res = await this.api.listSandboxes();
      this.mergeProjects(res.sandboxes.map((s) => s.slug));
    } catch {
      // Sessions still name their projects; the registry is a nicer superset.
    }
  }

  private mergeProjects(extra: string[]) {
    this.projects.update((cur) => [...new Set([...cur, ...extra])].sort());
  }

  async reload() {
    this.loading.set(true);
    try {
      const res = await this.api.sshSessions({
        since: sinceFor(this.range()),
        project: this.project() || undefined,
        limit: 200,
      });
      this.sessions.set(res.sessions);
      this.mergeProjects(res.sessions.map((s) => s.project));
      this.loadError.set(null);
      this.authError.set(false);
      const selected = this.selectedId();
      if (selected && !res.sessions.some((s) => s.id === selected)) this.selectedId.set(null);
    } catch (err) {
      this.authError.set(this.api.authError);
      this.loadError.set(this.api.authError ? null : describeError(err));
    } finally {
      this.loading.set(false);
    }
  }

  setProject(project: string) {
    this.project.set(project);
    void this.reload();
  }

  setRange(range: RangeId) {
    this.range.set(range);
    void this.reload();
  }

  select(id: string) {
    this.selectedId.set(this.selectedId() === id ? null : id);
  }

  setTab(tab: Tab) {
    this.tab.set(tab);
    if (tab !== 'scope') return;
    const project = this.scopeProject() || this.project() || this.projects()[0] || '';
    if (project && this.scope()?.project !== project) void this.loadScope(project);
  }

  async loadScope(project: string) {
    if (!project) return;
    this.scopeProject.set(project);
    if (this.scope()?.project !== project) this.scope.set(null);
    this.scopeLoading.set(true);
    this.scopeError.set(null);
    try {
      this.scope.set(await this.api.sshScope(project));
    } catch (err) {
      this.scope.set(null);
      this.scopeError.set(describeError(err));
    } finally {
      this.scopeLoading.set(false);
    }
  }

  async copyPath(text: string) {
    if (!navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(text);
      this.copied.set(text);
      if (this.copyTimer !== null) clearTimeout(this.copyTimer);
      this.copyTimer = setTimeout(() => this.copied.set(null), 1500);
    } catch {
      // Clipboard permission denied - the path is still selectable text.
    }
  }

  statusClass(status: string): string {
    switch (status) {
      case 'issued':
        return 'badge info';
      case 'started':
        return 'badge warn';
      case 'ended':
        return 'badge ok';
      default:
        return 'badge';
    }
  }

  /** ISO UTC instants, rendered the same way as the audit log. */
  fmtTs(ts: string | null): string {
    return ts ? `${ts.slice(0, 16).replace('T', ' ')} UTC` : '—';
  }

  fmtDuration(from: string | null, to: string | null): string {
    if (!from) return '—';
    if (!to) return 'open';
    const ms = Date.parse(to) - Date.parse(from);
    if (!Number.isFinite(ms) || ms < 0) return '—';
    const total = Math.round(ms / 1000);
    const s = total % 60;
    const m = Math.floor(total / 60);
    if (m < 60) return m > 0 ? `${m}m ${String(s).padStart(2, '0')}s` : `${s}s`;
    return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
  }

  /** Was the cert redeemed inside its own validity window? */
  certUse(s: SshSession): string {
    if (!s.session_start) return 'not used (issued only)';
    return s.session_start <= s.valid_before ? 'used within window' : 'used after expiry';
  }
}
