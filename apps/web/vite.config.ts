import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          react: ["react", "react-dom/client"],
          motion: ["motion/react"],
          markdown: ["react-markdown", "remark-gfm"],
          icons: ["lucide-react"],
          shared: ["zod", "@tachikoma/shared"],
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:8765",
      "/mcp": "http://127.0.0.1:8765",
      "/health": "http://127.0.0.1:8765",
    },
  },
});
