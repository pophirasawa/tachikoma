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
  };
}
