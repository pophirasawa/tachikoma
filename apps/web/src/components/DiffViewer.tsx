import { useMemo } from "react";
import { DawnBadge, DawnCopyButton, DawnModal, cn, useI18n } from "./dawn";

interface ParsedDiffRow {
  kind: "meta" | "hunk" | "add" | "del" | "ctx";
  oldNo: number | null;
  newNo: number | null;
  text: string;
}

function parseUnifiedDiff(diff: string): {
  rows: ParsedDiffRow[];
  added: number;
  removed: number;
} {
  if (!diff || !diff.trim()) {
    return { rows: [], added: 0, removed: 0 };
  }
  const rawLines = diff.replace(/\r\n/g, "\n").split("\n");
  if (rawLines[rawLines.length - 1] === "") rawLines.pop();

  const rows: ParsedDiffRow[] = [];
  let oldCursor = 0;
  let newCursor = 0;
  let inHunk = false;
  let added = 0;
  let removed = 0;

  for (const line of rawLines) {
    const hunkMatch = line.match(/^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/);
    if (hunkMatch) {
      oldCursor = Number(hunkMatch[1]);
      newCursor = Number(hunkMatch[2]);
      inHunk = true;
      rows.push({ kind: "hunk", oldNo: null, newNo: null, text: line });
      continue;
    }
    if (
      line.startsWith("diff ") ||
      line.startsWith("index ") ||
      line.startsWith("--- ") ||
      line.startsWith("+++ ") ||
      line.startsWith("commit ") ||
      line.startsWith("Author:") ||
      line.startsWith("Date:")
    ) {
      inHunk = false;
      rows.push({ kind: "meta", oldNo: null, newNo: null, text: line });
      continue;
    }
    if (inHunk && line.startsWith("+")) {
      added++;
      rows.push({ kind: "add", oldNo: null, newNo: newCursor++, text: line });
    } else if (inHunk && line.startsWith("-")) {
      removed++;
      rows.push({ kind: "del", oldNo: oldCursor++, newNo: null, text: line });
    } else if (inHunk && (line.startsWith(" ") || line === "")) {
      rows.push({ kind: "ctx", oldNo: oldCursor++, newNo: newCursor++, text: line });
    } else {
      rows.push({ kind: "meta", oldNo: null, newNo: null, text: line });
    }
  }

  return { rows, added, removed };
}

export function DiffViewer({
  diff,
  title,
  onClose,
}: {
  diff: string;
  title: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { rows, added, removed } = useMemo(() => parseUnifiedDiff(diff), [diff]);

  return (
    <DawnModal
      open={true}
      onOpenChange={(open) => !open && onClose()}
      title={title}
      subtitle={t("diff.subtitle")}
      maxWidth="max-w-4xl"
    >
      <div className="space-y-3">
        {rows.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <DawnBadge tone="success" mono>
                +{added}
              </DawnBadge>
              <DawnBadge tone="danger" mono>
                -{removed}
              </DawnBadge>
            </div>
            <DawnCopyButton text={diff} />
          </div>
        )}

        <div className="dawn-code max-h-[65dvh] overflow-auto overscroll-contain rounded-xl py-2 font-mono text-[11px] leading-6 sm:text-xs">
          {rows.length === 0 ? (
            <div className="py-8 text-center text-[var(--dawn-text-subtle)]">
              {t("diff.empty")}
            </div>
          ) : (
            <div className="min-w-max">
              {rows.map((row, i) => {
                const rowTone =
                  row.kind === "add"
                    ? "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300"
                    : row.kind === "del"
                      ? "bg-rose-500/12 text-rose-700 dark:text-rose-300"
                      : row.kind === "hunk"
                        ? "bg-blue-500/12 font-semibold text-blue-700 dark:text-blue-300"
                        : row.kind === "meta"
                          ? "text-[var(--dawn-text-subtle)]"
                          : "text-[var(--dawn-text-muted)]";
                return (
                  <div key={i} className={cn("flex items-baseline px-2", rowTone)}>
                    <span className="w-10 shrink-0 select-none pr-2 text-right tabular-nums text-[var(--dawn-text-subtle)] opacity-75">
                      {row.oldNo ?? ""}
                    </span>
                    <span className="w-10 shrink-0 select-none pr-3 text-right tabular-nums text-[var(--dawn-text-subtle)] opacity-75">
                      {row.newNo ?? ""}
                    </span>
                    <span className="whitespace-pre pr-4">{row.text || " "}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </DawnModal>
  );
}
