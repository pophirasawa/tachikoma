import { api, type BindingItem } from "../api";
import { PRESET_MAP, type RolePresetId } from "./permissions-meta";

export function setMemberRole(spaceSlug: string, agentId: number, role: RolePresetId, binding?: BindingItem) {
  return api("/bindings", {
    method: "PUT",
    body: JSON.stringify({
      space_slug: spaceSlug,
      agent_id: agentId,
      enabled: binding?.enabled ?? true,
      permissions: PRESET_MAP[role].permissions,
      // A concurrent join must never overwrite an existing grant.
      expected_updated_at: binding?.updated_at ?? null,
    }),
  });
}
