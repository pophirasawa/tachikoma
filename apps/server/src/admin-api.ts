import { z } from "zod";
import fs from "node:fs";
import path from "node:path";
import express, { type NextFunction, type Request, type Response, type Router } from "express";
import {
  type BindingPermissions,
  PERMISSION_PRESETS,
  createAgentSchema,
  updateAgentSchema,
  askPeerSchema,
  createHandoffSchema,
  createSpaceInviteSchema,
  createSpaceSchema,
  isReservedAgentName,
  joinSpaceWithInviteSchema,
  putDocSchema,
  sendMessageSchema,
  upsertBindingSchema,
  upsertTaskSchema,
} from "@tachikoma/shared";
import type { ServerConfig } from "./config.js";
import {
  buildAgentTokenEnvVar,
  decryptSecret,
  encryptSecret,
  generateAgentToken,
  generateInviteToken,
  generatePairingCode,
  generatePairingSecret,
  hashPassword,
  sha256Hex,
  signSessionToken,
  verifyPassword,
  verifySessionToken,
} from "./crypto.js";
import {
  allocateAgentUid,
  deleteFtsEntry,
  deleteSpaceFtsEntries,
  getSetting,
  logAudit,
  setSetting,
} from "./db.js";
import { ServiceError, type HubServices } from "./services.js";
import { readServerSkillManifest } from "./skill-manifest.js";

const SESSION_COOKIE = "tachikoma_session";

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void> | void
) {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve()
      .then(() => fn(req, res, next))
      .catch((err) => {
      if (err instanceof ServiceError) {
        res.status(err.statusCode).json({
          error: err.message,
          code: err.code,
          details: err.details,
        });
        return;
      }
      if (err && typeof err === "object" && "issues" in err) {
        res.status(400).json({ error: "Validation failed", issues: (err as { issues: unknown }).issues });
        return;
      }
      res.status(500).json({
        error: err instanceof Error ? err.message : "Internal server error",
      });
    });
  };
}

