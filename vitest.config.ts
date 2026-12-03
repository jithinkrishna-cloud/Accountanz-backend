import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Database tests share one MySQL database: running their files side by side lets one file's rows change another's
    // counts (e.g. "a second run adds nothing"). Run files one after another when they're enabled.
    fileParallelism: process.env.RUN_DB_TESTS !== "1",
  },
});
