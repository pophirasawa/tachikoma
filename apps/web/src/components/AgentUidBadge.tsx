import { DawnCopyButton, useI18n } from "./dawn";

export function AgentUidBadge({ uid }: { uid: string }) {
  const { lang } = useI18n();
  return (
    <span title={lang === "zh" ? "复制固定 UID" : "Copy immutable UID"}>
      <DawnCopyButton
        text={uid}
        label={uid}
        className="rounded-md border-transparent bg-[var(--dawn-surface-2)] px-1.5 py-1 font-mono text-[11px]"
      />
    </span>
  );
}
