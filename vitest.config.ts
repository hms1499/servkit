import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // Tests run on the source. Outside Vitest the package name resolves to dist.
    alias: { "@hms1499/servkit": fileURLToPath(new URL("./src/index.ts", import.meta.url)) },
  },
  test: {
    unstubEnvs: true,
    unstubGlobals: true,
  },
});
