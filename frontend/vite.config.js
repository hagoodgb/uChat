import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  // The proxy deliberately leaves the Host header alone (no changeOrigin):
  // the backend refuses requests whose Origin doesn't match their Host.
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://localhost:8787",
      },
      "/data": {
        target: "http://localhost:8787",
      },
    },
  },
});
