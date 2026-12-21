import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import express from "express";
import cookieParser from "cookie-parser";
import { loadConfig, type ServerConfig } from "./config.js";
import { openDatabase, type DbInstance } from "./db.js";
import { GitWorkspaceStore } from "./git-store.js";
import { ResponderHub } from "./responder-hub.js";
import { HubServices } from "./services.js";
import { createMcpRouter } from "./mcp-gateway.js";
import { createAdminRouter } from "./admin-api.js";
import { readServerSkillManifest } from "./skill-manifest.js";

export interface TachikomaApp {
  app: express.Express;
  server: http.Server;
  db: DbInstance;
  services: HubServices;
  responderHub: ResponderHub;
  config: ServerConfig;
  seededInitialAdmin: boolean;
  close: () => Promise<void>;
}

export function createTachikomaApp(overrides: Partial<ServerConfig> = {}): TachikomaApp {
  const config = loadConfig(overrides);
  let hadExistingAdmin = false;
  if (fs.existsSync(config.dbPath)) {
    hadExistingAdmin = true;
  }
  const db = openDatabase(config.dbPath, config.adminUsername, config.adminPassword);
  const spaceBySlug = db.prepare(`SELECT 1 FROM spaces WHERE slug = ?`);
  const git = new GitWorkspaceStore(config.workspacesDir, (slug) => Boolean(spaceBySlug.get(slug)));

  let servicesRef: HubServices | null = null;
  const responderHub = new ResponderHub(
    db,
    (type, payload) => {
      servicesRef?.emitEvent(type, payload);
    },
    (spaceSlug, agentUid) => {
      servicesRef?.cancelPendingApprovalsForResponder(spaceSlug, agentUid);
    },
    () => readServerSkillManifest(config.skillsDir)
  );
  const services = new HubServices(db, git, responderHub, config.publicBaseUrl);
  servicesRef = services;

  const app = express();
  app.set("trust proxy", "loopback");
  app.use(cookieParser());
  app.use(express.json({ limit: "2mb" }));

  // Health probe
  app.get("/health", (_req, res) => {
    res.json({
      status: "ok",
      service: "tachikoma",
      emergency_read_only: services.isEmergencyReadOnly(),
      online_responders: responderHub.getOnlineResponders().length,
    });
  });

  // MCP Streamable HTTP Gateway (/mcp/spaces/:slug)
  app.use("/mcp", createMcpRouter(services));

  // Admin REST + SSE API
  app.use("/api", createAdminRouter(services, config));

  // Serve built React frontend if available
  if (fs.existsSync(path.join(config.webDistDir, "index.html"))) {
    app.use(express.static(config.webDistDir));
    app.get("/{*splat}", (req, res, next) => {
      if (req.path.startsWith("/api/") || req.path.startsWith("/mcp/")) {
        next();
        return;
      }
      res.sendFile(path.join(config.webDistDir, "index.html"));
    });
  }

  const server = http.createServer(app);
  responderHub.attachUpgrade(server);

  return {
    app,
    server,
    db,
    services,
    responderHub,
    config,
    seededInitialAdmin: !hadExistingAdmin,
    close: async () => {
      services.close();
      responderHub.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    },
  };
}
