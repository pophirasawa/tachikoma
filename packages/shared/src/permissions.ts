export const PERMISSION_KEYS = [
  "read",
  "write_docs",
  "handoff",
  "mail",
  "lease",
  "ask_peer",
  "accept_peer",
] as const;

export type PermissionKey = (typeof PERMISSION_KEYS)[number];

export interface BindingPermissions {
  read: boolean;
  write_docs: boolean;
  handoff: boolean;
  mail: boolean;
  lease: boolean;
  ask_peer: boolean;
  accept_peer: boolean;
}

export const PERMISSION_PRESETS: Record<string, BindingPermissions> = {
  dev: {
    read: true,
    write_docs: true,
    handoff: true,
    mail: true,
    lease: true,
    ask_peer: true,
    accept_peer: true,
  },
  contributor_no_peer: {
    read: true,
    write_docs: true,
    handoff: true,
    mail: true,
    lease: true,
    ask_peer: false,
    accept_peer: false,
  },
  reviewer: {
    read: true,
    write_docs: false,
    handoff: false,
    mail: true,
    lease: false,
    ask_peer: false,
    accept_peer: true,
  },
  readonly: {
    read: true,
    write_docs: false,
    handoff: false,
    mail: false,
    lease: false,
    ask_peer: false,
    accept_peer: false,
  },
};

export interface ToolAccessRule {
  permission: PermissionKey;
  mutating: boolean;
  /** True if human should explicitly trigger/confirm before calling */
  humanGated: boolean;
}

export const MCP_TOOL_RULES: Record<string, ToolAccessRule> = {
  get_workspace_brief: { permission: "read", mutating: false, humanGated: false },
  search_context: { permission: "read", mutating: false, humanGated: false },
  list_docs: { permission: "read", mutating: false, humanGated: false },
  get_doc: { permission: "read", mutating: false, humanGated: false },
  get_latest_handoff: { permission: "read", mutating: false, humanGated: false },
  list_handoffs: { permission: "read", mutating: false, humanGated: false },
  check_inbox: { permission: "read", mutating: false, humanGated: false },
  list_peers: { permission: "read", mutating: false, humanGated: false },

  upsert_task: { permission: "write_docs", mutating: true, humanGated: false },
  put_doc: { permission: "write_docs", mutating: true, humanGated: true },
  pin_doc: { permission: "write_docs", mutating: true, humanGated: false },
  delete_doc: { permission: "write_docs", mutating: true, humanGated: true },
  create_handoff: { permission: "handoff", mutating: true, humanGated: true },
  ack_handoff: { permission: "handoff", mutating: true, humanGated: false },
  send_message: { permission: "mail", mutating: true, humanGated: true },
  claim_lease: { permission: "lease", mutating: true, humanGated: false },
  release_lease: { permission: "lease", mutating: true, humanGated: false },
  ask_peer_agent: { permission: "ask_peer", mutating: true, humanGated: true },
};

export function hasToolAccess(
  perms: BindingPermissions,
  toolName: string,
  emergencyReadOnly: boolean
): { allowed: boolean; reason?: string } {
  const rule = MCP_TOOL_RULES[toolName];
  if (!rule) {
    return { allowed: false, reason: `Unknown tool: ${toolName}` };
  }
  if (emergencyReadOnly && rule.mutating) {
    return {
      allowed: false,
      reason: "Emergency Read-Only Fuse is active on Tachikoma hub.",
    };
  }
  if (!perms[rule.permission]) {
    return {
      allowed: false,
      reason: `Agent binding lacks '${rule.permission}' permission for this space.`,
    };
  }
  return { allowed: true };
}
