import path from "path"
import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vitest/config"

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    dedupe: ["react", "react-dom", "livekit-client", "@chaitin/magicmeet", "lucide-react"],
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  test: {
    server: { deps: { inline: ["@chaitin/magicmeet"] } },
    environment: "jsdom",
    environmentOptions: {
      jsdom: {
        url: "http://localhost/",
      },
    },
    setupFiles: "./src/test/setup.ts",
  },
})
