import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  logLevel: "warn",
  build: {
    // The API's content security policy allows files, but no inlined fonts.
    assetsInlineLimit: 0,
  },
  // For "npm run dev", next to a running "npm run rewind:up".
  server: { proxy: { "/api": "http://127.0.0.1:8080" } },
});
