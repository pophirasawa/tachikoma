import { createTachikomaApp } from "./app.js";

const instance = createTachikomaApp();

instance.server.listen(instance.config.port, instance.config.host, () => {
  console.log(
    `[tachikoma] Hub listening on http://${instance.config.host}:${instance.config.port}`
  );
  console.log(`[tachikoma] Data dir: ${instance.config.dataDir}`);
  console.log(
    `[tachikoma] Tip: Expose securely via Tailscale: tailscale serve --bg https / http://127.0.0.1:${instance.config.port}`
  );
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    console.log(`[tachikoma] Received ${sig}, shutting down...`);
    instance
      .close()
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  });
}
