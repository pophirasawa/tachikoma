import type { ReactNode } from "react";
import type { AgentItem } from "../api";
import { AgentUidBadge } from "./AgentUidBadge";
import { DawnBadge, DawnCopyButton, useI18n } from "./dawn";

export function AgentIdentity({ agent, status, showVariable }: {
  agent: AgentItem;
  status?: ReactNode;
  showVariable?: boolean;
}) {
  const { lang } = useI18n();
  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <strong className="break-all text-sm font-semibold">{agent.display_name}</strong>
        <DawnBadge>{agent.tool_type}</DawnBadge>
        {agent.revoked_at ? <DawnBadge tone="danger">{lang === "zh" ? "已吊销" : "Revoked"}</DawnBadge> : status}
      </div>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 break-all text-xs text-[var(--dawn-text-muted)]">
        <code>@{agent.name}</code>
        <AgentUidBadge uid={agent.agent_uid} />
        {agent.machine_label && <span>{agent.machine_label}</span>}
      </div>
      {showVariable && <AgentVariable agent={agent} />}
    </div>
  );
}

export function AgentVariable({ agent }: { agent: AgentItem }) {
  return (
    <DawnCopyButton text={agent.env_var} label={agent.env_var}
      className="max-w-full rounded-md border-transparent bg-[var(--dawn-surface-2)] px-1.5 py-1 text-left font-mono text-[11px] break-all" />
  );
}
