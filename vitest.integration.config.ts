import { defineConfig } from "vitest/config";

// "npm run test:integration". These need Docker, so "npm test" leaves them out.
export default defineConfig({
  test: {
    include: ["tools/integration/test/*.integration.ts"],
    testTimeout: 30_000,
    hookTimeout: 180_000, // The first run downloads the images.
  },
});
