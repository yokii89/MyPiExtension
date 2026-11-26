import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Pi's extension loader uses native import.meta.resolve. Keep Pi packages
  // external so Vitest's module runner does not replace that API. The workspace
  // installs one Pi version, sharing the native pi-ai registry with faux models.
  test: {
    setupFiles: [fileURLToPath(new URL("./test/setup.ts", import.meta.url))],
    // Local reporting only — deliberately no `thresholds`, and not wired into
    // CI. src/index.ts is mostly the /agents wizard, which is TUI flow with
    // almost no logic and is not worth a fake-TUI harness; any global floor
    // would therefore either sit below what the rest of the suite achieves
    // (and ratchet down as tests are deleted) or force exactly that harness.
    // Coverage here measures lines touched, not behavior pinned.
    //
    // `istanbul`, NOT the `v8` default. v8 under-reports badly on this suite:
    // `src/env.ts` came out at 54.54% for the full run but 90.9% for
    // `vitest run --coverage test/env.test.ts` — coverage cannot fall as more
    // tests run. Bisecting pins it on test/subagents-print-mode-e2e.test.ts,
    // which boots a REAL pi session; pi's own resource loader re-loads the
    // extension and its imports, so the same source file appears to v8 twice —
    // once executed, once barely — and the merge takes the wrong one rather
    // than the union. The damage was not confined to env.ts: v8 also reported
    // module-level `const` declarations in src/settings.ts as uncovered, which
    // is impossible since they run on import.
    //
    // istanbul instruments at transform time and accumulates per source path,
    // so a second load adds to the same counters instead of shadowing them.
    // Same suite, same run: v8 68.6% vs istanbul 76.5% statements, and the
    // per-file numbers now match what a single-file run reports. If you switch
    // this back to v8, re-check env.ts against `--coverage test/env.test.ts`
    // before trusting anything the table says.
    coverage: {
      provider: "istanbul",
      reporter: ["text", "html"],
      include: ["src/**/*.ts"],
    },
  },
  resolve: { dedupe: ["@earendil-works/pi-ai"] },
});
