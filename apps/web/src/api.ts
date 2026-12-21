export interface BindingPermissions {
  read: boolean;
  write_docs: boolean;
  handoff: boolean;
  mail: boolean;
  lease: boolean;
  ask_peer: boolean;
  accept_peer: boolean;
}

export interface SpaceItem {
  id: number;
  slug: string;
  name: string;
  description: string;
  git_remote_url: string;
  created_at: string;
  updated_at: string;
  active_agents?: number;
  doc_count?: number;
  handoff_count?: number;
  active_leases?: number;
}

export interface AgentTokenResponse {
  token: string;
  env_var: string;
}

export interface AgentItem {
  agent_uid: string;
  env_var: string;
  id: number;
  name: string;
  display_name: string;
  tool_type: string;
  machine_label: string;
  owner_label: string;
  token_prefix: string;
  revoked_at: string | null;
  last_seen_at: string | null;
  created_at: string;
}

export interface BindingItem {
  agent_uid: string;
  id: number;
  space_id: number;
  agent_id: number;
  space_slug: string;
  space_name?: string;
  agent_name: string;
  agent_display_name?: string;
  display_name?: string;
  tool_type: string;
  machine_label: string;
  revoked_at: string | null;
  enabled: boolean;
  auto_approve_peer?: boolean;
  permissions: BindingPermissions;
  updated_at: string;
}

export interface OnlineResponderItem {
  agent_uid: string;
  agent_id: number;
  agent_name: string;
  display_name: string;
  space_slug: string;
  mode: string;
  reply_mode: string;
  backend: string;
  machine: string;
  version?: string;
  bundle_sha256?: string;
  skill_outdated?: boolean;
  connected_at: string;
  last_heartbeat_at: string;
}

export interface TaskItem {
  id: number;
  slug: string;
  title: string;
  status: "open" | "in_progress" | "blocked" | "done";
  owner_agent: string | null;
  git_branch: string | null;
  summary: string;
  updated_by: string;
  updated_at: string;
}

export interface DocItem {
  id: number;
  path_key: string;
  doc_type: "spec" | "contract" | "decision" | "pitfall" | "note";
  title: string;
  content_md: string;
  task_slug: string | null;
  git_ref: string | null;
  git_commit: string | null;
  git_rel_path: string;
  status: "active" | "superseded" | "archived";
  pinned: number;
  version: number;
  updated_by: string;
  updated_at: string;
}

export interface HandoffItem {
  id: number;
  space_slug?: string;
  task_slug: string | null;
  title: string;
  from_agent: string;
  to_agent: string;
  git_branch: string;
  git_commit: string;
  pr_url: string;
  done_summary: string;
  verification_status: string;
  key_decisions: string[];
  dead_ends: string[];
  risks: string[];
  next_entry_points: string[];
  repo_commit: string | null;
  git_rel_path: string;
  status: string;
  acked_by: string | null;
  acked_at: string | null;
  created_at: string;
}

export interface MessageItem {
  from_agent_uid: string;
  to_agent_uid: string | null;
  id: number;
  thread_id: string;
  from_agent: string;
  to_agent: string;
  kind: "note" | "question" | "answer" | "alert";
  subject: string;
  body_md: string;
  task_slug: string | null;
  git_commit: string | null;
  status: string;
  created_at: string;
}

export interface LeaseItem {
  agent_uid: string;
  id: number;
  space_slug?: string;
  agent_name: string;
  tool_type: string;
  resource_pattern: string;
  task_slug: string | null;
  note: string;
  created_at: string;
  expires_at: string;
}

