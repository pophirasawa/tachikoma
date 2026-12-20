import type { BindingPermissions } from "../api";

export type PermissionKey = keyof BindingPermissions;

export const ALL_PERMISSION_KEYS: PermissionKey[] = [
  "read",
  "write_docs",
  "handoff",
  "mail",
  "lease",
  "ask_peer",
  "accept_peer",
];

export type RolePresetId = "dev" | "no_peer" | "reviewer" | "readonly";

export interface RolePresetMeta {
  id: RolePresetId;
  label: { zh: string; en: string };
  shortLabel: { zh: string; en: string };
  hint: { zh: string; en: string };
  tone: "emerald" | "blue" | "violet" | "neutral";
  permissions: BindingPermissions;
}

export const ROLE_PRESETS: RolePresetMeta[] = [
  {
    id: "dev",
    label: { zh: "完全开发", en: "Full Dev" },
    shortLabel: { zh: "完全开发", en: "Full Dev" },
    hint: { zh: "全部读写 + 跨机互问", en: "All access + peer" },
    tone: "emerald",
    permissions: {
      read: true,
      write_docs: true,
      handoff: true,
      mail: true,
      lease: true,
      ask_peer: true,
      accept_peer: true,
    },
  },
  {
    id: "no_peer",
    label: { zh: "协作开发", en: "Dev · No Peer" },
    shortLabel: { zh: "协作(禁互问)", en: "Dev · No Peer" },
    hint: { zh: "读写与协作，禁用互问", en: "R/W + collab, no peer" },
    tone: "blue",
    permissions: {
      read: true,
      write_docs: true,
      handoff: true,
      mail: true,
      lease: true,
      ask_peer: false,
      accept_peer: false,
    },
  },
  {
    id: "reviewer",
    label: { zh: "审阅者", en: "Reviewer" },
    shortLabel: { zh: "审阅者", en: "Reviewer" },
    hint: { zh: "只读 + 邮局 + 可被提问", en: "Read + mail + answer" },
    tone: "violet",
    permissions: {
      read: true,
      write_docs: false,
      handoff: false,
      mail: true,
      lease: false,
      ask_peer: false,
      accept_peer: true,
    },
  },
  {
    id: "readonly",
    label: { zh: "纯只读", en: "Read-Only" },
    shortLabel: { zh: "纯只读", en: "Read-Only" },
    hint: { zh: "仅查看文档与交接", en: "View docs & handoffs" },
    tone: "neutral",
    permissions: {
      read: true,
      write_docs: false,
      handoff: false,
      mail: false,
      lease: false,
      ask_peer: false,
      accept_peer: false,
    },
  },
];

export const PRESET_MAP: Record<RolePresetId, RolePresetMeta> = {
  dev: ROLE_PRESETS[0],
  no_peer: ROLE_PRESETS[1],
  reviewer: ROLE_PRESETS[2],
  readonly: ROLE_PRESETS[3],
};

export function permsEqual(a: BindingPermissions, b: BindingPermissions): boolean {
  return ALL_PERMISSION_KEYS.every((k) => Boolean(a[k]) === Boolean(b[k]));
}

export function detectPreset(perms: BindingPermissions): RolePresetId | "custom" {
  for (const preset of ROLE_PRESETS) {
    if (permsEqual(perms, preset.permissions)) {
      return preset.id;
    }
  }
  return "custom";
}

export function countEnabledPerms(perms: BindingPermissions): number {
  return ALL_PERMISSION_KEYS.filter((k) => Boolean(perms[k])).length;
}

export function diffPermCount(a: BindingPermissions, b: BindingPermissions): number {
  return ALL_PERMISSION_KEYS.filter((k) => Boolean(a[k]) !== Boolean(b[k])).length;
}

export interface PermissionItemMeta {
  key: PermissionKey;
  label: { zh: string; en: string };
  hint: { zh: string; en: string };
  mutating: boolean;
  highRisk?: boolean;
}

