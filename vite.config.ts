import { existsSync, readdirSync, readFileSync } from "node:fs";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

/** Fonts, character maps and decoders the PDF viewer loads when a document needs them. */
function pdfFiles(): Plugin {
  const root = new URL("./node_modules/pdfjs-dist/", import.meta.url);
  const folders = ["cmaps", "standard_fonts", "wasm", "iccs"];
  return {
    name: "pdf-files",
    configureServer(server) {
      server.middlewares.use("/pdf", (req, res, next) => {
        const [, folder, file] = (req.url ?? "").split("?")[0].split("/");
        if (!folders.includes(folder) || !/^[\w.-]+$/.test(file ?? "") || file.includes("..")) return next();
        const path = new URL(`${folder}/${file}`, root);
        if (!existsSync(path)) return next();
        if (file.endsWith(".js")) res.setHeader("Content-Type", "text/javascript");
        if (file.endsWith(".wasm")) res.setHeader("Content-Type", "application/wasm");
        res.end(readFileSync(path));
      });
    },
    generateBundle() {
      for (const folder of folders) {
        for (const file of readdirSync(new URL(folder, root))) {
          this.emitFile({ type: "asset", fileName: `pdf/${folder}/${file}`, source: readFileSync(new URL(`${folder}/${file}`, root)) });
        }
      }
    },
  };
}

export default defineConfig({
  define: { __DESKTOP__: JSON.stringify(Boolean(process.env.TAURI_ENV_PLATFORM)) },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("/node_modules/react-dom/") || id.includes("/node_modules/react/")) return "react";
          if (id.includes("/node_modules/lucide-react/")) return "icons";
        },
      },
    },
  },
  plugins: [react(), tailwindcss(), pdfFiles()],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
});
