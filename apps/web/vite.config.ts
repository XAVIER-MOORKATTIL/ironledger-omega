import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      "/healthz": "http://localhost:10000",
      "/readyz": "http://localhost:10000",
      "/api": "http://localhost:10000"
    }
  }
})