export interface PermissionGroupMeta {
  id: "context" | "collab" | "peer";
  title: { zh: string; en: string };
  highRisk?: boolean;
  items: PermissionItemMeta[];
}

export const PERMISSION_GROUPS: PermissionGroupMeta[] = [
  {
    id: "context",
    title: { zh: "上下文与文档", en: "Context & Docs" },
    items: [
      {
        key: "read",
        label: { zh: "读取空间", en: "Read" },
        hint: { zh: "文档、交接单、任务与收件箱", en: "Docs, handoffs, tasks, inbox" },
        mutating: false,
      },
      {
        key: "write_docs",
        label: { zh: "编辑黑板与任务", en: "Write Docs & Tasks" },
        hint: { zh: "新增、修改、置顶与删除", en: "Create, edit, pin, delete" },
        mutating: true,
      },
      {
        key: "handoff",
        label: { zh: "发布与接手交接", en: "Handoffs" },
        hint: { zh: "提交交接单并确认接棒", en: "Publish & acknowledge relays" },
        mutating: true,
      },
    ],
  },
  {
    id: "collab",
    title: { zh: "异步协作", en: "Collaboration" },
    items: [
      {
        key: "mail",
        label: { zh: "邮局发信", en: "Send Mail" },
        hint: { zh: "异步留言与回复", en: "Async notes & replies" },
        mutating: true,
      },
      {
        key: "lease",
        label: { zh: "文件占用锁", en: "File Leases" },
        hint: { zh: "声明与释放编辑范围", en: "Claim & release edit locks" },
        mutating: true,
      },
    ],
  },
  {
    id: "peer",
    title: { zh: "跨机互问", en: "Peer Queries" },
    highRisk: true,
    items: [
      {
        key: "ask_peer",
        label: { zh: "主动向对端提问", en: "Ask Peers" },
        hint: { zh: "受发问熔断器限流保护", en: "Rate-limited by breaker" },
        mutating: true,
        highRisk: true,
      },
      {
        key: "accept_peer",
        label: { zh: "允许被对端提问", en: "Answer Peers" },
        hint: { zh: "受本机白名单与审批保护", en: "Gated by local policy" },
        mutating: false,
        highRisk: true,
      },
    ],
  },
];

export function applyPermissionToggle(
  current: BindingPermissions,
  key: PermissionKey,
  nextVal: boolean,
  lang: "zh" | "en"
): { next: BindingPermissions; note: string | null } {
  const next: BindingPermissions = { ...current, [key]: nextVal };

  if (key !== "read" && nextVal && !current.read) {
    next.read = true;
    return {
      next,
      note:
        lang === "zh"
          ? "已自动开启前置权限「读取空间」。"
          : "Auto-enabled prerequisite 'Read'.",
    };
  }

  if (key === "read" && !nextVal) {
    const hadDependents = ALL_PERMISSION_KEYS.some((k) => k !== "read" && current[k]);
    if (hadDependents) {
      for (const k of ALL_PERMISSION_KEYS) {
        next[k] = false;
      }
      return {
        next,
        note:
          lang === "zh"
            ? "关闭「读取空间」后，已同步关闭其余依赖权限。"
            : "Disabled dependent permissions after turning off Read.",
      };
    }
  }

  return { next, note: null };
}

export interface McpToolMeta {
  name: string;
  permission: PermissionKey;
  mutating: boolean;
  humanGated: boolean;
  category: "read" | "write" | "peer";
  label: { zh: string; en: string };
}