export function createAdminRouter(
  services: HubServices,
  config: ServerConfig
): Router {
  const router = express.Router();
  const loginAttempts = new Map<string, { count: number; resetAt: number }>();
  const joinAttempts = new Map<string, { count: number; resetAt: number }>();
  const pairAttempts = new Map<string, { count: number; resetAt: number }>();

  const pruneRateMap = (
    map: Map<string, { count: number; resetAt: number }>,
    now: number
  ) => {
    if (map.size < 64) return;
    for (const [k, v] of map.entries()) {
      if (now >= v.resetAt) map.delete(k);
    }
  };

  const isRateLimited = (
    map: Map<string, { count: number; resetAt: number }>,
    key: string,
    limit: number,
    now = Date.now()
  ): boolean => {
    pruneRateMap(map, now);
    const entry = map.get(key);
    return Boolean(entry && now < entry.resetAt && entry.count >= limit);
  };

  const recordRateAttempt = (
    map: Map<string, { count: number; resetAt: number }>,
    key: string,
    windowMs = 60_000,
    now = Date.now()
  ): void => {
    pruneRateMap(map, now);
    const entry = map.get(key);
    map.set(key, {
      count: (entry && now < entry.resetAt ? entry.count : 0) + 1,
      resetAt: entry && now < entry.resetAt ? entry.resetAt : now + windowMs,
    });
  };

  const getSessionEpoch = (): number =>
    Math.max(1, Number(getSetting(services.db, "session_epoch", "1")) || 1);

  const readBinding = (spaceId: number, agentId: number) =>
    services.db.prepare<[number, number], { updated_at: string; permissions_json: string }>(
      `SELECT updated_at, permissions_json FROM space_bindings WHERE space_id = ? AND agent_id = ?`
    ).get(spaceId, agentId);

  // Even two writes within the same millisecond must produce distinct revision values.
  const bindingTimestamp = (previous?: string) =>
    new Date(Math.max(Date.now(), previous ? Date.parse(previous) + 1 : 0)).toISOString();

  function enforceBindingChange(
    agentUid: string, slug: string, enabled: boolean, permissions: BindingPermissions, previousJson?: string
  ) {
    const previous = previousJson ? JSON.parse(previousJson) as BindingPermissions : undefined;
    const removed = previous && (Object.keys(previous) as (keyof BindingPermissions)[])
      .some((key) => previous[key] && !permissions[key]);
    if (!enabled || removed) services.cancelPeerQueries(agentUid, slug, "Binding permissions changed");
    if (!enabled || !permissions.accept_peer) {
      services.responderHub.disconnectSpaceAgent(slug, agentUid, "Responder permission withdrawn");
    }
  }

  const peerParticipants = `pq.from_agent_uid, pq.target_agent_uid,
    coalesce(caller.name, pq.from_agent) AS from_agent,
    coalesce(target.name, pq.target_agent) AS target_agent`;
  const peerJoins = `FROM peer_queries pq
    LEFT JOIN agents caller ON caller.agent_uid = pq.from_agent_uid
    LEFT JOIN agents target ON target.agent_uid = pq.target_agent_uid`;

  const agentColumns = `id, agent_uid, name, display_name, tool_type, machine_label, owner_label,
    token_env_var AS env_var, token_prefix, revoked_at, last_seen_at, created_at`;
  type AgentRow = {
    id: number; agent_uid: string; name: string; display_name: string; tool_type: string;
    machine_label: string; env_var: string; revoked_at: string | null;
  };
  const findAgent = (id: number) => services.db.prepare<[number], AgentRow>(
    `SELECT ${agentColumns} FROM agents WHERE id = ?`
  ).get(id);
  const activeAgentForToken = (token: string) => services.db.prepare<[string], AgentRow>(
    `SELECT ${agentColumns} FROM agents WHERE token_hash = ? AND revoked_at IS NULL`
  ).get(sha256Hex(token));

  function registerAgent(input: {
    name: string; display_name: string; tool_type: string; machine_label: string; owner_label: string;
  }, seenAt: string | null = null) {
    const uid = allocateAgentUid(services.db);
    const token = generateAgentToken();
    const agent = services.db.prepare<unknown[], AgentRow>(
      `INSERT INTO agents (agent_uid, token_env_var, name, display_name, tool_type, machine_label,
          owner_label, token_prefix, token_hash, last_seen_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${agentColumns}`
    ).get(uid, buildAgentTokenEnvVar(uid), input.name, input.display_name, input.tool_type,
      input.machine_label, input.owner_label, token.prefix, token.hash, seenAt, new Date().toISOString())!;
    return { agent, token: token.raw };
  }

  const sanitizeAgentSlug = (raw: string): string => {
    const cleaned = raw
      .toLowerCase()
      .replace(/[^a-z0-9-_]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40);
    const valid = cleaned.length >= 2 && /^[a-z0-9]/.test(cleaned) ? cleaned : "agent";
    return isReservedAgentName(valid) ? `agent-${valid}`.slice(0, 40) : valid;
  };

  const resolveUniqueAgentSlug = (baseRaw: string): string => {
    const base = sanitizeAgentSlug(baseRaw);
    const exists = (name: string) =>
      isReservedAgentName(name) ||
      Boolean(services.db.prepare(
        `SELECT 1 FROM agents WHERE name = ?`
      ).get(name));
    if (!exists(base)) return base;
    for (let i = 2; i <= 999; i++) {
      const candidate = `${base.slice(0, 42)}-${i}`;
      if (!exists(candidate)) return candidate;
    }
    throw new ServiceError(409, "Agent name range exhausted. Choose a different base name.", "CONFLICT");
  };

  const resolvePublicBaseUrl = (req: Request, override?: string): string => {
    const raw = String(
      override ||
        config.publicBaseUrl ||
        `${req.protocol}://${req.get("host")}`
    ).trim().replace(/\/+$/, "");
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      throw new ServiceError(400, "Invalid base URL", "INVALID_BASE_URL");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new ServiceError(400, "Base URL must use http or https", "INVALID_BASE_URL");
    }
    const clean = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
    if (/['"`$\\;\s]/.test(clean)) {
      throw new ServiceError(400, "Invalid characters in base URL", "INVALID_BASE_URL");
    }
    return clean;
  };

  const requireAdmin = (req: Request, res: Response, next: NextFunction) => {
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      const origin = req.headers.origin;
      const host = req.get("host");
      if (origin && host) {
        try {
          const originHost = new URL(origin).host;
          if (originHost !== host) {
            res.status(403).json({ error: "Cross-origin request rejected" });
            return;
          }
        } catch {
          res.status(403).json({ error: "Malformed Origin header" });
          return;
        }
      }
    }

    const token = req.cookies?.[SESSION_COOKIE] as string | undefined;
    const session = verifySessionToken(token, config.sessionSecret, getSessionEpoch());
    if (!session) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }
    (req as Request & { adminUser: string }).adminUser = session.username;
    next();
  };

  // --- Public Auth Endpoints ---
  router.post(
    "/auth/login",
    asyncHandler((req, res) => {
      const ip = req.ip ?? "local";
      const now = Date.now();
      if (isRateLimited(loginAttempts, ip, 12, now)) {
        res.status(429).json({ error: "Too many login attempts. Retry in 1 minute." });
        return;
      }

      const username = String(req.body?.username ?? "").trim();
      const password = String(req.body?.password ?? "");
      const expectedUser = getSetting(services.db, "admin_username", config.adminUsername);
      const storedHash = getSetting(services.db, "admin_password_hash");

      if (username !== expectedUser || !verifyPassword(password, storedHash)) {
        recordRateAttempt(loginAttempts, ip, 60_000, now);
        logAudit(services.db, {
          action: "admin.login",
          outcome: "denied",
          detail: { username },
        });
        res.status(401).json({ error: "Invalid username or password" });
        return;
      }

      loginAttempts.delete(ip);
      const token = signSessionToken(
        {
          username,
          iat: now,
          exp: now + 7 * 24 * 60 * 60 * 1000,
          epoch: getSessionEpoch(),
        },
        config.sessionSecret
      );
      res.cookie(SESSION_COOKIE, token, {
        httpOnly: true,
        sameSite: "lax",
        secure: req.secure || req.headers["x-forwarded-proto"] === "https",
        maxAge: 7 * 24 * 60 * 60 * 1000,
        path: "/",
      });
      logAudit(services.db, {
        agentName: username,
        action: "admin.login",
        outcome: "ok",
      });
      res.json({ ok: true, username });
    })
  );

  router.post("/auth/logout", (_req, res) => {
    res.clearCookie(SESSION_COOKIE, { path: "/" });
    res.json({ ok: true });
  });

  router.get("/auth/me", (req, res) => {
    const session = verifySessionToken(
      req.cookies?.[SESSION_COOKIE] as string | undefined,
      config.sessionSecret,
      getSessionEpoch()
    );
    if (!session) {
      res.status(401).json({ authenticated: false });
      return;
    }
    res.json({ authenticated: true, username: session.username });
  });

  // --- Public Headless Device Pairing (borrowed from mcp-agent-hub) ---
  router.post(
    "/pair/request",
    asyncHandler((req, res) => {
      const ip = req.ip ?? "local";
      const nowMs = Date.now();
      if (isRateLimited(pairAttempts, `req:${ip}`, 10, nowMs)) {
        res.status(429).json({ error: "Too many pairing requests. Retry in 1 minute." });
        return;
      }
      recordRateAttempt(pairAttempts, `req:${ip}`, 60_000, nowMs);

      const parsed = createAgentSchema.parse(req.body);
      const spaceSlug = String(req.body?.space_slug ?? "").trim();
      const code = generatePairingCode();
      const pairSecret = generatePairingSecret();
      const now = new Date(nowMs);
      const expiresAt = new Date(nowMs + 10 * 60 * 1000).toISOString();

      services.db
        .prepare(
          `INSERT INTO pairing_requests (code, poll_secret_hash, agent_name, display_name, tool_type, machine_label, space_slug, status, created_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
        )
        .run(
          code,
          pairSecret.hash,
          parsed.name,
          parsed.display_name,
          parsed.tool_type,
          parsed.machine_label,
          spaceSlug,
          now.toISOString(),
          expiresAt
        );

      services.emitEvent("pairing_requested", { code, agent_name: parsed.name });
      res.status(201).json({ code, poll_secret: pairSecret.raw, expires_at: expiresAt });
    })
  );

  router.get(
    "/pair/poll/:code",
    asyncHandler((req, res) => {
      const ip = req.ip ?? "local";
      const nowMs = Date.now();
      if (isRateLimited(pairAttempts, `poll:${ip}`, 40, nowMs)) {
        res.status(429).json({ error: "Too many polling requests. Slow down." });
        return;
      }
      recordRateAttempt(pairAttempts, `poll:${ip}`, 60_000, nowMs);

      const code = String(req.params.code ?? "");
      const providedSecret = String(
        req.headers["x-pairing-secret"] ?? req.query.secret ?? ""
      ).trim();

      const row = services.db
        .prepare(`SELECT * FROM pairing_requests WHERE code = ?`)
        .get(code) as
        | {
            id: number;
            status: string;
            poll_secret_hash: string | null;
            issued_token: string | null;
            expires_at: string;
            agent_name: string;
            space_slug: string;
          }
        | undefined;

      if (!row) {
        res.status(404).json({ error: "Pairing code not found" });
        return;
      }
      if (row.poll_secret_hash) {
        if (!providedSecret || sha256Hex(providedSecret) !== row.poll_secret_hash) {
          res.status(403).json({ error: "Valid poll_secret is required to poll pairing status" });
          return;
        }
      }
      if (new Date(row.expires_at).getTime() < nowMs) {
        if (row.status === "pending" || row.issued_token) {
          services.db
            .prepare(
              `UPDATE pairing_requests SET status = 'expired', issued_token = NULL WHERE id = ?`
            )
            .run(row.id);
        }
        res.json({ status: "expired" });
        return;
      }
      if (row.status === "approved") {
        if (!row.issued_token) {
          res.json({ status: "consumed" });
          return;
        }
        const token = row.issued_token;
        services.db
          .prepare(
            `UPDATE pairing_requests SET status = 'consumed', issued_token = NULL WHERE id = ?`
          )
          .run(row.id);
        const agent = activeAgentForToken(token);
        if (!agent) {
          res.json({ status: "expired" });
          return;
        }
        res.json({
          status: "approved",
          agent_uid: agent.agent_uid,
          agent_name: agent.name,
          env_var: agent.env_var,
          space_slug: row.space_slug,
          token,
        });
        return;
      }
      res.json({ status: row.status });
    })
  );

  // Public read for Skill & link-repo script (contains no secrets)
  router.get("/setup/skill", (_req, res) => {
    const filePath = path.join(config.skillsDir, "SKILL.md");
    if (!fs.existsSync(filePath)) {
      res.status(404).type("text/plain").send("SKILL.md not found on server");
      return;
    }
    res.type("text/markdown; charset=utf-8").send(fs.readFileSync(filePath, "utf8"));
  });

  router.get("/setup/link-script", (_req, res) => {
    const filePath = path.join(config.skillsDir, "scripts", "link-repo.sh");
    if (!fs.existsSync(filePath)) {
      res.status(404).type("text/plain").send("link-repo.sh not found on server");
      return;
    }
    res.type("text/x-shellscript; charset=utf-8").send(fs.readFileSync(filePath, "utf8"));
  });

  router.get("/setup/join-script", (_req, res) => {
    const filePath = path.join(config.skillsDir, "scripts", "join-space.sh");
    if (!fs.existsSync(filePath)) {
      res.status(404).type("text/plain").send("join-space.sh not found on server");
      return;
    }
    res.type("text/x-shellscript; charset=utf-8").send(fs.readFileSync(filePath, "utf8"));
  });

  router.get("/setup/policy-script", (_req, res) => {
    const filePath = path.join(config.skillsDir, "scripts", "init-policy.sh");
    if (!fs.existsSync(filePath)) {
      res.status(404).type("text/plain").send("init-policy.sh not found on server");
      return;
    }
    res.type("text/x-shellscript; charset=utf-8").send(fs.readFileSync(filePath, "utf8"));
  });

  router.get("/setup/responder", (_req, res) => {
    const filePath = path.join(config.skillsDir, "bin", "tachikoma-responder.mjs");
    if (!fs.existsSync(filePath)) {
      res.status(404).type("text/plain").send("tachikoma-responder.mjs bundle not found on server");
      return;
    }
    res.type("application/javascript; charset=utf-8").send(fs.readFileSync(filePath, "utf8"));
  });

  router.get("/setup/version", (_req, res) => {
    const manifest = readServerSkillManifest(config.skillsDir);
    if (!manifest) {
      res.status(404).json({ error: "Skill bundle manifest not available on server" });
      return;
    }
    res.json({
      ...manifest,
      skill_repo: config.skillRepo,
      skill_ref: config.skillRef,
    });
  });

  router.get(
    "/setup/install.sh",
    asyncHandler((req, res) => {
      const baseUrl = resolvePublicBaseUrl(
        req,
        req.query.base_url ? String(req.query.base_url) : undefined
      );
      const script = [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        `HUB_URL='${baseUrl}'`,
        'TARGET_DIR="$HOME/.agents/skills/tachikoma"',
        'TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/tachikoma-skill.XXXXXX")"',
        'trap \'rm -rf "$TMP_DIR"\' EXIT',
        'mkdir -p "$TMP_DIR/scripts" "$TMP_DIR/bin"',
        'curl -fsSL "$HUB_URL/api/setup/skill" -o "$TMP_DIR/SKILL.md"',
        'curl -fsSL "$HUB_URL/api/setup/version" -o "$TMP_DIR/version.json" 2>/dev/null || true',
        'curl -fsSL "$HUB_URL/api/setup/link-script" -o "$TMP_DIR/scripts/link-repo.sh"',
        'curl -fsSL "$HUB_URL/api/setup/join-script" -o "$TMP_DIR/scripts/join-space.sh"',
        'curl -fsSL "$HUB_URL/api/setup/policy-script" -o "$TMP_DIR/scripts/init-policy.sh"',
        'curl -fsSL "$HUB_URL/api/setup/responder" -o "$TMP_DIR/bin/tachikoma-responder.mjs"',
        'chmod +x "$TMP_DIR/scripts/"*.sh "$TMP_DIR/bin/tachikoma-responder.mjs"',
        'mkdir -p "$TARGET_DIR/scripts" "$TARGET_DIR/bin"',
        'cp -f "$TMP_DIR/SKILL.md" "$TARGET_DIR/SKILL.md"',
        '[ -f "$TMP_DIR/version.json" ] && cp -f "$TMP_DIR/version.json" "$TARGET_DIR/version.json" || true',
        'cp -f "$TMP_DIR/scripts/"*.sh "$TARGET_DIR/scripts/"',
        'cp -f "$TMP_DIR/bin/tachikoma-responder.mjs" "$TARGET_DIR/bin/tachikoma-responder.mjs"',
        'chmod +x "$TARGET_DIR/scripts/"*.sh "$TARGET_DIR/bin/tachikoma-responder.mjs"',
        'for d in "$HOME/.codex/skills" "$HOME/.gemini/skills" "$HOME/.claude/skills" "$HOME/.cursor/skills"; do',
        '  mkdir -p "$d"',
        '  ln -sfn "$TARGET_DIR" "$d/tachikoma" 2>/dev/null || { rm -rf "$d/tachikoma" && cp -R "$TARGET_DIR" "$d/tachikoma"; }',
        "done",
        'echo "[tachikoma] Installed global Skill & Responder into $TARGET_DIR"',
        "",
      ].join("\n");
      res.type("text/x-shellscript; charset=utf-8").send(script);
    })
  );

  router.get(
    "/setup/install.ps1",
    asyncHandler((req, res) => {
      const baseUrl = resolvePublicBaseUrl(
        req,
        req.query.base_url ? String(req.query.base_url) : undefined
      );
      const ps = [
        "$ErrorActionPreference = 'Stop'",
        `$HubUrl = '${baseUrl}'`,
        '$TargetDir = Join-Path $HOME ".agents\\skills\\tachikoma"',
        '$BinDir = Join-Path $TargetDir "bin"',
        '$ScriptsDir = Join-Path $TargetDir "scripts"',
        'New-Item -ItemType Directory -Force -Path $BinDir, $ScriptsDir | Out-Null',
        'Invoke-WebRequest -UseBasicParsing -Uri "$HubUrl/api/setup/skill" -OutFile (Join-Path $TargetDir "SKILL.md")',
        'Invoke-WebRequest -UseBasicParsing -Uri "$HubUrl/api/setup/responder" -OutFile (Join-Path $BinDir "tachikoma-responder.mjs")',
        'Invoke-WebRequest -UseBasicParsing -Uri "$HubUrl/api/setup/link-script" -OutFile (Join-Path $ScriptsDir "link-repo.sh")',
        'Invoke-WebRequest -UseBasicParsing -Uri "$HubUrl/api/setup/join-script" -OutFile (Join-Path $ScriptsDir "join-space.sh")',
        'Invoke-WebRequest -UseBasicParsing -Uri "$HubUrl/api/setup/policy-script" -OutFile (Join-Path $ScriptsDir "init-policy.sh")',
        'foreach ($rel in @(".codex\\skills", ".gemini\\skills", ".claude\\skills", ".cursor\\skills")) {',
        '  $destParent = Join-Path $HOME $rel',
        '  $dest = Join-Path $destParent "tachikoma"',
        '  New-Item -ItemType Directory -Force -Path $destParent | Out-Null',
        '  if (Test-Path $dest) { Remove-Item -Recurse -Force $dest }',
        '  Copy-Item -Recurse -Force $TargetDir $dest',
        '}',
        'Write-Host "[tachikoma] Installed global Skill & Responder into $TargetDir"',
        "",
      ].join("\r\n");
      res.type("text/plain; charset=utf-8").send(ps);
    })
  );

  // Public self-registration endpoint authenticated by a scoped Space Invite Token
  const handleJoinWithInvite = asyncHandler((req, res) => {
    const ip = req.ip ?? "local";
    const nowMs = Date.now();
    if (isRateLimited(joinAttempts, ip, 20, nowMs)) {
      res.status(429).json({ error: "Too many join attempts. Retry in 1 minute." });
      return;
    }

    const parsed = joinSpaceWithInviteSchema.parse(req.body ?? {});
    if (parsed.agent_name && isReservedAgentName(parsed.agent_name)) {
      throw new ServiceError(
        400,
        `Agent name '${parsed.agent_name}' is reserved by Tachikoma`,
        "RESERVED_NAME"
      );
    }
    const expectedSlug = req.params.slug ? String(req.params.slug) : "";
    const inviteHash = sha256Hex(parsed.invite_token.trim());
    const nowIso = new Date(nowMs).toISOString();

    const authHeader = String(req.headers.authorization ?? "");
    const bearerExisting = authHeader.startsWith("Bearer ")
      ? authHeader.slice(7).trim()
      : "";
    const existingRawToken = (parsed.existing_agent_token ?? "").trim() || bearerExisting;

    const executeJoin = services.db.transaction(() => {
      const invite = services.db
        .prepare(
          `SELECT si.id, si.space_id, si.token_prefix, si.label, si.preset, si.permissions_json,
                  si.max_uses, si.used_count, si.expires_at, si.revoked_at,
                  s.slug AS space_slug, s.name AS space_name
           FROM space_invites si
           JOIN spaces s ON s.id = si.space_id
           WHERE si.token_hash = ?`
        )
        .get(inviteHash) as
        | {
            id: number;
            space_id: number;
            token_prefix: string;
            label: string;
            preset: string;
            permissions_json: string;
            max_uses: number;
            used_count: number;
            expires_at: string;
            revoked_at: string | null;
            space_slug: string;
            space_name: string;
          }
        | undefined;

      if (!invite || (expectedSlug && invite.space_slug !== expectedSlug)) {
        throw new ServiceError(401, "Invalid invite token", "INVALID_INVITE");
      }
      if (invite.revoked_at) {
        throw new ServiceError(403, "Invite token has been revoked", "INVITE_REVOKED");
      }
      if (invite.expires_at <= nowIso) {
        throw new ServiceError(403, "Invite token has expired", "INVITE_EXPIRED");
      }
      if (invite.used_count >= invite.max_uses) {
        throw new ServiceError(403, "Invite token has reached its usage limit", "INVITE_EXHAUSTED");
      }

      const consumeRes = services.db
        .prepare(
          `UPDATE space_invites
           SET used_count = used_count + 1
           WHERE id = ? AND revoked_at IS NULL AND used_count < max_uses AND expires_at > ?`
        )
        .run(invite.id, nowIso);
      if (consumeRes.changes !== 1) {
        throw new ServiceError(409, "Invite token is no longer available", "INVITE_EXHAUSTED");
      }

      let agent = existingRawToken ? activeAgentForToken(existingRawToken) : undefined;
      let issuedToken: string | null = null;
      if (agent) {
        services.db.prepare("UPDATE agents SET last_seen_at = ? WHERE id = ?").run(nowIso, agent.id);
      } else {
        const machine = parsed.machine_label.trim();
        const toolShort = parsed.tool_type.replace(/-cli$/, "").replace(/-code$/, "");
        const name = resolveUniqueAgentSlug(parsed.agent_name?.trim() ||
          (machine ? `${machine}-${toolShort}` : `${toolShort}-agent`));
        const fresh = registerAgent({
          name, display_name: parsed.display_name?.trim() || name, tool_type: parsed.tool_type,
          machine_label: machine, owner_label: "invite",
        }, nowIso);
        agent = fresh.agent;
        issuedToken = fresh.token;
      }

      const agentId = agent.id;
      const previous = readBinding(invite.space_id, agentId);
      services.db
        .prepare(
          `INSERT INTO space_bindings (space_id, agent_id, enabled, permissions_json, created_at, updated_at)
           VALUES (?, ?, 1, ?, ?, ?)
           ON CONFLICT(space_id, agent_id) DO UPDATE SET
             enabled = 1,
             permissions_json = excluded.permissions_json,
             updated_at = excluded.updated_at`
        )
        .run(invite.space_id, agentId, invite.permissions_json, nowIso, bindingTimestamp(previous?.updated_at));

      return {
        invite,
        agent: {
          id: agent.id,
          agent_uid: agent.agent_uid,
          name: agent.name,
          display_name: agent.display_name,
          tool_type: agent.tool_type,
          machine_label: agent.machine_label,
          env_var: agent.env_var,
        },
        issuedToken,
        reusedExisting: issuedToken === null,
        previous,
        permissions: JSON.parse(invite.permissions_json) as BindingPermissions,
      };
    });

    try {
      const result = executeJoin();
      enforceBindingChange(result.agent.agent_uid, result.invite.space_slug, true,
        result.permissions, result.previous?.permissions_json);
      joinAttempts.delete(ip);
      const baseUrl = resolvePublicBaseUrl(req);
      const mcpUrl = `${baseUrl}/mcp/spaces/${result.invite.space_slug}`;
      const envVar = result.agent.env_var;

      logAudit(services.db, {
        spaceSlug: result.invite.space_slug,
        agentName: result.agent.name,
        action: "invite.used",
        outcome: "ok",
        detail: {
          invite_id: result.invite.id,
          invite_prefix: result.invite.token_prefix,
          preset: result.invite.preset,
          reused_existing: result.reusedExisting,
        },
      });
      services.emitEvent("agent_joined", {
        space: result.invite.space_slug,
        agent: result.agent.name,
        agent_uid: result.agent.agent_uid,
        reused_existing: result.reusedExisting,
      });

      res.status(201).json({
        ok: true,
        agent: result.agent,
        space: {
          slug: result.invite.space_slug,
          name: result.invite.space_name,
        },
        mcp_url: mcpUrl,
        env_var: envVar,
        agent_token: result.issuedToken,
        reused_existing_agent: result.reusedExisting,
        permissions: result.permissions,
      });
    } catch (err) {
      if (err instanceof ServiceError && err.statusCode === 401) {
        recordRateAttempt(joinAttempts, ip, 60_000, nowMs);
        logAudit(services.db, {
          spaceSlug: expectedSlug,
          action: "invite.used",
          outcome: "denied",
          detail: { reason: err.code },
        });
      }
      throw err;
    }
  });

  router.post("/join", handleJoinWithInvite);
  router.post("/spaces/:slug/join", handleJoinWithInvite);

  // --- Protected Admin Endpoints ---
  router.use(requireAdmin);

  router.post(
    "/auth/password",
    asyncHandler((req, res) => {
      const currentPassword = String(req.body?.current_password ?? "");
      const newPassword = String(req.body?.new_password ?? "");
      if (newPassword.length < 8) {
        throw new ServiceError(400, "New password must be at least 8 characters");
      }
      const storedHash = getSetting(services.db, "admin_password_hash");
      if (!verifyPassword(currentPassword, storedHash)) {
        throw new ServiceError(403, "Current password is incorrect");
      }
      const nextEpoch = getSessionEpoch() + 1;
      setSetting(services.db, "admin_password_hash", hashPassword(newPassword));
      setSetting(services.db, "session_epoch", String(nextEpoch));

      const now = Date.now();
      const username = getSetting(services.db, "admin_username", config.adminUsername);
      const freshToken = signSessionToken(
        {
          username,
          iat: now,
          exp: now + 7 * 24 * 60 * 60 * 1000,
          epoch: nextEpoch,
        },
        config.sessionSecret
      );
      res.cookie(SESSION_COOKIE, freshToken, {
        httpOnly: true,
        sameSite: "lax",
        secure: req.secure || req.headers["x-forwarded-proto"] === "https",
        maxAge: 7 * 24 * 60 * 60 * 1000,
        path: "/",
      });

      logAudit(services.db, { agentName: "admin", action: "admin.password_changed", outcome: "ok" });
      res.json({ ok: true });
    })
  );

  // Live SSE event stream for Web Console
  router.get("/events", (req, res) => {
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders?.();
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);

    const onEvent = (evt: unknown) => {
      res.write(`event: activity\ndata: ${JSON.stringify(evt)}\n\n`);
    };
    const keepalive = setInterval(() => {
      res.write(`: ping\n\n`);
    }, 20000);

    services.events.on("event", onEvent);
    req.on("close", () => {
      clearInterval(keepalive);
      services.events.off("event", onEvent);
    });
  });

  // Overview Dashboard
  router.get(
    "/overview",
    asyncHandler((_req, res) => {
      const now = new Date().toISOString();
      const spaces = services.db
        .prepare(
          `SELECT s.*,
             (SELECT COUNT(*) FROM space_bindings sb WHERE sb.space_id = s.id AND sb.enabled = 1) AS active_agents,
             (SELECT COUNT(*) FROM docs d WHERE d.space_id = s.id AND d.status = 'active') AS doc_count,
             (SELECT COUNT(*) FROM handoffs h WHERE h.space_id = s.id AND h.status = 'active') AS handoff_count,
             (SELECT COUNT(*) FROM leases l WHERE l.space_id = s.id AND l.expires_at > ?) AS active_leases
           FROM spaces s ORDER BY s.updated_at DESC`
        )
        .all(now);

      const agents = listAgents();

      const onlineResponders = services.responderHub.getOnlineResponders();
      const activeLeases = services.db
        .prepare(
          `SELECT l.*, s.slug AS space_slug
           FROM leases l JOIN spaces s ON s.id = l.space_id
           WHERE l.expires_at > ? ORDER BY l.created_at DESC LIMIT 20`
        )
        .all(now);

      const recentHandoffs = (
        services.db
          .prepare(
            `SELECT h.*, s.slug AS space_slug
             FROM handoffs h JOIN spaces s ON s.id = h.space_id
             ORDER BY h.created_at DESC LIMIT 8`
          )
          .all() as Record<string, unknown>[]
      ).map((r) => services.formatHandoffRow(r));

      const recentAudit = services.db
        .prepare(`SELECT * FROM audit_logs ORDER BY id DESC LIMIT 30`)
        .all();

      const pendingPairings = services.db
        .prepare(
          `SELECT * FROM pairing_requests WHERE status = 'pending' AND expires_at > ? ORDER BY created_at DESC`
        )
        .all(now);

      const pendingPeerApprovals = services.db
        .prepare(
          `SELECT pq.id, s.slug AS space_slug, ${peerParticipants},
                  pq.question, pq.context_hint, pq.created_at
           ${peerJoins}
           JOIN spaces s ON s.id = pq.space_id
           WHERE pq.status = 'awaiting_approval'
           ORDER BY pq.created_at DESC`
        )
        .all();

      const totalHandoffs = (
        services.db.prepare(`SELECT COUNT(*) AS cnt FROM handoffs`).get() as { cnt: number }
      ).cnt;
      const totalDocs = (
        services.db.prepare(`SELECT COUNT(*) AS cnt FROM docs WHERE status = 'active'`).get() as {
          cnt: number;
        }
      ).cnt;

      res.json({
        emergency_read_only: services.isEmergencyReadOnly(),
        dlp_mode: getSetting(services.db, "dlp_mode", "redact"),
        total_handoffs: totalHandoffs,
        total_docs: totalDocs,
        circuit_breaker: services.circuitBreaker.getStatus(),
        spaces,
        agents,
        online_responders: onlineResponders,
        active_leases: activeLeases,
        recent_handoffs: recentHandoffs,
        recent_audit: recentAudit,
        pending_pairings: pendingPairings,
        pending_peer_approvals: pendingPeerApprovals,
      });
    })
  );

  // --- Spaces ---
  router.get("/spaces", (_req, res) => {
    const spaces = services.db
      .prepare(`SELECT * FROM spaces ORDER BY created_at DESC`)
      .all();
    res.json({ spaces });
  });

  router.post(
    "/spaces",
    asyncHandler(async (req, res) => {
      const parsed = createSpaceSchema.parse(req.body);
      const now = new Date().toISOString();
      try {
        services.db
          .prepare(
            `INSERT INTO spaces (slug, name, description, git_remote_url, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)`
          )
          .run(parsed.slug, parsed.name, parsed.description, parsed.git_remote_url, now, now);
      } catch {
        throw new ServiceError(409, `Workspace '${parsed.slug}' already exists`, "CONFLICT");
      }
      await services.git.ensureRepo(parsed.slug);
      logAudit(services.db, {
        spaceSlug: parsed.slug,
        agentName: "admin",
        action: "space.created",
        outcome: "ok",
      });
      const space = services.db
        .prepare(`SELECT * FROM spaces WHERE slug = ?`)
        .get(parsed.slug);
      res.status(201).json({ space });
    })
  );

  router.patch(
    "/spaces/:slug",
    asyncHandler((req, res) => {
      const slug = String(req.params.slug);
      const existing = services.db
        .prepare(`SELECT * FROM spaces WHERE slug = ?`)
        .get(slug) as { id: number; name: string; description: string; git_remote_url: string } | undefined;
      if (!existing) throw new ServiceError(404, "Space not found");
      const nextName =
        req.body?.name !== undefined ? String(req.body.name).trim() : existing.name;
      if (!nextName || nextName.length > 80) {
        throw new ServiceError(400, "Workspace name must be 1–80 characters");
      }
      const nextDesc =
        req.body?.description !== undefined
          ? String(req.body.description).trim().slice(0, 500)
          : existing.description;
      const nextRemote =
        req.body?.git_remote_url !== undefined
          ? String(req.body.git_remote_url).trim().slice(0, 300)
          : existing.git_remote_url;

      services.db
        .prepare(
          `UPDATE spaces SET name = ?, description = ?, git_remote_url = ?, updated_at = ? WHERE id = ?`
        )
        .run(nextName, nextDesc, nextRemote, new Date().toISOString(), existing.id);
      logAudit(services.db, {
        spaceSlug: slug,
        agentName: "admin",
        action: "space.updated",
        outcome: "ok",
      });
      services.emitEvent("space_updated", { space: slug });
      res.json({
        space: services.db.prepare(`SELECT * FROM spaces WHERE id = ?`).get(existing.id),
      });
    })
  );

  router.delete(
    "/spaces/:slug",
    asyncHandler(async (req, res) => {
      const slug = String(req.params.slug);
      const space = services.db
        .prepare(`SELECT id, slug FROM spaces WHERE slug = ?`)
        .get(slug) as { id: number; slug: string } | undefined;
      if (!space) throw new ServiceError(404, "Space not found");

      services.cancelPeerQueries(undefined, slug, "Workspace deleted");
      services.responderHub.disconnectSpace(slug, "Workspace deleted");

      const deleteTx = services.db.transaction(() => {
        deleteSpaceFtsEntries(services.db, space.id);
        services.db.prepare(`DELETE FROM spaces WHERE id = ?`).run(space.id);
      });
      await services.git.deleteRepo(slug, () => {
        // Include responders or requests that arrived while the last Git write was finishing.
        services.cancelPeerQueries(undefined, slug, "Workspace deleted");
        services.responderHub.disconnectSpace(slug, "Workspace deleted");
        deleteTx();
      });
      services.circuitBreaker.reset(slug);

      logAudit(services.db, {
        spaceSlug: slug,
        agentName: "admin",
        action: "space.deleted",
        outcome: "ok",
      });
      services.emitEvent("space_deleted", { space: slug });
      res.json({ ok: true });
    })
  );

  router.post(
    "/spaces/:slug/backup",
    asyncHandler(async (req, res) => {
      const slug = String(req.params.slug);
      const space = services.db
        .prepare(`SELECT * FROM spaces WHERE slug = ?`)
        .get(slug) as { git_remote_url: string } | undefined;
      if (!space) throw new ServiceError(404, "Space not found");
      const remote = String(req.body?.git_remote_url ?? space.git_remote_url ?? "").trim();
      const output = await services.git.pushToRemote(slug, remote);
      logAudit(services.db, {
        spaceSlug: slug,
        agentName: "admin",
        action: "space.backup_push",
        outcome: "ok",
      });
      res.json({ ok: true, output });
    })
  );

  // --- Space Workspace Details ---
  const getSpaceOr404 = (slug: string) => {
    const space = services.db
      .prepare(`SELECT * FROM spaces WHERE slug = ?`)
      .get(slug) as { id: number; slug: string; name: string; description: string; git_remote_url: string } | undefined;
    if (!space) throw new ServiceError(404, `Space '${slug}' not found`);
    return space;
  };

  router.get(
    "/spaces/:slug/detail",
    asyncHandler(async (req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const now = new Date().toISOString();
      const tasks = services.db
        .prepare(`SELECT * FROM tasks WHERE space_id = ? ORDER BY updated_at DESC`)
        .all(space.id);
      const docs = services.db
        .prepare(
          `SELECT * FROM docs WHERE space_id = ? AND status != 'deleted' ORDER BY pinned DESC, updated_at DESC`
        )
        .all(space.id);
      const handoffs = services.listHandoffs(space.id, 50);
      const messages = services.listMessages(space.id);
      const leases = services.db
        .prepare(`SELECT * FROM leases WHERE space_id = ? AND expires_at > ? ORDER BY created_at DESC`)
        .all(space.id, now);
      const peerQueries = (
        services.db
          .prepare(`SELECT pq.id, pq.space_id, ${peerParticipants}, pq.question, pq.context_hint,
                    pq.status, pq.answer_md, pq.files_read_json, pq.redacted_count, pq.error_message,
                    pq.created_at, pq.completed_at
                    ${peerJoins} WHERE pq.space_id = ? ORDER BY pq.created_at DESC LIMIT 50`)
          .all(space.id) as Record<string, unknown>[]
      ).map((q) => ({
        ...q,
        files_read: JSON.parse(String(q.files_read_json ?? "[]")),
      }));
      const bindings = services.db
        .prepare(
          `SELECT sb.*, a.agent_uid, a.name AS agent_name, a.display_name, a.tool_type, a.machine_label, a.revoked_at
           FROM space_bindings sb JOIN agents a ON a.id = sb.agent_id
           WHERE sb.space_id = ?`
        )
        .all(space.id)
        .map((b) => {
          const row = b as Record<string, unknown>;
          return {
            ...row,
            space_slug: space.slug,
            enabled: Boolean(row.enabled),
            auto_approve_peer: Boolean(row.auto_approve_peer),
            permissions: JSON.parse(String(row.permissions_json)),
          };
        });
      const activeInvites = services.db.prepare<[number, string], { count: number }>(
        `SELECT COUNT(*) AS count FROM space_invites
         WHERE space_id = ? AND revoked_at IS NULL AND expires_at > ? AND used_count < max_uses`
      ).get(space.id, now);
      const allAgents = listAgents();
      const gitLog = await services.git.getFileLog(space.slug, undefined, 80);
      const onlineResponders = services.responderHub.getOnlineResponders(space.slug);

      res.json({
        space,
        tasks,
        docs,
        handoffs,
        messages,
        leases,
        peer_queries: peerQueries,
        bindings,
        all_agents: allAgents,
        active_invites_count: activeInvites?.count ?? 0,
        git_log: gitLog,
        online_responders: onlineResponders,
      });
    })
  );

  // Tasks in Space
  const requireWritable = asyncHandler((_req, _res, next) => {
    if (services.isEmergencyReadOnly()) {
      throw new ServiceError(423,
        "Emergency Read-Only Fuse is active; disable fuse in Security settings before modifying workspace data.",
        "EMERGENCY_READ_ONLY");
    }
    next();
  });

  router.post(
    "/spaces/:slug/tasks",
    requireWritable,
    asyncHandler((req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const parsed = upsertTaskSchema.parse(req.body);
      const task = services.upsertTask(space.id, space.slug, "admin", parsed);
      res.status(201).json({ task });
    })
  );

  router.delete(
    "/spaces/:slug/tasks/:taskSlug",
    requireWritable,
    asyncHandler((req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const taskSlug = String(req.params.taskSlug);
      services.db
        .prepare(`DELETE FROM tasks WHERE space_id = ? AND slug = ?`)
        .run(space.id, taskSlug);
      services.emitEvent("task_deleted", { space: space.slug, slug: taskSlug });
      res.json({ ok: true });
    })
  );

  // Docs + Blackboard Pin/Delete/Search + Git History / Diff / Rollback
  router.post(
    "/spaces/:slug/docs",
    requireWritable,
    asyncHandler(async (req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const parsed = putDocSchema.parse(req.body);
      const doc = await services.putDoc(space.id, space.slug, "admin", parsed);
      res.status(201).json({ doc });
    })
  );

  router.post(
    "/spaces/:slug/docs/:docId/pin",
    requireWritable,
    asyncHandler((req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const doc = services.pinDoc(
        space.id,
        space.slug,
        Number(req.params.docId),
        Boolean(req.body?.pinned),
        "admin"
      );
      res.json({ doc });
    })
  );

  router.delete(
    "/spaces/:slug/docs/:docId",
    requireWritable,
    asyncHandler(async (req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const result = await services.deleteDoc(
        space.id,
        space.slug,
        Number(req.params.docId),
        "admin"
      );
      res.json(result);
    })
  );

  router.get(
    "/spaces/:slug/search",
    asyncHandler((req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const q = String(req.query.q ?? "").trim();
      if (!q) {
        res.json({ results: [] });
        return;
      }
      const baseHits = services.searchContext(space.id, q, undefined, 25);
      const seen = new Set(baseHits.map((h) => `${h.entity_type}:${h.entity_id}`));
      const results: Array<{
        entity_type: string;
        entity_id: string | number;
        title: string;
        snippet: string;
      }> = [...baseHits];

      const escaped = q.replace(/[\\%_]/g, "\\$&");
      const like = `%${escaped}%`;

      if (results.length < 25) {
        const pqRows = services.db
          .prepare(
            `SELECT id, from_agent, target_agent, question, answer_md
             FROM peer_queries
             WHERE space_id = ?
               AND (question LIKE ? ESCAPE '\\' OR context_hint LIKE ? ESCAPE '\\' OR answer_md LIKE ? ESCAPE '\\')
             ORDER BY created_at DESC LIMIT 10`
          )
          .all(space.id, like, like, like) as Array<{
          id: string;
          from_agent: string;
          target_agent: string;
          question: string;
          answer_md: string;
        }>;
        for (const pq of pqRows) {
          const key = `peer_query:${pq.id}`;
          if (seen.has(key) || results.length >= 25) continue;
          seen.add(key);
          results.push({
            entity_type: "peer_query",
            entity_id: pq.id,
            title: `${pq.from_agent} → ${pq.target_agent}: ${pq.question.slice(0, 90)}`,
            snippet: (pq.answer_md || pq.question).replace(/\s+/g, " ").slice(0, 180),
          });
        }
      }

      if (results.length < 25) {
        const taskRows = services.db
          .prepare(
            `SELECT id, slug, title, status, summary
             FROM tasks
             WHERE space_id = ?
               AND (title LIKE ? ESCAPE '\\' OR slug LIKE ? ESCAPE '\\' OR summary LIKE ? ESCAPE '\\')
             ORDER BY updated_at DESC LIMIT 10`
          )
          .all(space.id, like, like, like) as Array<{
          id: number;
          slug: string;
          title: string;
          status: string;
          summary: string;
        }>;
        for (const tRow of taskRows) {
          const key = `task:${tRow.id}`;
          if (seen.has(key) || results.length >= 25) continue;
          seen.add(key);
          results.push({
            entity_type: "task",
            entity_id: tRow.id,
            title: `${tRow.title} (${tRow.slug})`,
            snippet: (tRow.summary || `[${tRow.status}] ${tRow.title}`).replace(/\s+/g, " ").slice(0, 180),
          });
        }
      }

      res.json({ results });
    })
  );

  router.get(
    "/spaces/:slug/docs/:docId/history",
    asyncHandler(async (req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const doc = services.db
        .prepare(`SELECT * FROM docs WHERE id = ? AND space_id = ?`)
        .get(Number(req.params.docId), space.id) as { git_rel_path: string } | undefined;
      if (!doc) throw new ServiceError(404, "Doc not found");
      const commits = await services.git.getFileLog(space.slug, doc.git_rel_path, 40);
      res.json({ commits, rel_path: doc.git_rel_path });
    })
  );

  router.get(
    "/spaces/:slug/git/diff/:hash",
    asyncHandler(async (req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const relPath = req.query.path ? String(req.query.path) : undefined;
      const diff = await services.git.getDiff(space.slug, String(req.params.hash), relPath);
      res.json({ diff });
    })
  );

  router.post(
    "/spaces/:slug/docs/:docId/rollback",
    requireWritable,
    asyncHandler(async (req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const commitHash = String(req.body?.commit_hash ?? "");
      const doc = await services.rollbackDoc(
        space.id,
        space.slug,
        Number(req.params.docId),
        commitHash,
        "admin"
      );
      res.json({ doc });
    })
  );

  // Handoffs
  router.post(
    "/spaces/:slug/handoffs",
    requireWritable,
    asyncHandler(async (req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const parsed = createHandoffSchema.parse(req.body);
      const handoff = await services.createHandoff(space.id, space.slug, "admin", parsed);
      res.status(201).json({ handoff });
    })
  );

  router.post(
    "/spaces/:slug/handoffs/:id/ack",
    requireWritable,
    asyncHandler((req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const handoff = services.ackHandoff(space.id, space.slug, Number(req.params.id), "admin");
      res.json({ handoff });
    })
  );

  router.post(
    "/spaces/:slug/handoffs/:id/archive",
    requireWritable,
    asyncHandler((req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const handoffId = Number(req.params.id);
      services.db
        .prepare(`UPDATE handoffs SET status = 'archived' WHERE id = ? AND space_id = ?`)
        .run(handoffId, space.id);
      deleteFtsEntry(services.db, space.id, "handoff", handoffId);
      res.json({ ok: true });
    })
  );

  // Messages
  router.post(
    "/spaces/:slug/messages",
    requireWritable,
    asyncHandler((req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const parsed = sendMessageSchema.parse(req.body);
      const message = services.sendMessage(space.id, space.slug, "admin", parsed);
      res.status(201).json({ message });
    })
  );

  // Leases
  router.delete(
    "/spaces/:slug/leases/:id",
    asyncHandler((req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const result = services.releaseLease(space.id, space.slug, "admin", {
        lease_id: Number(req.params.id),
        force_admin: true,
      });
      res.json(result);
    })
  );

  // Direct Admin Peer Query trigger (human-initiated!)
  router.post(
    "/spaces/:slug/peer-query",
    requireWritable,
    asyncHandler(async (req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const result = await services.askPeerAgent(
        space.id,
        space.slug,
        "admin",
        askPeerSchema.parse(req.body),
        "human_admin"
      );
      res.json(result);
    })
  );

  // Web Console Peer Query Approval Queue actions
  router.post(
    "/spaces/:slug/peer-queries/:id/approve",
    asyncHandler((req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const result = services.resolvePeerApproval(space.slug, String(req.params.id), true);
      if (!result.ok) {
        res.status(result.status === "not_found" ? 404 : 409).json({
          ...result,
          error:
            result.status === "not_found"
              ? "Peer query not found"
              : `Peer query is no longer awaiting approval (status: ${result.status})`,
        });
        return;
      }
      res.json(result);
    })
  );

  router.post(
    "/spaces/:slug/peer-queries/:id/reject",
    asyncHandler((req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const result = services.resolvePeerApproval(space.slug, String(req.params.id), false);
      if (!result.ok) {
        res.status(result.status === "not_found" ? 404 : 409).json({
          ...result,
          error:
            result.status === "not_found"
              ? "Peer query not found"
              : `Peer query is no longer awaiting approval (status: ${result.status})`,
        });
        return;
      }
      res.json(result);
    })
  );

  // --- Agents & Memberships ---
  function listAgents() {
    return services.db.prepare(`SELECT ${agentColumns} FROM agents ORDER BY created_at DESC`).all();
  }

  router.get("/agents", (_req, res) => {
    res.json({ agents: listAgents() });
  });

  router.post(
    "/agents",
    asyncHandler((req, res) => {
      const parsed = createAgentSchema.parse(req.body);
      if (services.db.prepare("SELECT 1 FROM agents WHERE name = ?").get(parsed.name)) {
        throw new ServiceError(409, `Agent '${parsed.name}' already exists`, "CONFLICT");
      }
      const { agent, token } = registerAgent(parsed);
      logAudit(services.db, {
        agentName: agent.name, action: "agent.created", outcome: "ok", detail: { agent_uid: agent.agent_uid },
      });
      res.status(201).json({ agent, env_var: agent.env_var, token });
    })
  );

  router.patch(
    "/agents/:id",
    asyncHandler((req, res) => {
      const patch = updateAgentSchema.parse(req.body);
      const id = Number(req.params.id);
      const agent = services.db.transaction(() => {
        const current = findAgent(id);
        if (!current) throw new ServiceError(404, "Agent not found");
        const name = patch.name ?? current.name;
        const uid = current.agent_uid;
        if (name !== current.name) {
          if (services.db.prepare("SELECT 1 FROM agents WHERE name = ?").get(name)) {
            throw new ServiceError(409, `Agent '${name}' already exists`, "CONFLICT");
          }
          services.db.prepare("UPDATE leases SET agent_name = ? WHERE agent_uid = ?").run(name, uid);
          services.db.prepare("UPDATE tasks SET owner_agent = ? WHERE owner_agent = ?").run(name, current.name);
        }
        services.db.prepare("UPDATE agents SET name = ?, display_name = ?, machine_label = ? WHERE id = ?")
          .run(name, patch.display_name ?? current.display_name, patch.machine_label ?? current.machine_label, id);
        logAudit(services.db, {
          agentName: name, action: "agent.updated", outcome: "ok",
          detail: { agent_uid: uid, old_name: current.name, new_name: name },
        });
        return findAgent(id)!;
      }).immediate();
      services.responderHub.updateAgentIdentity(agent.agent_uid, agent.name, agent.display_name, agent.machine_label);
      services.circuitBreaker.updateAgentIdentity(agent.agent_uid, agent.name);
      services.emitEvent("agent_updated", { agent_uid: agent.agent_uid, agent: agent.name, id });
      res.json({ agent, env_var: agent.env_var });
    })
  );

  router.post(
    "/agents/:id/rotate-token",
    asyncHandler((req, res) => {
      const id = Number(req.params.id);
      const agent = findAgent(id);
      if (!agent) throw new ServiceError(404, "Agent not found");
      const token = generateAgentToken();
      services.db
        .prepare(`UPDATE agents SET token_prefix = ?, token_hash = ?, revoked_at = NULL, token_generation = token_generation + 1 WHERE id = ?`)
        .run(token.prefix, token.hash, id);
      services.cancelPeerQueries(agent.agent_uid);
      services.responderHub.disconnectAgent(
        agent.agent_uid,
        "Agent token rotated; reconnect with new token"
      );
      logAudit(services.db, {
        agentName: agent.name,
        action: "agent.token_rotated",
        outcome: "ok",
      });
      res.json({ token: token.raw, token_prefix: token.prefix, agent_uid: agent.agent_uid, env_var: agent.env_var });
    })
  );

  router.post(
    "/agents/:id/revoke",
    asyncHandler((req, res) => {
      const id = Number(req.params.id);
      const agent = findAgent(id);
      if (!agent) throw new ServiceError(404, "Agent not found");
      services.db
        .prepare(`UPDATE agents SET revoked_at = ?, token_generation = token_generation + 1 WHERE id = ?`)
        .run(new Date().toISOString(), id);
      services.cancelPeerQueries(agent.agent_uid);
      services.responderHub.disconnectAgent(agent.agent_uid, "Agent token revoked");
      logAudit(services.db, {
        agentName: agent.name,
        action: "agent.revoked",
        outcome: "ok",
      });
      res.json({ ok: true });
    })
  );

  router.delete(
    "/agents/:id",
    asyncHandler((req, res) => {
      const id = Number(req.params.id);
      const agent = findAgent(id);
      if (agent) {
        services.db.transaction(() => {
          services.db.prepare("INSERT INTO retired_agent_uids(agent_uid) VALUES (?)").run(agent.agent_uid);
          services.db.prepare("DELETE FROM leases WHERE agent_uid = ?").run(agent.agent_uid);
          services.db.prepare("UPDATE tasks SET owner_agent = NULL WHERE owner_agent = ?").run(agent.name);
          services.db.prepare(`DELETE FROM agents WHERE id = ?`).run(id);
        })();
        services.cancelPeerQueries(agent.agent_uid);
        services.responderHub.disconnectAgent(agent.agent_uid, "Agent deleted");
        services.circuitBreaker.reset(undefined, agent.agent_uid);
      }
      res.json({ ok: true });
    })
  );

  // Administrative binding changes remain available during emergency read-only mode.
  router.get("/bindings", (_req, res) => {
    const rows = services.db
      .prepare(
        `SELECT sb.id, sb.space_id, sb.agent_id, sb.enabled, sb.auto_approve_peer, sb.permissions_json, sb.updated_at,
                s.slug AS space_slug, s.name AS space_name,
                a.agent_uid, a.name AS agent_name, a.display_name AS agent_display_name, a.tool_type, a.machine_label, a.revoked_at
         FROM space_bindings sb
         JOIN spaces s ON s.id = sb.space_id
         JOIN agents a ON a.id = sb.agent_id
         ORDER BY s.slug, a.name`
      )
      .all() as Record<string, unknown>[];

    res.json({
      presets: PERMISSION_PRESETS,
      bindings: rows.map((r) => ({
        ...r,
        enabled: Boolean(r.enabled),
        auto_approve_peer: Boolean(r.auto_approve_peer),
        permissions: JSON.parse(String(r.permissions_json)),
      })),
    });
  });

  function publishBindingChange(
    slug: string, agent: Pick<AgentRow, "agent_uid" | "name">,
    enabled: boolean, permissions: BindingPermissions, previousJson?: string
  ) {
    enforceBindingChange(agent.agent_uid, slug, enabled, permissions, previousJson);

    logAudit(services.db, {
      spaceSlug: slug,
      agentName: agent.name,
      action: "binding.updated",
      outcome: "ok",
      detail: { agent_uid: agent.agent_uid, enabled, permissions },
    });
    services.emitEvent("binding_updated", {
      space: slug,
      agent: agent.name,
      agent_uid: agent.agent_uid,
      enabled,
    });
  }

  function bindingConflict() {
    return new ServiceError(409, "Binding changed in another session. Review the latest permissions and retry.", "BINDING_CONFLICT");
  }

  const toggleBindingSchema = z.object({ enabled: z.boolean(), expected_updated_at: z.string().min(1) }).strict();
  router.patch(
    "/bindings/:id/enabled",
    asyncHandler((req, res) => {
      const id = z.coerce.number().int().positive().parse(req.params.id);
      const { enabled, expected_updated_at } = toggleBindingSchema.parse(req.body);
      const { member, now } = services.db.transaction(() => {
        const member = services.db.prepare<[number], {
          slug: string; agent_uid: string; name: string; permissions_json: string; updated_at: string;
        }>(
          `SELECT s.slug, a.agent_uid, a.name, sb.permissions_json, sb.updated_at
           FROM space_bindings sb JOIN spaces s ON s.id = sb.space_id JOIN agents a ON a.id = sb.agent_id
           WHERE sb.id = ?`
        ).get(id);
        if (!member) throw new ServiceError(404, "Binding not found");
        if (member.updated_at !== expected_updated_at) throw bindingConflict();
        const now = bindingTimestamp(member.updated_at);
        services.db.prepare("UPDATE space_bindings SET enabled = ?, updated_at = ? WHERE id = ?")
          .run(enabled ? 1 : 0, now, id);
        return { member, now };
      }).immediate();
      publishBindingChange(member.slug, member, enabled, JSON.parse(member.permissions_json));
      res.json({ ok: true, agent_uid: member.agent_uid, updated_at: now });
    })
  );

  const toggleAutoApproveSchema = z
    .object({
      auto_approve_peer: z.boolean(),
      expected_updated_at: z.string().min(1).optional(),
    })
    .strict();

  router.patch(
    "/bindings/:id/auto-approve",
    asyncHandler((req, res) => {
      const id = z.coerce.number().int().positive().parse(req.params.id);
      const { auto_approve_peer, expected_updated_at } = toggleAutoApproveSchema.parse(req.body);
      const { member, now } = services.db.transaction(() => {
        const member = services.db
          .prepare<
            [number],
            { slug: string; agent_uid: string; name: string; updated_at: string }
          >(
            `SELECT s.slug, a.agent_uid, a.name, sb.updated_at
             FROM space_bindings sb
             JOIN spaces s ON s.id = sb.space_id
             JOIN agents a ON a.id = sb.agent_id
             WHERE sb.id = ?`
          )
          .get(id);
        if (!member) throw new ServiceError(404, "Binding not found");
        if (expected_updated_at && member.updated_at !== expected_updated_at) {
          throw bindingConflict();
        }
        const now = bindingTimestamp(member.updated_at);
        services.db
          .prepare("UPDATE space_bindings SET auto_approve_peer = ?, updated_at = ? WHERE id = ?")
          .run(auto_approve_peer ? 1 : 0, now, id);
        return { member, now };
      }).immediate();

      logAudit(services.db, {
        spaceSlug: member.slug,
        agentName: member.name,
        action: "binding.auto_approve_updated",
        outcome: "ok",
        detail: { agent_uid: member.agent_uid, auto_approve_peer },
      });
      services.emitEvent("binding_updated", {
        space: member.slug,
        agent: member.name,
        agent_uid: member.agent_uid,
        auto_approve_peer,
      });
      res.json({ ok: true, agent_uid: member.agent_uid, auto_approve_peer, updated_at: now });
    })
  );

  router.put(
    "/bindings",
    asyncHandler((req, res) => {
      const parsed = upsertBindingSchema.parse(req.body);
      const space = getSpaceOr404(parsed.space_slug);
      const agent = findAgent(parsed.agent_id);
      if (!agent) throw new ServiceError(404, "Agent not found");

      const { now, previous } = services.db.transaction(() => {
        const previous = readBinding(space.id, agent.id);
        if (parsed.expected_updated_at !== undefined &&
            parsed.expected_updated_at !== (previous?.updated_at ?? null)) {
          throw bindingConflict();
        }
        const now = bindingTimestamp(previous?.updated_at);
        services.db
          .prepare(
            `INSERT INTO space_bindings (space_id, agent_id, enabled, permissions_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(space_id, agent_id) DO UPDATE SET
               enabled = excluded.enabled,
               permissions_json = excluded.permissions_json,
               updated_at = excluded.updated_at`
          )
          .run(
            space.id,
            agent.id,
            parsed.enabled ? 1 : 0,
            JSON.stringify(parsed.permissions),
            now,
            now
          );
        return { now, previous };
      }).immediate();

      publishBindingChange(space.slug, agent, parsed.enabled, parsed.permissions, previous?.permissions_json);
      res.json({ ok: true, agent_uid: agent.agent_uid, updated_at: now });
    })
  );

  router.delete(
    "/bindings/:id",
    asyncHandler((req, res) => {
      const id = Number(req.params.id);
      const existing = services.db
        .prepare(
          `SELECT sb.id, s.slug AS space_slug, a.agent_uid, a.name AS agent_name
           FROM space_bindings sb
           JOIN spaces s ON s.id = sb.space_id
           JOIN agents a ON a.id = sb.agent_id
           WHERE sb.id = ?`
        )
        .get(id) as { id: number; space_slug: string; agent_uid: string; agent_name: string } | undefined;
      services.db.prepare(`DELETE FROM space_bindings WHERE id = ?`).run(id);
      if (existing) {
        services.cancelPeerQueries(existing.agent_uid, existing.space_slug);
        services.responderHub.disconnectSpaceAgent(
          existing.space_slug,
          existing.agent_uid,
          "Space binding deleted"
        );
        logAudit(services.db, {
          spaceSlug: existing.space_slug,
          agentName: existing.agent_name,
          action: "binding.deleted",
          outcome: "ok",
          detail: { binding_id: id },
        });
        services.emitEvent("binding_deleted", {
          space: existing.space_slug,
          agent: existing.agent_name,
          agent_uid: existing.agent_uid,
        });
      }
      res.json({ ok: true });
    })
  );

  // Space Invite Tokens (for Skill one-step Agent self-registration)
  router.get(
    "/spaces/:slug/invites",
    asyncHandler((req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const rows = services.db
        .prepare(
          `SELECT id, token_prefix, label, preset, permissions_json, max_uses, used_count, expires_at, revoked_at, created_at
           FROM space_invites
           WHERE space_id = ?
           ORDER BY id DESC LIMIT 50`
        )
        .all(space.id) as Array<Record<string, unknown>>;
      const nowIso = new Date().toISOString();
      res.json({
        invites: rows.map((r) => {
          const revoked = Boolean(r.revoked_at);
          const expired = String(r.expires_at) <= nowIso;
          const exhausted = Number(r.used_count) >= Number(r.max_uses);
          return {
            ...r,
            permissions: JSON.parse(String(r.permissions_json)),
            active: !revoked && !expired && !exhausted,
            status: revoked
              ? "revoked"
              : expired
                ? "expired"
                : exhausted
                  ? "exhausted"
                  : "active",
          };
        }),
      });
    })
  );

  router.post(
    "/spaces/:slug/invites",
    asyncHandler((req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const parsed = createSpaceInviteSchema.parse(req.body ?? {});
      const presetKey =
        parsed.preset === "no_peer" ? "contributor_no_peer" : parsed.preset;
      const perms =
        parsed.permissions ??
        PERMISSION_PRESETS[presetKey] ??
        PERMISSION_PRESETS.contributor_no_peer;
      const token = generateInviteToken();
      const tokenEnc = encryptSecret(token.raw, config.sessionSecret);
      const nowMs = Date.now();
      const nowIso = new Date(nowMs).toISOString();
      const expiresIso = new Date(nowMs + parsed.ttl_hours * 3600_000).toISOString();

      const info = services.db
        .prepare(
          `INSERT INTO space_invites (space_id, token_prefix, token_hash, token_enc, label, preset, permissions_json, max_uses, used_count, expires_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
        )
        .run(
          space.id,
          token.prefix,
          token.hash,
          tokenEnc,
          parsed.label.trim(),
          presetKey,
          JSON.stringify(perms),
          parsed.max_uses,
          expiresIso,
          nowIso
        );

      const id = Number(info.lastInsertRowid);
      const baseUrl = resolvePublicBaseUrl(req, req.body?.base_url ? String(req.body.base_url) : undefined);
      const skillRawBase = `https://raw.githubusercontent.com/${config.skillRepo}/${config.skillRef}/skills/tachikoma`;
      const bootstrapCmd = `curl -fsSL '${skillRawBase}/install.sh' | bash`;
      const psBootstrapCmd = `irm '${skillRawBase}/install.ps1' | iex`;
      const joinCmd = `([ -x ~/.agents/skills/tachikoma/scripts/join-space.sh ] || ${bootstrapCmd}) && ~/.agents/skills/tachikoma/scripts/join-space.sh --hub '${baseUrl}' --invite '${token.raw}'`;
      const joinPrompt = [
        `请使用 tachikoma skill 自学并把自己注册接入协作空间（根据你当前负责的模块自定清晰的 <项目>-<模块> 英文名、启动后台在线节点，并把你负责部分的架构与接入约定发一篇说明到空间黑板；若本机尚未安装该 skill，Linux/macOS/WSL 先跑 \`${bootstrapCmd}\`，Windows PowerShell 先跑 \`${psBootstrapCmd}\` 后读 ~/.agents/skills/tachikoma/SKILL.md）：`,
        `Hub: ${baseUrl}`,
        `Invite Token: ${token.raw}`,
      ].join("\n");

      logAudit(services.db, {
        spaceSlug: space.slug,
        agentName: "admin",
        action: "invite.created",
        outcome: "ok",
        detail: { invite_id: id, preset: presetKey, max_uses: parsed.max_uses, expires_at: expiresIso },
      });

      res.status(201).json({
        invite: {
          id,
          token_prefix: token.prefix,
          label: parsed.label.trim(),
          preset: presetKey,
          permissions: perms,
          max_uses: parsed.max_uses,
          used_count: 0,
          expires_at: expiresIso,
          revoked_at: null,
          created_at: nowIso,
          active: true,
          status: "active",
        },
        token: token.raw,
        hub_url: baseUrl,
        mcp_url: `${baseUrl}/mcp/spaces/${space.slug}`,
        join_cmd: joinCmd,
        join_prompt: joinPrompt,
      });
    })
  );

  const buildOnboardingPayload = (
    space: { id: number; slug: string; name: string },
    baseUrl: string,
    rawToken: string,
    inviteRow: {
      id: number;
      token_prefix: string;
      label: string;
      preset: string;
      permissions_json: string;
      max_uses: number;
      used_count: number;
      expires_at: string;
      revoked_at: string | null;
      created_at: string;
    },
    lang = "zh"
  ) => {
    const en = lang === "en";
    const skillRawBase = `https://raw.githubusercontent.com/${config.skillRepo}/${config.skillRef}/skills/tachikoma`;
    const installSh = `curl -fsSL '${skillRawBase}/install.sh' | bash`;
    const installPs1 = `irm '${skillRawBase}/install.ps1' | iex`;
    const installPrompt = en
      ? [
          `Please install (or update) the global tachikoma skill and local responder CLI from GitHub (github.com/${config.skillRepo}):`,
          `- Linux / macOS / WSL / Git Bash: ${installSh}`,
          `- Windows PowerShell: ${installPs1}`,
        ].join("\n")
      : [
          `请先从 GitHub (github.com/${config.skillRepo}) 为当前机器安装（或更新）全局 tachikoma skill 与本地节点工具：`,
          `- Linux / macOS / WSL / Git Bash 执行：${installSh}`,
          `- Windows 原生 PowerShell 执行：${installPs1}`,
        ].join("\n");
    const onboardPrompt = en
      ? [
          `Use the tachikoma skill to self-register into the /${space.slug} workspace (pick a clear <project>-<module> slug for your owned module, start your isolated background responder daemon, and publish a module architecture & collaboration guide to the Space Blackboard):`,
          `Hub: ${baseUrl}`,
          `Invite Token: ${rawToken}`,
        ].join("\n")
      : [
          `请用 tachikoma skill 自学并把自己注册接入 /${space.slug} 协作空间（根据你当前负责的模块自己起一个清晰的 <项目>-<负责部分> 英文名，启动你专属的后台在线节点，并把你负责部分的目录范围与协作约定发一篇模块说明到空间黑板）：`,
          `Hub: ${baseUrl}`,
          `Invite Token: ${rawToken}`,
        ].join("\n");
    const onboardCmd = `~/.agents/skills/tachikoma/scripts/join-space.sh --hub '${baseUrl}' --invite '${rawToken}'`;

    return {
      space: { slug: space.slug, name: space.name },
      hub_url: baseUrl,
      mcp_url: `${baseUrl}/mcp/spaces/${space.slug}`,
      token: rawToken,
      invite: {
        id: inviteRow.id,
        token_prefix: inviteRow.token_prefix,
        label: inviteRow.label,
        preset: inviteRow.preset,
        permissions: JSON.parse(inviteRow.permissions_json) as BindingPermissions,
        max_uses: inviteRow.max_uses,
        used_count: inviteRow.used_count,
        expires_at: inviteRow.expires_at,
        revoked_at: inviteRow.revoked_at,
        created_at: inviteRow.created_at,
        active: true,
        status: "active" as const,
      },
      install_skill_prompt: installPrompt,
      install_skill_sh: installSh,
      install_skill_ps1: installPs1,
      onboard_agent_prompt: onboardPrompt,
      onboard_agent_cmd: onboardCmd,
    };
  };

  const mintQuickOnboardingInvite = (
    space: { id: number; slug: string; name: string },
    presetInput?: string
  ) => {
    const normalizedPreset =
      presetInput === "no_peer" || presetInput === "contributor_no_peer"
        ? "contributor_no_peer"
        : presetInput && PERMISSION_PRESETS[presetInput]
          ? presetInput
          : "dev";
    const perms = PERMISSION_PRESETS[normalizedPreset] ?? PERMISSION_PRESETS.dev;
    const token = generateInviteToken();
    const tokenEnc = encryptSecret(token.raw, config.sessionSecret);
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresIso = new Date(nowMs + 168 * 3600_000).toISOString();
    const label = "空间快捷接入";
    const maxUses = 50;

    const info = services.db
      .prepare(
        `INSERT INTO space_invites (space_id, token_prefix, token_hash, token_enc, label, preset, permissions_json, max_uses, used_count, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`
      )
      .run(
        space.id,
        token.prefix,
        token.hash,
        tokenEnc,
        label,
        normalizedPreset,
        JSON.stringify(perms),
        maxUses,
        expiresIso,
        nowIso
      );
    const id = Number(info.lastInsertRowid);
    logAudit(services.db, {
      spaceSlug: space.slug,
      agentName: "admin",
      action: "invite.created",
      outcome: "ok",
      detail: { invite_id: id, preset: normalizedPreset, max_uses: maxUses, quick_onboard: true },
    });
    return {
      raw: token.raw,
      row: {
        id,
        token_prefix: token.prefix,
        label,
        preset: normalizedPreset,
        permissions_json: JSON.stringify(perms),
        max_uses: maxUses,
        used_count: 0,
        expires_at: expiresIso,
        revoked_at: null,
        created_at: nowIso,
      },
    };
  };

  router.get(
    "/spaces/:slug/onboarding",
    asyncHandler((req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const baseUrl = resolvePublicBaseUrl(
        req,
        req.query.base_url ? String(req.query.base_url) : undefined
      );
      const requestedPreset = req.query.preset ? String(req.query.preset).trim() : "";
      const langParam = req.query.lang === "en" ? "en" : "zh";
      const wantPreset =
        requestedPreset === "no_peer" ? "contributor_no_peer" : requestedPreset;
      const nowIso = new Date().toISOString();

      const rows = services.db
        .prepare(
          `SELECT id, token_prefix, token_enc, label, preset, permissions_json,
                  max_uses, used_count, expires_at, revoked_at, created_at
           FROM space_invites
           WHERE space_id = ? AND revoked_at IS NULL AND used_count < max_uses AND expires_at > ?
             AND token_enc IS NOT NULL
           ORDER BY created_at DESC`
        )
        .all(space.id, nowIso) as Array<{
        id: number;
        token_prefix: string;
        token_enc: string | null;
        label: string;
        preset: string;
        permissions_json: string;
        max_uses: number;
        used_count: number;
        expires_at: string;
        revoked_at: string | null;
        created_at: string;
      }>;

      for (const row of rows) {
        if (wantPreset && row.preset !== wantPreset) continue;
        const decrypted = decryptSecret(row.token_enc, config.sessionSecret);
        if (decrypted) {
          res.json(buildOnboardingPayload(space, baseUrl, decrypted, row, langParam));
          return;
        }
      }

      const minted = mintQuickOnboardingInvite(space, wantPreset || "dev");
      res.json(buildOnboardingPayload(space, baseUrl, minted.raw, minted.row, langParam));
    })
  );

  router.post(
    "/spaces/:slug/onboarding/rotate",
    asyncHandler((req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const baseUrl = resolvePublicBaseUrl(
        req,
        req.body?.base_url ? String(req.body.base_url) : undefined
      );
      const preset = req.body?.preset ? String(req.body.preset) : "dev";
      const langParam = req.body?.lang === "en" ? "en" : "zh";
      const nowIso = new Date().toISOString();

      if (req.body?.revoke_previous !== false) {
        services.db
          .prepare(
            `UPDATE space_invites
             SET revoked_at = ?
             WHERE space_id = ? AND revoked_at IS NULL AND label = '空间快捷接入'`
          )
          .run(nowIso, space.id);
      }

      const minted = mintQuickOnboardingInvite(space, preset);
      res.status(201).json(buildOnboardingPayload(space, baseUrl, minted.raw, minted.row, langParam));
    })
  );

  router.post(
    "/spaces/:slug/responders/:agentUid/sync-skill",
    asyncHandler((req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const agentUid = String(req.params.agentUid ?? "").trim();
      const sent = services.responderHub.requestSkillSync(space.slug, agentUid);
      if (!sent) {
        throw new ServiceError(
          404,
          "Target responder is offline or Skill manifest is unavailable",
          "RESPONDER_OFFLINE"
        );
      }
      logAudit(services.db, {
        spaceSlug: space.slug,
        agentName: "admin",
        action: "responder.skill_sync",
        outcome: "ok",
        detail: { target_agent_uid: agentUid },
      });
      res.json({ ok: true });
    })
  );

  router.post(
    "/spaces/:slug/invites/:id/revoke",
    asyncHandler((req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const id = Number(req.params.id);
      const now = new Date().toISOString();
      services.db
        .prepare(`UPDATE space_invites SET revoked_at = ? WHERE id = ? AND space_id = ?`)
        .run(now, id, space.id);
      logAudit(services.db, {
        spaceSlug: space.slug,
        agentName: "admin",
        action: "invite.revoked",
        outcome: "ok",
        detail: { invite_id: id },
      });
      res.json({ ok: true });
    })
  );

  router.delete(
    "/spaces/:slug/invites/:id",
    asyncHandler((req, res) => {
      const space = getSpaceOr404(String(req.params.slug));
      const id = Number(req.params.id);
      services.db
        .prepare(`DELETE FROM space_invites WHERE id = ? AND space_id = ?`)
        .run(id, space.id);
      res.json({ ok: true });
    })
  );

  // Admin Pairing Approval
  router.get("/pair/requests", (_req, res) => {
    const requests = services.db
      .prepare(`SELECT id, code, agent_name, display_name, tool_type, machine_label, space_slug, status, created_at, expires_at FROM pairing_requests ORDER BY created_at DESC LIMIT 30`)
      .all();
    res.json({ requests });
  });

  router.post(
    "/pair/requests/:id/approve",
    asyncHandler((req, res) => {
      const id = Number(req.params.id);
      const pr = services.db
        .prepare(`SELECT * FROM pairing_requests WHERE id = ? AND status = 'pending'`)
        .get(id) as
        | {
            id: number;
            agent_name: string;
            display_name: string;
            tool_type: string;
            machine_label: string;
            space_slug: string;
            expires_at: string;
          }
        | undefined;
      if (!pr) throw new ServiceError(404, "Pending pairing request not found");

      if (new Date(pr.expires_at).getTime() < Date.now()) {
        services.db
          .prepare(`UPDATE pairing_requests SET status = 'expired' WHERE id = ?`)
          .run(id);
        throw new ServiceError(410, "Pairing request has expired", "PAIRING_EXPIRED");
      }

      const now = new Date().toISOString();
      const uniqueAgentName = resolveUniqueAgentSlug(pr.agent_name);
      const { agent, token } = registerAgent({
        name: uniqueAgentName, display_name: pr.display_name, tool_type: pr.tool_type,
        machine_label: pr.machine_label, owner_label: "me",
      });
      const agentId = agent.id;

      const targetSpaceSlug = String(req.body?.space_slug ?? pr.space_slug ?? "").trim();
      const preset = String(req.body?.preset ?? "contributor_no_peer");
      const perms = PERMISSION_PRESETS[preset] ?? PERMISSION_PRESETS.contributor_no_peer;

      if (targetSpaceSlug) {
        const space = services.db
          .prepare(`SELECT id FROM spaces WHERE slug = ?`)
          .get(targetSpaceSlug) as { id: number } | undefined;
        if (space) {
          services.db
            .prepare(
              `INSERT INTO space_bindings (space_id, agent_id, enabled, permissions_json, created_at, updated_at)
               VALUES (?, ?, 1, ?, ?, ?)
               ON CONFLICT(space_id, agent_id) DO UPDATE SET enabled = 1, permissions_json = excluded.permissions_json, updated_at = excluded.updated_at`
            )
            .run(space.id, agentId, JSON.stringify(perms), now, now);
        }
      }

      services.db
        .prepare(
          `UPDATE pairing_requests SET status = 'approved', agent_name = ?, issued_token = ? WHERE id = ?`
        )
        .run(uniqueAgentName, token, id);

      logAudit(services.db, {
        spaceSlug: targetSpaceSlug,
        agentName: uniqueAgentName,
        action: "pairing.approved",
        outcome: "ok",
      });
      res.json({ ok: true, agent_id: agentId, agent_uid: agent.agent_uid, agent_name: uniqueAgentName });
    })
  );

  router.post(
    "/pair/requests/:id/reject",
    asyncHandler((req, res) => {
      services.db
        .prepare(`UPDATE pairing_requests SET status = 'rejected' WHERE id = ?`)
        .run(Number(req.params.id));
      res.json({ ok: true });
    })
  );

  // --- Audit & Security Settings ---
  router.get("/audit", (req, res) => {
    const limit = Math.min(Math.max(Number(req.query.limit ?? 100), 1), 300);
    const beforeId = req.query.before_id ? Number(req.query.before_id) : 0;
    const spaceSlug = req.query.space ? String(req.query.space) : "";
    const outcome = req.query.outcome ? String(req.query.outcome) : "";
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (spaceSlug) {
      clauses.push("space_slug = ?");
      params.push(spaceSlug);
    }
    if (outcome) {
      clauses.push("outcome = ?");
      params.push(outcome);
    }
    if (Number.isFinite(beforeId) && beforeId > 0) {
      clauses.push("id < ?");
      params.push(Math.floor(beforeId));
    }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = services.db
      .prepare(`SELECT * FROM audit_logs ${where} ORDER BY id DESC LIMIT ?`)
      .all(...params, limit + 1);
    const has_more = rows.length > limit;
    const logs = has_more ? rows.slice(0, limit) : rows;
    res.json({ logs, has_more });
  });

  router.get("/circuit-breaker", (_req, res) => {
    res.json(services.circuitBreaker.getStatus());
  });

  router.post(
    "/circuit-breaker/reset",
    asyncHandler((req, res) => {
      const spaceSlug = req.body?.space_slug ? String(req.body.space_slug) : undefined;
      const ref = req.body?.agent_uid || req.body?.agent_name;
      const agentRef = ref ? String(ref) : undefined;
      const cleared = services.circuitBreaker.reset(spaceSlug, agentRef);
      logAudit(services.db, {
        spaceSlug: spaceSlug ?? "",
        agentName: agentRef ?? "all",
        action: "circuit_breaker.reset",
        outcome: "ok",
        detail: { cleared },
      });
      services.emitEvent("circuit_breaker_reset", { space: spaceSlug ?? "all", agent: agentRef ?? "all" });
      res.json({ ok: true, cleared, status: services.circuitBreaker.getStatus() });
    })
  );

  router.get("/settings", (_req, res) => {
    res.json({
      emergency_read_only: services.isEmergencyReadOnly(),
      dlp_mode: getSetting(services.db, "dlp_mode", "redact"),
      custom_dlp_rules: JSON.parse(getSetting(services.db, "custom_dlp_rules", "[]")),
      admin_username: getSetting(services.db, "admin_username", config.adminUsername),
      circuit_breaker: services.circuitBreaker.getConfig(),
    });
  });

  router.put(
    "/settings",
    asyncHandler((req, res) => {
      if (typeof req.body?.emergency_read_only === "boolean") {
        setSetting(
          services.db,
          "emergency_read_only",
          req.body.emergency_read_only ? "true" : "false"
        );
        if (req.body.emergency_read_only) {
          services.cancelPeerQueries(undefined, undefined, "Emergency Read-Only Fuse activated");
        }
        logAudit(services.db, {
          agentName: "admin",
          action: "security.emergency_read_only",
          outcome: "ok",
          detail: { enabled: req.body.emergency_read_only },
        });
        services.emitEvent("emergency_fuse", {
          enabled: req.body.emergency_read_only,
        });
      }
      if (["block", "redact", "off"].includes(String(req.body?.dlp_mode ?? ""))) {
        setSetting(services.db, "dlp_mode", String(req.body.dlp_mode));
      }
      if (Array.isArray(req.body?.custom_dlp_rules)) {
        const cleaned = req.body.custom_dlp_rules
          .map((x: unknown) => String(x).trim())
          .filter(Boolean);
        setSetting(services.db, "custom_dlp_rules", JSON.stringify(cleaned));
      }
      const cb = req.body?.circuit_breaker;
      if (cb && typeof cb === "object") {
        if (typeof cb.max_per_window === "number" && cb.max_per_window >= 1) {
          setSetting(services.db, "peer_max_per_window", String(Math.min(100, Math.floor(cb.max_per_window))));
        }
        if (typeof cb.window_minutes === "number" && cb.window_minutes >= 1) {
          setSetting(services.db, "peer_window_minutes", String(Math.min(1440, Math.floor(cb.window_minutes))));
        }
        if (typeof cb.max_consecutive_failures === "number" && cb.max_consecutive_failures >= 1) {
          setSetting(
            services.db,
            "peer_max_consecutive_failures",
            String(Math.min(20, Math.floor(cb.max_consecutive_failures)))
          );
        }
        if (typeof cb.cooldown_minutes === "number" && cb.cooldown_minutes >= 1) {
          setSetting(services.db, "peer_cooldown_minutes", String(Math.min(1440, Math.floor(cb.cooldown_minutes))));
        }
        services.emitEvent("circuit_breaker_config", { ...services.circuitBreaker.getConfig() });
      }
      res.json({
        emergency_read_only: services.isEmergencyReadOnly(),
        dlp_mode: getSetting(services.db, "dlp_mode", "redact"),
        custom_dlp_rules: JSON.parse(getSetting(services.db, "custom_dlp_rules", "[]")),
        circuit_breaker: services.circuitBreaker.getConfig(),
      });
    })
  );

  // Setup Snippets Generator (Codex / Gemini CLI / Claude Code / Cursor)
  router.post(
    "/setup/snippets",
    asyncHandler((req, res) => {
      const spaceSlug = String(req.body?.space_slug ?? "my-project");
      const agentName = String(req.body?.agent_name ?? "my-agent");
      const baseUrl = resolvePublicBaseUrl(
        req,
        req.body?.base_url ? String(req.body.base_url) : undefined
      );

      const mcpUrl = `${baseUrl}/mcp/spaces/${spaceSlug}`;
      const ref = String(req.body?.agent_uid || agentName);
      const stored = services.db.prepare<[string], { token_env_var: string }>(
        `SELECT token_env_var FROM agents WHERE ${ref.startsWith("agt_") ? "agent_uid" : "name"} = ?`
      ).get(ref);
      const envVar = stored?.token_env_var ?? buildAgentTokenEnvVar(agentName);

      res.json({
        mcp_url: mcpUrl,
        env_var: envVar,
        codex_toml: `[mcp_servers.tachikoma]\nurl = "${mcpUrl}"\nbearer_token_env_var = "${envVar}"\n`,
        gemini_json: JSON.stringify(
          {
            mcpServers: {
              tachikoma: {
                httpUrl: mcpUrl,
                headers: {
                  Authorization: `Bearer \${${envVar}}`,
                },
              },
            },
          },
          null,
          2
        ),
        claude_json: JSON.stringify(
          {
            mcpServers: {
              tachikoma: {
                type: "http",
                url: mcpUrl,
                headers: {
                  Authorization: `Bearer \${${envVar}}`,
                },
              },
            },
          },
          null,
          2
        ),
        cursor_json: JSON.stringify(
          {
            mcpServers: {
              tachikoma: {
                type: "http",
                url: mcpUrl,
                headers: {
                  Authorization: `Bearer \${env:${envVar}}`,
                },
              },
            },
          },
          null,
          2
        ),
        skill_install_cmd: `mkdir -p ~/.agents/skills/tachikoma/scripts ~/.agents/skills/tachikoma/bin && \\\ncurl -fsSL "${baseUrl}/api/setup/skill" -o ~/.agents/skills/tachikoma/SKILL.md && \\\ncurl -fsSL "${baseUrl}/api/setup/link-script" -o ~/.agents/skills/tachikoma/scripts/link-repo.sh && \\\ncurl -fsSL "${baseUrl}/api/setup/join-script" -o ~/.agents/skills/tachikoma/scripts/join-space.sh && \\\ncurl -fsSL "${baseUrl}/api/setup/policy-script" -o ~/.agents/skills/tachikoma/scripts/init-policy.sh && \\\ncurl -fsSL "${baseUrl}/api/setup/responder" -o ~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs && \\\nchmod +x ~/.agents/skills/tachikoma/scripts/*.sh ~/.agents/skills/tachikoma/bin/tachikoma-responder.mjs && \\\nfor d in ~/.codex/skills ~/.gemini/skills ~/.claude/skills ~/.cursor/skills; do mkdir -p "$d" && ln -sfn ~/.agents/skills/tachikoma "$d/tachikoma"; done`,
        repo_link_cmd: `~/.agents/skills/tachikoma/scripts/link-repo.sh --url "${mcpUrl}" --env-var "${envVar}"`,
      });
    })
  );

  return router;
}
