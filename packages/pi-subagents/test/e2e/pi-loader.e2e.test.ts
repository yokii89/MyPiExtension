import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire, findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, it, vi } from "vitest";
import { fauxModelBackend } from "../helpers/faux-model-backend.js";
import { registerFauxProvider } from "../helpers/pi-ai.js";
import { runPrintMode } from "../helpers/print-mode-runner.js";

const require = createRequire(import.meta.url);
const PROBE = fileURLToPath(new URL("../fixtures/e2e-probe-ext.mjs", import.meta.url));

describe("native Pi extension loading", () => {
  it("shares the native faux registry and executes a loaded extension tool in a real session", async () => {
    const manifest = findPackageJSON("@earendil-works/pi-ai", import.meta.url);
    if (!manifest) throw new Error("Cannot resolve the installed pi-ai package");
    const nativeAi = require(join(dirname(manifest), "dist/compat.js")) as {
      registerFauxProvider: typeof registerFauxProvider;
    };
    expect(registerFauxProvider).toBe(nativeAi.registerFauxProvider);

    const cwd = mkdtempSync(join(tmpdir(), "pi-loader-e2e-"));
    const marker = join(cwd, "probe.txt");
    const faux = registerFauxProvider({ provider: "loader-e2e" });
    const model = faux.getModel();
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("e2e_probe", { marker }), { stopReason: "toolUse" }),
      fauxAssistantMessage("native loader ok"),
    ]);
    let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
    try {
      const settingsManager = SettingsManager.inMemory({
        compaction: { enabled: false },
        retry: { enabled: false },
      });
      const loader = new DefaultResourceLoader({
        cwd,
        agentDir: cwd,
        settingsManager,
        noExtensions: true,
        additionalExtensionPaths: [PROBE],
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
      });
      await loader.reload();
      const extensions = loader.getExtensions();
      expect(extensions.errors, "Pi extension loader errors").toEqual([]);
      expect(extensions.extensions.flatMap((extension) => [...extension.tools.keys()])).toContain("e2e_probe");

      ({ session } = await createAgentSession({
        cwd,
        agentDir: cwd,
        model,
        ...fauxModelBackend(model),
        resourceLoader: loader,
        sessionManager: SessionManager.inMemory(cwd),
        settingsManager,
        tools: ["e2e_probe"],
      }));
      await session.bindExtensions({});
      await session.prompt("Call e2e_probe, then reply.");
      expect(readFileSync(marker, "utf-8")).toBe("probed");
      expect(faux.state.callCount).toBe(2);
      expect(session.messages.at(-1)).toMatchObject({
        role: "assistant",
        content: [{ type: "text", text: "native loader ok" }],
      });
    } finally {
      try {
        await session?.extensionRunner?.emit({ type: "session_shutdown", reason: "quit" });
      } finally {
        session?.dispose();
        faux.unregister();
        rmSync(cwd, { recursive: true, force: true });
      }
    }
  }, 30_000);

  it("reports loader errors before prompting and restores the runner environment", async () => {
    const cwd = process.cwd();
    const home = process.env.HOME;
    const agentDir = process.env.PI_CODING_AGENT_DIR;
    const respond = vi.fn(() => "must not run");
    await expect(runPrintMode({
      prompt: "go",
      live: false,
      respond,
      extensionFactories: [() => { throw new Error("loader-probe exploded"); }],
    })).rejects.toThrow(/failed to load extensions:[\s\S]*loader-probe exploded/);
    expect(respond).not.toHaveBeenCalled();
    expect(process.cwd()).toBe(cwd);
    expect(process.env.HOME).toBe(home);
    expect(process.env.PI_CODING_AGENT_DIR).toBe(agentDir);
  }, 30_000);
});
