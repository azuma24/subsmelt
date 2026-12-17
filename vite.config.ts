import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(path.join(__dirname, "package.json"), "utf8")) as { version: string };

/**
 * input-switch-polyfill fetches its stylesheet from beside its own module,
 * which in the build is the chunk in assets/. The bundle does not keep the
 * file there on its own, so ship it where the fetch looks.
 */
function switchPolyfillStylesheet(): Plugin {
  return {
    name: "switch-polyfill-stylesheet",
    apply: "build",
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "assets/input-switch-polyfill.css",
        source: readFileSync(path.join(__dirname, "node_modules/input-switch-polyfill/input-switch-polyfill.css")),
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), switchPolyfillStylesheet()],
  root: ".",
  server: {
    port: 5173,
    proxy: {
      "/api": "http://localhost:3000",
    },
  },
  build: {
    outDir: "dist/client",
    // jschardet's detection model is a 1.1 MB chunk that only a non-UTF-8
    // subtitle ever loads; the default 500 kB warning would fire on it alone.
    chunkSizeWarningLimit: 1200,
    rolldownOptions: {
      output: {
        // The framework changes once per release and the app code on every
        // one; splitting them keeps the framework chunk cached across
        // releases. Locale bundles and the converter's libraries already split
        // through dynamic import.
        advancedChunks: {
          groups: [
            { name: "react", test: /node_modules[\\/](react|react-dom|react-router|react-router-dom|scheduler)[\\/]/ },
            {
              name: "vendor",
              test: /node_modules[\\/]@tanstack[\\/]/,
            },
          ],
        },
      },
    },
  },
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
});