export interface PeerQueryItem {
  from_agent_uid?: string;
  target_agent_uid?: string;
  id: string;
  from_agent: string;
  target_agent: string;
  question: string;
  context_hint: string;
  status: string;
  answer_md: string;
  files_read: string[];
  redacted_count: number;
  error_message: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface PendingPeerApprovalItem {
  from_agent_uid?: string;
  target_agent_uid?: string;
  id: string;
  space_slug: string;
  from_agent: string;
  target_agent: string;
  question: string;
  context_hint: string;
  created_at: string;
}

export interface AuditLogItem {
  id: number;
  space_slug: string;
  agent_name: string;
  action: string;
  outcome: string;
  detail_json: string;
  duration_ms: number;
  created_at: string;
}

export interface GitCommitFileChange {
  path: string;
  status: "A" | "M" | "D";
  additions: number;
  deletions: number;
}

export interface GitCommitInfo {
  hash: string;
  short_hash: string;
  author: string;
  date: string;
  subject: string;
  parents?: string[];
  refs?: string[];
  files?: GitCommitFileChange[];
}

export interface PairingRequestItem {
  id: number;
  code: string;
  agent_name: string;
  display_name: string;
  tool_type: string;
  machine_label: string;
  space_slug: string;
  status: string;
  created_at: string;
  expires_at: string;
}

export interface SpaceInviteItem {
  id: number;
  token_prefix: string;
  label: string;
  preset: string;
  permissions: BindingPermissions;
  max_uses: number;
  used_count: number;
  expires_at: string;
  revoked_at: string | null;
  created_at: string;
  active: boolean;
  status: "active" | "revoked" | "expired" | "exhausted";
}

export interface CircuitBreakerConfig {
  max_per_window: number;
  window_minutes: number;
  max_consecutive_failures: number;
  cooldown_minutes: number;
}

export interface TrippedBreakerItem {
  agent_uid: string;
  space_slug: string;
  agent_name: string;
  reason: string;
  tripped_at: string;
  expires_at: string;
  remaining_seconds: number;
}

export interface CircuitBreakerStatus {
  config: CircuitBreakerConfig;
  tripped: TrippedBreakerItem[];
  in_flight: Array<{
    from_agent_uid: string;
    target_agent_uid: string;
    space_slug: string;
    from_agent: string;
    target_agent: string;
    started_at: string;
  }>;
}

export interface OverviewResponse {
  emergency_read_only: boolean;
  dlp_mode: "block" | "redact" | "off";
  total_handoffs: number;
  total_docs: number;
  circuit_breaker: CircuitBreakerStatus;
  spaces: SpaceItem[];
  agents: AgentItem[];
  online_responders: OnlineResponderItem[];
  active_leases: LeaseItem[];
  recent_handoffs: HandoffItem[];
  recent_audit: AuditLogItem[];
  pending_pairings: PairingRequestItem[];
  pending_peer_approvals?: PendingPeerApprovalItem[];
}

export interface SpaceDetailResponse {
  space: SpaceItem;
  tasks: TaskItem[];
  docs: DocItem[];
  handoffs: HandoffItem[];
  messages: MessageItem[];
  leases: LeaseItem[];
  peer_queries: PeerQueryItem[];
  bindings: BindingItem[];
  all_agents: AgentItem[];
  active_invites_count: number;
  git_log: GitCommitInfo[];
  online_responders: OnlineResponderItem[];
}

export class ApiError extends Error {
  status: number;
  code?: string;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/api${path}`, {
    ...init,
    credentials: "include",
    headers: {
      "Content-Type": "application/json",
      ...(init?.headers ?? {}),
    },
  });
  const text = await res.text();
  let data: Record<string, unknown> | null = null;
  try {
    data = text ? (JSON.parse(text) as Record<string, unknown>) : null;
  } catch {
    data = null;
  }
  if (!res.ok) {
    const rawMsg = typeof data?.error === "string" ? data.error : "";
    const code = typeof data?.code === "string" ? data.code : undefined;
    const isHtmlOrEmpty = !rawMsg || /^\s*<!doctype|^\s*<html/i.test(rawMsg);
    const fallback =
      res.status === 401
        ? "Authentication required"
        : res.status === 502 || res.status === 503 || res.status === 504
          ? `Hub unavailable (${res.status}). Check if Tachikoma server is running.`
          : `Request failed (${res.status})`;
    throw new ApiError(isHtmlOrEmpty ? fallback : rawMsg, res.status, code);
  }
  return data as T;
}

export function formatExpiry(iso?: string | null, lang: "zh" | "en" = "en"): string {
  if (!iso) return lang === "zh" ? "永不过期" : "never";
  const diff = new Date(iso).getTime() - Date.now();
  if (diff <= 0) return lang === "zh" ? "已过期" : "expired";
  const mins = Math.ceil(diff / 60000);
  if (mins < 60) {
    return lang === "zh" ? `${mins} 分钟后过期` : `expires in ${mins}m`;
  }
  const hrs = Math.ceil(mins / 60);
  if (hrs < 48) {
    return lang === "zh" ? `${hrs} 小时后过期` : `expires in ${hrs}h`;
  }
  const days = Math.ceil(hrs / 24);
  return lang === "zh" ? `${days} 天后过期` : `expires in ${days}d`;
}

export function timeAgo(iso?: string | null, lang: "zh" | "en" = "en"): string {
  if (!iso) return lang === "zh" ? "从未" : "never";
  const diff = Date.now() - new Date(iso).getTime();
  if (diff < 0) {
    const mins = Math.ceil(-diff / 60000);
    return lang === "zh" ? `${mins} 分钟后` : `in ${mins}m`;
  }
  const secs = Math.floor(diff / 1000);
  if (secs < 60) return lang === "zh" ? `${secs}秒前` : `${secs}s ago`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return lang === "zh" ? `${mins}分钟前` : `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return lang === "zh" ? `${hrs}小时前` : `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return lang === "zh" ? `${days}天前` : `${days}d ago`;
}
