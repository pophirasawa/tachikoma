const spaceTabs = ["docs", "board", "handoffs", "tasks", "comms", "leases_git", "members"] as const;
export type SpaceTab = (typeof spaceTabs)[number];

export type RouteView =
  | { page: "overview" }
  | { page: "space"; slug: string; tab?: SpaceTab }
  | { page: "agents" }
  | { page: "security" };

export function parseHash(hash: string): RouteView {
  const [path, query] = hash.replace(/^#\/?/, "").split("?");
  const [page, encodedSlug, tab] = path.split("/").filter(Boolean);
  let slug = "";
  try {
    slug = decodeURIComponent(encodedSlug ?? "");
  } catch {
    return { page: "overview" };
  }
  if (page === "space" && slug) {
    return { page, slug, tab: spaceTabs.find((id) => id === tab) };
  }
  if (page === "setup") {
    // Support both the original /setup/space/agent links and ?space=...&agent=...
    const space = new URLSearchParams(query).get("space") || slug;
    return space ? { page: "space", slug: space, tab: "members" } : { page: "agents" };
  }
  if (page === "agents" || page === "security") return { page };
  return { page: "overview" };
}

export function toHash(view: RouteView): string {
  if (view.page === "space") {
    return `#/space/${encodeURIComponent(view.slug)}${view.tab ? `/${view.tab}` : ""}`;
  }
  return `#/${view.page}`;
}
