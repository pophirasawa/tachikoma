import path from "node:path";
import crypto from "node:crypto";

export interface ServerConfig {
  host: string;
  port: number;
  dataDir: string;
  dbPath: string;
  workspacesDir: string;
  webDistDir: string;
  skillsDir: string;
  adminUsername: string;
  adminPassword: string;
  generatedAdminPassword?: boolean;
  sessionSecret: string;
  publicBaseUrl: string;
  skillRepo: string;
  skillRef: string;
}

export function loadConfig(overrides: Partial<ServerConfig> = {}): ServerConfig {
  const dataDir = path.resolve(
    overrides.dataDir ?? process.env.TACHIKOMA_DATA_DIR ?? path.resolve(process.cwd(), "data")
  );
  const explicitAdminPassword =
    overrides.adminPassword ?? process.env.TACHIKOMA_ADMIN_PASS?.trim();
  const generatedAdminPassword = !explicitAdminPassword;
  const adminPassword =
    explicitAdminPassword || crypto.randomBytes(18).toString("base64url");

  const rawRepo = (
    overrides.skillRepo ??
    process.env.TACHIKOMA_SKILL_REPO ??
    "pophirasawa/tachikoma"
  ).trim();
  const skillRepo = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(rawRepo)
    ? rawRepo
    : "pophirasawa/tachikoma";
  const rawRef = (overrides.skillRef ?? process.env.TACHIKOMA_SKILL_REF ?? "main").trim();
  const skillRef = /^[A-Za-z0-9._/-]+$/.test(rawRef) ? rawRef : "main";

  return {
    host: overrides.host ?? process.env.TACHIKOMA_HOST ?? "127.0.0.1",
    port: overrides.port ?? Number(process.env.TACHIKOMA_PORT ?? "8765"),
    dataDir,
    dbPath: overrides.dbPath ?? path.join(dataDir, "tachikoma.db"),
    workspacesDir: overrides.workspacesDir ?? path.join(dataDir, "workspaces"),
    webDistDir:
      overrides.webDistDir ??
      process.env.TACHIKOMA_WEB_DIST ??
      path.resolve(process.cwd(), "../web/dist"),
    skillsDir:
      overrides.skillsDir ??
      process.env.TACHIKOMA_SKILLS_DIR ??
      path.resolve(process.cwd(), "../../skills/tachikoma"),
    adminUsername: overrides.adminUsername ?? process.env.TACHIKOMA_ADMIN_USER ?? "admin",
    adminPassword,
    generatedAdminPassword,
    sessionSecret:
      overrides.sessionSecret ??
      process.env.TACHIKOMA_SESSION_SECRET ??
      crypto.randomBytes(32).toString("hex"),
    publicBaseUrl: overrides.publicBaseUrl ?? process.env.TACHIKOMA_PUBLIC_URL ?? "",
    skillRepo,
    skillRef,
  };
}
