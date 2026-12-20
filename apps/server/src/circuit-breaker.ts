import { getSetting, type DbInstance } from "./db.js";

export interface CircuitBreakerConfig {
  max_per_window: number;
  window_minutes: number;
  max_consecutive_failures: number;
  cooldown_minutes: number;
}

export interface PeerIdentity {
  agent_uid: string;
  name: string;
}

export interface TrippedEntry {
  agent_uid: string;
  space_slug: string;
  agent_name: string;
  reason: string;
  tripped_at: string;
  expires_at: string;
  remaining_seconds: number;
}

export interface InFlightQuery {
  space_slug: string;
  from_agent_uid: string;
  target_agent_uid: string;
  from_agent: string;
  target_agent: string;
  started_at: string;
}

export class PeerCircuitBreaker {
  private readonly history = new Map<string, number[]>();
  private readonly consecutiveFailures = new Map<string, number>();
  private readonly tripped = new Map<
    string,
    { spaceSlug: string; agentUid: string; agentName: string; reason: string; trippedAt: number; expiresAt: number }
  >();
  private readonly inFlightByTarget = new Map<string, InFlightQuery>();

  constructor(private readonly db: DbInstance) {}

  private key(spaceSlug: string, agentUid: string): string {
    return `${spaceSlug}::${agentUid}`;
  }

  getConfig(): CircuitBreakerConfig {
    return {
      max_per_window: Math.max(1, Number(getSetting(this.db, "peer_max_per_window", "3")) || 3),
      window_minutes: Math.max(1, Number(getSetting(this.db, "peer_window_minutes", "10")) || 10),
      max_consecutive_failures: Math.max(
        1,
        Number(getSetting(this.db, "peer_max_consecutive_failures", "2")) || 2
      ),
      cooldown_minutes: Math.max(
        1,
        Number(getSetting(this.db, "peer_cooldown_minutes", "15")) || 15
      ),
    };
  }

  private pruneExpiredTrips(now = Date.now()): void {
    for (const [k, entry] of this.tripped.entries()) {
      if (now >= entry.expiresAt) {
        this.tripped.delete(k);
        this.consecutiveFailures.delete(k);
      }
    }
  }

  checkAndAcquire(
    spaceSlug: string,
    caller: PeerIdentity,
    target: PeerIdentity,
    actorKind: "human_admin" | "agent" = "agent"
  ): { ok: true } | { ok: false; code: string; reason: string; trippedNow?: boolean } {
    const now = Date.now();
    this.pruneExpiredTrips(now);
    const cfg = this.getConfig();

    // 1. Anti-recursion: if caller is currently answering an inbound peer query, reject!
    const callerKey = this.key(spaceSlug, caller.agent_uid);
    if (this.inFlightByTarget.has(callerKey)) {
      return {
        ok: false,
        code: "RECURSION_BLOCKED",
        reason: `Anti-recursion guard: '${caller.name}' is currently answering a peer query and cannot initiate a nested peer query.`,
      };
    }

    // 2. Single-target concurrency = 1
    const targetKey = this.key(spaceSlug, target.agent_uid);
    const existingInFlight = this.inFlightByTarget.get(targetKey);
    if (existingInFlight) {
      return {
        ok: false,
        code: "TARGET_BUSY",
        reason: `Target agent '${target.name}' is already answering a query from '${existingInFlight.from_agent}'. Wait for it to finish.`,
      };
    }

    // 3. Authenticated human admin bypasses caller rate-limit/cooldown, never agent name "admin"
    if (actorKind !== "human_admin") {
      const existingTrip = this.tripped.get(callerKey);
      if (existingTrip) {
        const rem = Math.max(1, Math.ceil((existingTrip.expiresAt - now) / 1000));
        return {
          ok: false,
          code: "CIRCUIT_OPEN",
          reason: `Peer query circuit breaker is OPEN for '${caller.name}' (${existingTrip.reason}). Cooldown remaining: ${rem}s. Stop asking and wait for human review or reset.`,
        };
      }

      // 4. Sliding window rate limit
      const windowMs = cfg.window_minutes * 60 * 1000;
      const prev = (this.history.get(callerKey) ?? []).filter((ts) => now - ts < windowMs);
      if (prev.length >= cfg.max_per_window) {
        const reason = `Rate limit exceeded (${cfg.max_per_window} queries / ${cfg.window_minutes}m)`;
        this.trip(spaceSlug, caller, reason, cfg.cooldown_minutes);
        return {
          ok: false,
          code: "RATE_LIMIT_TRIPPED",
          reason: `Circuit breaker tripped for '${caller.name}': ${reason}. Cooling down for ${cfg.cooldown_minutes}m. Stop querying peers and inform the user.`,
          trippedNow: true,
        };
      }
      prev.push(now);
      this.history.set(callerKey, prev);
    }

    this.inFlightByTarget.set(targetKey, {
      space_slug: spaceSlug,
      from_agent_uid: caller.agent_uid,
      target_agent_uid: target.agent_uid,
      from_agent: caller.name,
      target_agent: target.name,
      started_at: new Date(now).toISOString(),
    });

    return { ok: true };
  }