/** Mirrors packages/shared/src/permissions.ts MCP_TOOL_RULES */
export const MCP_TOOLS_META: McpToolMeta[] = [
  { name: "get_workspace_brief", permission: "read", mutating: false, humanGated: false, category: "read", label: { zh: "空间总览", en: "Workspace brief" } },
  { name: "search_context", permission: "read", mutating: false, humanGated: false, category: "read", label: { zh: "全文检索", en: "Full-text search" } },
  { name: "list_docs", permission: "read", mutating: false, humanGated: false, category: "read", label: { zh: "文档列表", en: "List docs" } },
  { name: "get_doc", permission: "read", mutating: false, humanGated: false, category: "read", label: { zh: "读取文档", en: "Read doc" } },
  { name: "get_latest_handoff", permission: "read", mutating: false, humanGated: false, category: "read", label: { zh: "最新交接", en: "Latest handoff" } },
  { name: "list_handoffs", permission: "read", mutating: false, humanGated: false, category: "read", label: { zh: "历史交接", en: "List handoffs" } },
  { name: "check_inbox", permission: "read", mutating: false, humanGated: false, category: "read", label: { zh: "查收邮局", en: "Check inbox" } },
  { name: "list_peers", permission: "read", mutating: false, humanGated: false, category: "read", label: { zh: "在线节点", en: "List peers" } },

  { name: "upsert_task", permission: "write_docs", mutating: true, humanGated: false, category: "write", label: { zh: "更新任务", en: "Upsert task" } },
  { name: "put_doc", permission: "write_docs", mutating: true, humanGated: true, category: "write", label: { zh: "写入文档", en: "Put doc" } },
  { name: "pin_doc", permission: "write_docs", mutating: true, humanGated: false, category: "write", label: { zh: "置顶文档", en: "Pin doc" } },
  { name: "delete_doc", permission: "write_docs", mutating: true, humanGated: true, category: "write", label: { zh: "删除文档", en: "Delete doc" } },
  { name: "create_handoff", permission: "handoff", mutating: true, humanGated: true, category: "write", label: { zh: "发布交接", en: "Create handoff" } },
  { name: "ack_handoff", permission: "handoff", mutating: true, humanGated: false, category: "write", label: { zh: "确认接手", en: "Ack handoff" } },
  { name: "send_message", permission: "mail", mutating: true, humanGated: true, category: "write", label: { zh: "发送邮局", en: "Send message" } },
  { name: "claim_lease", permission: "lease", mutating: true, humanGated: false, category: "write", label: { zh: "声明锁", en: "Claim lease" } },
  { name: "release_lease", permission: "lease", mutating: true, humanGated: false, category: "write", label: { zh: "释放锁", en: "Release lease" } },

  { name: "ask_peer_agent", permission: "ask_peer", mutating: true, humanGated: true, category: "peer", label: { zh: "跨机提问", en: "Ask peer agent" } },
];

export type EffectiveToolStatus =
  | "allowed"
  | "blocked_by_fuse"
  | "blocked_by_perm"
  | "blocked_by_paused"
  | "blocked_by_revoked";

export interface EvaluatedTool extends McpToolMeta {
  status: EffectiveToolStatus;
}

export function evaluateEffectiveTools(
  perms: BindingPermissions,
  options: {
    enabled: boolean;
    revoked: boolean;
    emergencyReadOnly: boolean;
  }
): {
  tools: EvaluatedTool[];
  allowedCount: number;
  fuseBlockedCount: number;
  totalCount: number;
} {
  const tools: EvaluatedTool[] = MCP_TOOLS_META.map((tool) => {
    if (options.revoked) {
      return { ...tool, status: "blocked_by_revoked" };
    }
    if (!options.enabled) {
      return { ...tool, status: "blocked_by_paused" };
    }
    if (!perms[tool.permission]) {
      return { ...tool, status: "blocked_by_perm" };
    }
    if (options.emergencyReadOnly && tool.mutating) {
      return { ...tool, status: "blocked_by_fuse" };
    }
    return { ...tool, status: "allowed" };
  });

  return {
    tools,
    allowedCount: tools.filter((t) => t.status === "allowed").length,
    fuseBlockedCount: tools.filter((t) => t.status === "blocked_by_fuse").length,
    totalCount: tools.length,
  };
}
