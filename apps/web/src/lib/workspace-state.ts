import { normalizeDocPathKey } from "@tachikoma/shared";
import { api, type DocItem, type GitCommitInfo } from "../api";

export function hasDocCollision(docs: Pick<DocItem, "path_key">[], path: string): boolean {
  try {
    const key = normalizeDocPathKey(path);
    return docs.some((doc) => doc.path_key === key);
  } catch {
    return false; // Incomplete input while typing.
  }
}

export const emptyHandoff = {
  hfBranch: "main", hfCommit: "", hfPrUrl: "", hfTo: "any", hfDone: "",
  hfVerify: "", hfDecisions: "", hfDeadEnds: "", hfRisks: "", hfNext: "",
};

export function draftChanged<T extends Record<string, string>>(draft: T, baseline: T): boolean {
  return Object.keys(draft).some((key) => draft[key] !== baseline[key]);
}

// An empty scope denotes a global event, including a fuse change or manual refresh.
export function activityScope(event: {
  type?: string;
  payload?: Record<string, unknown>;
  space?: string;
  space_slug?: string;
}): string {
  const scope = event.payload?.space ?? event.payload?.space_slug ?? event.space ?? event.space_slug;
  if (event.type === "emergency_fuse" || (event.type === "circuit_breaker_reset" && scope === "all")) return "";
  return typeof scope === "string" ? scope : "";
}

export function affectsWorkspace(scopes: ReadonlySet<string>, slug: string): boolean {
  return scopes.has("") || scopes.has(slug);
}

export function watchDocHistory(
  slug: string, docId: number | undefined, setDocHistory: (commits: GitCommitInfo[]) => void
) {
  setDocHistory([]);
  if (!docId) return;
  let cancelled = false;
  api<{ commits: GitCommitInfo[] }>(`/spaces/${slug}/docs/${docId}/history`)
    .then((r) => { if (!cancelled) setDocHistory(r.commits); })
    .catch(() => { if (!cancelled) setDocHistory([]); });
  return () => { cancelled = true; };
}

export function matchingSnippets<T extends { forKey: string }>(fetched: T | null, key: string): T | null {
  return fetched?.forKey === key ? fetched : null;
}