  releaseAndRecordOutcome(
    spaceSlug: string,
    caller: PeerIdentity,
    target: PeerIdentity,
    status: "answered" | "denied" | "timeout" | "offline" | "error",
    actorKind: "human_admin" | "agent" = "agent"
  ): { trippedNow: boolean; reason?: string } {
    const targetKey = this.key(spaceSlug, target.agent_uid);
    this.inFlightByTarget.delete(targetKey);

    if (actorKind === "human_admin") {
      return { trippedNow: false };
    }

    const callerKey = this.key(spaceSlug, caller.agent_uid);
    if (status === "answered") {
      this.consecutiveFailures.set(callerKey, 0);
      return { trippedNow: false };
    }

    if (status === "denied" || status === "timeout" || status === "error") {
      const cfg = this.getConfig();
      const fails = (this.consecutiveFailures.get(callerKey) ?? 0) + 1;
      this.consecutiveFailures.set(callerKey, fails);
      if (fails >= cfg.max_consecutive_failures) {
        const reason = `${fails} consecutive failed/denied peer queries`;
        this.trip(spaceSlug, caller, reason, cfg.cooldown_minutes);
        return { trippedNow: true, reason };
      }
    }

    return { trippedNow: false };
  }

  private trip(
    spaceSlug: string,
    caller: PeerIdentity,
    reason: string,
    cooldownMinutes: number
  ): void {
    const now = Date.now();
    this.tripped.set(this.key(spaceSlug, caller.agent_uid), {
      spaceSlug,
      agentUid: caller.agent_uid,
      agentName: caller.name,
      reason,
      trippedAt: now,
      expiresAt: now + cooldownMinutes * 60 * 1000,
    });
  }

  updateAgentIdentity(uid: string, name: string): void {
    for (const entry of this.tripped.values()) {
      if (entry.agentUid === uid) entry.agentName = name;
    }
    for (const query of this.inFlightByTarget.values()) {
      if (query.from_agent_uid === uid) query.from_agent = name;
      if (query.target_agent_uid === uid) query.target_agent = name;
    }
  }

  reset(spaceSlug?: string, ref?: string): number {
    let uid = ref;
    if (ref && !ref.startsWith("agt_")) {
      const agent = this.db.prepare<[string], { agent_uid: string }>(
        "SELECT agent_uid FROM agents WHERE name = ?"
      ).get(ref);
      if (!agent) return 0;
      uid = agent.agent_uid;
    }
    const before = this.tripped.size;
    for (const map of [this.tripped, this.consecutiveFailures, this.history]) {
      for (const key of map.keys()) {
        if (spaceSlug && !key.startsWith(`${spaceSlug}::`)) continue;
        if (uid && !key.endsWith(`::${uid}`)) continue;
        map.delete(key);
      }
    }
    return before - this.tripped.size;
  }

  getStatus(): {
    config: CircuitBreakerConfig;
    tripped: TrippedEntry[];
    in_flight: InFlightQuery[];
  } {
    const now = Date.now();
    this.pruneExpiredTrips(now);
    const tripped: TrippedEntry[] = [];
    for (const entry of this.tripped.values()) {
      tripped.push({
        space_slug: entry.spaceSlug,
        agent_uid: entry.agentUid,
        agent_name: entry.agentName,
        reason: entry.reason,
        tripped_at: new Date(entry.trippedAt).toISOString(),
        expires_at: new Date(entry.expiresAt).toISOString(),
        remaining_seconds: Math.max(0, Math.ceil((entry.expiresAt - now) / 1000)),
      });
    }
    return {
      config: this.getConfig(),
      tripped,
      in_flight: [...this.inFlightByTarget.values()],
    };
  }
}
