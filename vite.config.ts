import type { ClientRequest, IncomingMessage } from "node:http";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const backend = `127.0.0.1:${process.env.IOT_DEV_BACKEND_PORT || "8001"}`;

function forwardClientAddress(request: ClientRequest, incoming: IncomingMessage) {
  // FastAPI uses the original host and client address to enforce local access.
  request.setHeader("X-Forwarded-For", incoming.socket.remoteAddress ?? "");
}

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [{ name: "three-webgl", test: /[/\\]three[/\\]build[/\\]three\.module\.js$/, includeDependenciesRecursively: false }],
        },
      },
    },
  },
  server: {
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    watch: { ignored: ["**/shared/vision-training/**"] },
    fs: {
      deny: [
        ".env", ".env.*", "*.{crt,pem,key,p12,pfx,cer,der}", ".npmrc", ".yarnrc.yml", "**/.git/**",
        "**/var/**", "**/data/**", "**/server/**", "**/iot_program/**", "**/shared/trace-history/**",
        "**/shared/workstation-defaults/**", "**/shared/vision-training/**",
      ],
    },
    proxy: {
      "/api": {
        target: `http://${backend}`,
        changeOrigin: false,
        configure(proxy) {
          proxy.on("proxyReq", forwardClientAddress);
        },
      },
      "/models": {
        target: `http://${backend}`,
        configure(proxy) { proxy.on("proxyReq", forwardClientAddress); },
      },
      "/ws": {
        target: `ws://${backend}`,
        ws: true,
        configure(proxy) { proxy.on("proxyReqWs", forwardClientAddress); },
      },
    },
  },
});
