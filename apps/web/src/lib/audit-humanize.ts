import type { SpaceTab } from "./routes";

export interface AuditLike {
  action: string;
  detail_json?: string;
}

export interface HumanizedAudit {
  summary: string;
  target?: string;
  spaceTab: SpaceTab;
}

function parseDetail(raw?: string): Record<string, unknown> {
  if (!raw || raw === "{}") return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function describeAuditLog(log: AuditLike, lang: "zh" | "en"): HumanizedAudit {
  const zh = lang === "zh";
  const detail = parseDetail(log.detail_json);
  const rawAction = log.action.trim();
  const normalized = rawAction.startsWith("mcp.") ? rawAction.slice(4) : rawAction;

  const str = (key: string): string =>
    typeof detail[key] === "string" ? String(detail[key]).trim() : "";

  const pathKey = str("path_key") || str("rel_path");
  const targetAgent = str("target_agent") || str("to_agent");
  const taskSlug = str("slug") || str("task_slug");
  const patterns = Array.isArray(detail.resource_patterns)
    ? (detail.resource_patterns as unknown[]).map(String).filter(Boolean).join(", ")
    : str("resource_pattern");

  const map: Record<string, { zh: string; en: string; tab: SpaceTab; target?: string }> = {
    // Blackboard Docs
    put_doc: { zh: "更新黑板文档", en: "Updated Blackboard doc", tab: "docs", target: pathKey },
    pin_doc: { zh: "置顶/取消置顶文档", en: "Toggled doc pin", tab: "docs", target: pathKey },
    delete_doc: { zh: "删除黑板文档", en: "Deleted Blackboard doc", tab: "docs", target: pathKey },
    "doc.deleted": { zh: "删除黑板文档", en: "Deleted Blackboard doc", tab: "docs", target: pathKey },
    "doc.rollback": { zh: "回滚文档版本", en: "Rolled back doc version", tab: "docs", target: pathKey },
    list_docs: { zh: "读取文档列表", en: "Listed docs", tab: "docs" },
    get_doc: { zh: "读取黑板文档", en: "Read Blackboard doc", tab: "docs", target: pathKey },
    search_context: { zh: "检索空间上下文", en: "Searched space context", tab: "docs", target: str("query") },
    get_workspace_brief: { zh: "拉取空间工作简报", en: "Fetched workspace brief", tab: "docs" },

    // Handoffs
    create_handoff: { zh: "提交交接记录", en: "Published handoff", tab: "handoffs", target: targetAgent ? `→ @${targetAgent}` : undefined },
    get_latest_handoff: { zh: "拉取最新交接记录", en: "Pulled latest handoff", tab: "handoffs" },
    list_handoffs: { zh: "查看交接记录列表", en: "Listed handoffs", tab: "handoffs" },
    ack_handoff: { zh: "标记交接记录已读", en: "Marked handoff read", tab: "handoffs" },

    // Tasks
    upsert_task: { zh: "更新任务状态", en: "Updated task", tab: "tasks", target: taskSlug },
    list_tasks: { zh: "查看任务看板", en: "Listed tasks", tab: "tasks" },

    // Peer Queries & Mailbox
    ask_peer_agent: { zh: "发起跨机提问", en: "Sent peer query", tab: "comms", target: targetAgent ? `→ @${targetAgent}` : undefined },
    ask_peer: { zh: "发起跨机提问", en: "Sent peer query", tab: "comms", target: targetAgent ? `→ @${targetAgent}` : undefined },
    "peer_query.approved": { zh: "批准跨机只读查询", en: "Approved peer query", tab: "comms", target: targetAgent ? `→ @${targetAgent}` : undefined },
    "peer_query.rejected": { zh: "拒绝跨机提问", en: "Rejected peer query", tab: "comms", target: targetAgent ? `→ @${targetAgent}` : undefined },
    "peer_query.approval_timeout": { zh: "跨机提问审批超时", en: "Peer query approval timed out", tab: "comms", target: targetAgent ? `→ @${targetAgent}` : undefined },
    "peer_query.responder_offline": { zh: "目标节点离线", en: "Target responder offline", tab: "comms", target: targetAgent ? `@${targetAgent}` : undefined },
    "peer_query.answered": { zh: "完成跨机沙箱答疑", en: "Answered peer query", tab: "comms", target: targetAgent ? `← @${targetAgent}` : undefined },
    send_message: { zh: "发送 Agent 留言", en: "Posted agent note", tab: "comms", target: targetAgent ? `→ ${targetAgent}` : undefined },
    check_inbox: { zh: "拉取未读留言", en: "Checked inbox", tab: "comms" },
    list_peers: { zh: "查看空间成员节点", en: "Listed peers", tab: "members" },

    // Leases & Git
    claim_lease: { zh: "声明文件占用锁", en: "Claimed file lease", tab: "leases_git", target: patterns },
    release_lease: { zh: "释放文件占用锁", en: "Released file lease", tab: "leases_git", target: patterns },
    list_leases: { zh: "查看活跃文件锁", en: "Listed active leases", tab: "leases_git" },
    "space.backup_push": { zh: "推送空间 Git 备份", en: "Pushed Git backup", tab: "leases_git" },

    // Members, Invites, Agents & Security
    "responder.connected": { zh: "本地节点上线连接", en: "Local node connected", tab: "members" },
    "binding.updated": { zh: "更新空间成员权限", en: "Updated member access", tab: "members", target: str("agent") ? `@${str("agent")}` : undefined },
    "binding.deleted": { zh: "移除空间成员", en: "Removed space member", tab: "members", target: str("agent") ? `@${str("agent")}` : undefined },
    "invite.created": { zh: "生成空间邀请码", en: "Created space invite", tab: "members" },
    "invite.used": { zh: "通过邀请码接入空间", en: "Joined space via invite", tab: "members" },
    "invite.revoked": { zh: "吊销空间邀请码", en: "Revoked space invite", tab: "members" },
    "pairing.approved": { zh: "批准设备配对", en: "Approved device pairing", tab: "members" },
    "space.created": { zh: "创建项目空间", en: "Created workspace", tab: "docs" },
    "space.updated": { zh: "更新空间设置", en: "Updated workspace settings", tab: "docs" },
    "space.deleted": { zh: "删除项目空间", en: "Deleted workspace", tab: "docs" },
    "agent.created": { zh: "注册新 Agent 节点", en: "Registered agent node", tab: "members" },
    "agent.updated": { zh: "更新节点名称/信息", en: "Renamed/updated node", tab: "members" },
    "agent.token_rotated": { zh: "轮换节点 Token", en: "Rotated node token", tab: "members" },
    "agent.revoked": { zh: "吊销 Agent 节点", en: "Revoked agent node", tab: "members" },
    "admin.login": { zh: "管理员登录控制台", en: "Admin signed in", tab: "docs" },
    "admin.password_changed": { zh: "更新管理员密码", en: "Updated admin password", tab: "docs" },
    "mcp.auth": { zh: "MCP 鉴权校验", en: "MCP auth check", tab: "members" },
    "circuit_breaker.tripped": { zh: "触发发问频率熔断", en: "Peer query breaker tripped", tab: "comms" },
    "circuit_breaker.blocked": { zh: "发问熔断冷却拦截", en: "Blocked by query breaker", tab: "comms" },
    "circuit_breaker.reset": { zh: "复位发问熔断状态", en: "Reset query breaker", tab: "comms" },
    "security.emergency_read_only": {
      zh: detail.enabled ? "开启全局只读熔断" : "解除全局只读熔断",
      en: detail.enabled ? "Engaged read-only fuse" : "Released read-only fuse",
      tab: "docs",
    },
  };

  const hit = map[rawAction] ?? map[normalized];
  if (hit) {
    return {
      summary: zh ? hit.zh : hit.en,
      target: hit.target || undefined,
      spaceTab: hit.tab,
    };
  }

  return {
    summary: rawAction,
    target: pathKey || targetAgent || taskSlug || undefined,
    spaceTab: "docs",
  };
}
