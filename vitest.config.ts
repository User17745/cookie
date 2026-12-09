import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Git worktrees live in .worktrees/ inside the checkout; don't run their copies of the tests.
    exclude: [...configDefaults.exclude, ".worktrees/**"],
  },
});
