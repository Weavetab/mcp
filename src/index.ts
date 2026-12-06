#!/usr/bin/env node
// src/index.ts — Weavetab V3 CLI entrypoint

import { assertNotRoot } from "./security/guard.js";
import { loadConfig, saveConfig, getCachedConfig, GLOBAL_CONFIG_PATH, GLOBAL_CONFIG_DIR, getConfigMode, getConfigAttachPort, getConfigAgentId, getConfigBrowserType, getConfigBrowserPath, getConfigRole, getConfigHeadless, getConfigExtension, getElectronApps, getConfigMaxTabs, getConfigSessionTimeout, getConfigNavigationTimeout, getConfigIdleTimeout, getConfigMaxActionsPerMinute, getConfigTelemetry, getConfigBlock, getConfigAllow, getConfigPolicies, getConfigProxy, getDownloadDir, getOutputDir, getConfigDevMode } from "./config/loader.js";
import { startServer } from "./server.js";
import { checkForUpdates } from "./cli/updater.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";
import chalk from "chalk";
import boxen from "boxen";
import pc from "picocolors";
import { WEAVETAB_VERSION } from "./version.js";

const _SERVER_LOCK_DIR = path.join(os.homedir(), ".weavetab-system", "locks");

function _isProcessAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function _reapStaleBrowserLock(): void {
  try {
    const browserLockFile = path.join(_SERVER_LOCK_DIR, ".weavetab.lock");
    if (fs.existsSync(browserLockFile)) {
      const lockData = JSON.parse(fs.readFileSync(browserLockFile, "utf-8"));
      if (lockData.pid && !_isProcessAlive(lockData.pid)) {
        fs.unlinkSync(browserLockFile);
      }
    }
  } catch { /* ignore */ }
}

const isInteractive = process.stdin.isTTY;

function printBootBanner(port: number, isWs = false): void {
  process.stderr.write("\n");
  process.stderr.write(chalk.bgHex("#3b82f6").bold("  Weavetab  ") + chalk.hex("#3b82f6")("  server  \n\n"));
  const config = getCachedConfig();
  process.stderr.write(chalk.gray(`  mode      `) + chalk.green(getConfigMode(config) || "session") + "\n");
  if (isWs) {
    process.stderr.write(chalk.gray(`  ws host   `) + chalk.cyan(`127.0.0.1:${port}`) + "\n");
    process.stderr.write(chalk.yellow("  security: ") + "CDP & WebSocket bound strictly to 127.0.0.1 (Bearer token + Origin check enforced)\n\n");
  } else {
    process.stderr.write(chalk.gray(`  cdp port  `) + chalk.cyan(port === 0 ? "dynamic (auto-assigned)" : String(port)) + "\n");
    process.stderr.write(chalk.yellow("  security: ") + "CDP port is bound to 127.0.0.1\n\n");
  }
}

function findLocalSdkCli(startDir: string): string | null {
  let dir = path.resolve(startDir);
  while (true) {
    const candidate = path.join(dir, "node_modules", "@weavetab", "sdk", "dist", "cli.js");
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function findGlobalSdkBin(): string | null {
  const pathEnv = process.env.PATH || "";
  const isWin = process.platform === "win32";
  const names = isWin ? ["weavetab-sdk.cmd", "weavetab-sdk.exe", "weavetab-sdk"] : ["weavetab-sdk"];
  for (const dir of pathEnv.split(path.delimiter)) {
    if (!dir) continue;
    for (const name of names) {
      const full = path.join(dir, name);
      if (fs.existsSync(full)) return full;
    }
  }
  return null;
}

async function forwardToSdk(sdkArgs: string[]): Promise<void> {
  const { spawnSync } = await import("node:child_process");
  const localCli = findLocalSdkCli(process.cwd());
  if (localCli) {
    const res = spawnSync(process.execPath, [localCli, ...sdkArgs], { stdio: "inherit", shell: false });
    process.exitCode = res.status ?? (res.error ? 1 : 0);
    return;
  }

  const globalBin = findGlobalSdkBin();
  if (globalBin) {
    const isWinCmd = process.platform === "win32" && globalBin.toLowerCase().endsWith(".cmd");
    if (isWinCmd) {
      // global npm .cmd shim lives beside node_modules/@weavetab/sdk/dist/cli.js — bypass cmd.exe
      const siblingJs = path.join(path.dirname(globalBin), "node_modules", "@weavetab", "sdk", "dist", "cli.js");
      if (fs.existsSync(siblingJs)) {
        const res = spawnSync(process.execPath, [siblingJs, ...sdkArgs], { stdio: "inherit", shell: false });
        process.exitCode = res.status ?? (res.error ? 1 : 0);
        return;
      }
      if (sdkArgs.some((a) => /[\r\n\0&|;<>^%`]/.test(a))) {
        console.error(pc.red("[weavetab] unsafe characters in SDK arguments"));
        process.exitCode = 1;
        return;
      }
      const res = spawnSync("cmd.exe", ["/d", "/s", "/c", globalBin, ...sdkArgs], { stdio: "inherit" });
      process.exitCode = res.status ?? (res.error ? 1 : 0);
      return;
    }
    const res = spawnSync(globalBin, sdkArgs, { stdio: "inherit", shell: false });
    process.exitCode = res.status ?? (res.error ? 1 : 0);
    return;
  }

  const sub = sdkArgs.length > 0 ? sdkArgs.join(" ") : "help";
  console.error(pc.yellow(`\n[weavetab] '@weavetab/sdk' is not installed (needed for 'weavetab ${sub}').`));
  console.error(pc.dim("  run once: ") + pc.cyan(`npx -y @weavetab/sdk ${sub}`));
  console.error(pc.dim("  install:  ") + pc.cyan("npm i -D @weavetab/sdk") + pc.dim("  (or -g for global)"));
  console.error(pc.dim("  docs:     ") + pc.cyan("https://weavetab.dev/docs/sdk-overview\n"));
  process.exitCode = 1;
}

async function main(): Promise<void> {
  assertNotRoot();

  const args = process.argv.slice(2);

  // Global flags only when invoked at top level (never hijack subcommand flags like `plugin update --version`)
  if (args[0] === "--version" || args[0] === "-v") {
    const _v = createRequire(import.meta.url);
    const ver = _v("../package.json").version || WEAVETAB_VERSION;
    console.log(`@weavetab/mcp v${ver}`);
    process.exit(0);
  }
  if (args[0] === "--ws" || (args[0]?.startsWith("-") && args.includes("--ws"))) {
    (global as any).__wt_is_server = true;
    let wsPort = 3000;
    const pi = args.findIndex((a) => a === "--port");
    const eq = args.find((a) => a.startsWith("--port="));
    const rawPort = pi >= 0 ? args[pi + 1] : eq ? eq.slice("--port=".length) : undefined;
    if (rawPort !== undefined) {
      const parsed = parseInt(rawPort, 10);
      if (isNaN(parsed) || parsed < 1 || parsed > 65535) {
        console.error(`[Weavetab] Invalid --port value: "${rawPort}" (1-65535).`);
        process.exit(1);
      }
      wsPort = parsed;
    }
    _reapStaleBrowserLock();
    const config = await loadConfig();
    printBootBanner(wsPort, true);
    await startServer(config, "ws", wsPort);
    return;
  }

  // If NOT in a TTY environment (e.g. spawned by Claude Code as MCP server)
  if (!isInteractive && args.length === 0) {
    (global as any).__wt_is_server = true;
    _reapStaleBrowserLock();
    const config = await loadConfig();
    printBootBanner(getConfigAttachPort(config));
    await startServer(config, "stdio", 3000);
    return;
  }

  // Direct Command Execution
  if (args.length > 0) {
    const cmd = args[0].toLowerCase();
    if (cmd === "--help" || cmd === "-h" || cmd === "help") {
      runHelp();
      process.exit(0);
    }
    if (cmd === "config") {
      await runConfigWizard();
      checkForUpdates().catch(() => { });
      process.exit(0);
    }
    if (cmd === "reset" || cmd === "reload") {
      const skipConfirm = args.includes("--yes") || args.includes("-y");
      await runReset(skipConfirm);
      checkForUpdates().catch(() => { });
      process.exit(0);
    }

    if (cmd === "reload-ext" || cmd === "reload-extension") {
      await reloadExtension();
      process.exit(0);
    }
    if (cmd === "view") {
      await printConfig();
      checkForUpdates().catch(() => { });
      process.exit(0);
    }
    if (cmd === "secrets") {
      await runSecretsCommand(args.slice(1));
      process.exit(0);
    }
    if (cmd === "plugin") {
      const { runPluginCli } = await import("./cli/plugin.js");
      await runPluginCli(args.slice(1));
      process.exit(Number(process.exitCode) || 0);
    }
    if (cmd === "use") {
      const { runPluginCli } = await import("./cli/plugin.js");
      await runPluginCli(["use", ...args.slice(1)]);
      process.exit(Number(process.exitCode) || 0);
    }
    if (cmd === "skills") {
      const { spawnSync } = await import("node:child_process");
      const subArgs = args.slice(1);
      const npxCli = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npx-cli.js");
      const res = fs.existsSync(npxCli)
        ? spawnSync(process.execPath, [npxCli, `@weavetab/skills@${WEAVETAB_VERSION}`, ...subArgs], { stdio: "inherit", shell: false })
        : spawnSync("npx", [`@weavetab/skills@${WEAVETAB_VERSION}`, ...subArgs], { stdio: "inherit", shell: process.platform === "win32" });
      process.exit(res.status ?? 0);
    }
    const sdkCmds = new Set([
      "init", "create", "new", "build", "manifest", "schema",
      "dev", "watch", "validate", "check", "preflight", "doctor",
      "publish", "templates", "list-templates",
    ]);
    if (cmd === "sdk" || sdkCmds.has(cmd)) {
      const sdkArgs = cmd === "sdk" ? args.slice(1) : args;
      await forwardToSdk(sdkArgs);
      process.exit(Number(process.exitCode) || 0);
    }
    console.error(pc.red(`[ERROR] Unknown command: "${args[0]}". Run 'weavetab help' to see available commands.`));
    process.exit(1);
  }

  // Interactive UI Flow
  const configPath = GLOBAL_CONFIG_PATH;
  const isFirstRun = !fs.existsSync(configPath);

  if (isFirstRun) {
    try {
      const { getSystemDir } = await import("./config/loader.js");
      if (!fs.existsSync(GLOBAL_CONFIG_DIR)) {
        fs.mkdirSync(GLOBAL_CONFIG_DIR, { recursive: true });
      }
      getSystemDir("logs");
      getSystemDir("memory");
    } catch (err) {
      process.stderr.write("[Weavetab] Warning: Failed to lazily initialize directories " + err + "\n");
    }

    await runConfigWizard();
    await loadConfig();
  }

  await runMainUI();

  // ─── IDE Detection Utilities ─────────────────────────────────────────────────────

  interface DetectedIDE {
    name: string;
    configPath: string;
    configFormat: "claude" | "cursor" | "windsurf";
  }

  function detectIDEs(): DetectedIDE[] {
    const detected: DetectedIDE[] = [];
    const home = os.homedir();
    const plat = os.platform();

    const claudePaths = plat === "win32"
      ? [path.join(process.env.APPDATA || path.join(home, "AppData", "Roaming"), "Claude", "claude_desktop_config.json")]
      : plat === "darwin"
        ? [path.join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json")]
        : [path.join(home, ".config", "Claude", "claude_desktop_config.json")];
    const claudeConfigPath = claudePaths.find(p => fs.existsSync(p));
    if (claudeConfigPath) {
      detected.push({ name: "Claude Desktop", configPath: claudeConfigPath, configFormat: "claude" });
    }

    const cursorConfigPath = [path.join(home, ".cursor", "mcp.json"), path.join(home, ".cursor", "mcp_config.json")].find(p => fs.existsSync(p));
    if (cursorConfigPath) {
      detected.push({ name: "Cursor", configPath: cursorConfigPath, configFormat: "cursor" });
    }

    const windsurfConfigPath = [path.join(home, ".codeium", "windsurf", "mcp_config.json"), path.join(home, ".windsurf", "mcp_config.json")].find(p => fs.existsSync(p));
    if (windsurfConfigPath) {
      detected.push({ name: "Windsurf", configPath: windsurfConfigPath, configFormat: "windsurf" });
    }

    return detected;
  }

  function generateMCPConfigEntry(configPath: string): string {
    const entry = {
      command: "npx",
      args: ["-y", "@weavetab/mcp"],
      env: {}
    };
    return JSON.stringify(entry, null, 2);
  }

  async function copyToClipboard(text: string): Promise<void> {
    try {
      const clipboardy = await import("clipboardy");
      await clipboardy.default.write(text);
    } catch (err) {
      console.error("Failed to copy to clipboard:", err);
    }
  }

  // ─── Browser Detection ───────────────────────────────────────────────────────────

  function detectBrowserPath(): string {
    const platform = os.platform();

    if (platform === "win32") {
      const LOCAL = process.env.LOCALAPPDATA || "";
      const PROG = process.env.ProgramFiles || "C:\\Program Files";
      const PROG_X86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";

      const candidates = [
        path.join(PROG, "Google", "Chrome", "Application", "chrome.exe"),
        path.join(PROG_X86, "Google", "Chrome", "Application", "chrome.exe"),
        path.join(LOCAL, "Google", "Chrome", "Application", "chrome.exe"),
        path.join(PROG_X86, "Microsoft", "Edge", "Application", "msedge.exe"),
        path.join(PROG, "Microsoft", "Edge", "Application", "msedge.exe"),
        path.join(LOCAL, "Microsoft", "Edge", "Application", "msedge.exe"),
        path.join(PROG, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
        path.join(PROG_X86, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
        path.join(LOCAL, "BraveSoftware", "Brave-Browser", "Application", "brave.exe"),
      ];
      for (const p of candidates) {
        if (fs.existsSync(p)) return p;
      }
      return "auto";
    }

    if (platform === "darwin") {
      const candidates = [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
      ];
      for (const p of candidates) {
        if (fs.existsSync(p)) return p;
      }
      // Check home dir for user-installed Chromium
      const homeLocal = path.join(os.homedir(), "Applications");
      const userCandidates = [
        path.join(homeLocal, "Google Chrome.app/Contents/MacOS/Google Chrome"),
        path.join(homeLocal, "Chromium.app/Contents/MacOS/Chromium"),
      ];
      for (const p of userCandidates) {
        if (fs.existsSync(p)) return p;
      }
      return "auto";
    }

    // Linux
    const candidates = [
      "/usr/bin/google-chrome",
      "/usr/bin/google-chrome-stable",
      "/usr/bin/chromium-browser",
      "/usr/bin/chromium",
      "/usr/bin/microsoft-edge",
      "/usr/bin/microsoft-edge-stable",
      "/usr/bin/brave-browser",
      "/usr/bin/brave-browser-stable",
    ];
    for (const p of candidates) {
      if (fs.existsSync(p)) return p;
    }
    // Snap packages
    const snapCandidates = [
      "/snap/bin/chromium",
      "/snap/bin/brave",
    ];
    for (const p of snapCandidates) {
      if (fs.existsSync(p)) return p;
    }
    return "auto";
  }

  async function runConfigWizard() {
    const p = await import("@clack/prompts");

    console.clear();
    p.intro(`${pc.bgCyan(pc.black(" Weavetab Config "))}  ${pc.cyan("Professional Configuration Wizard")}`);

    const a: Record<string, any> = {};
    type Step = () => Promise<"next" | "back">;

    const S = {
      sl: (msg: string, opts: { initialValue?: any; options: Array<{ value: any; label: string; hint?: string }> }, key: string): Step =>
        async () => { const r = await p.select({ message: msg, ...opts }); if (p.isCancel(r)) return "back"; a[key] = r; return "next"; },
      tx: (msg: string, key: string, def: string, v?: (s: string | undefined) => string | Error | undefined): Step =>
        async () => { const r = await p.text({ message: msg, defaultValue: def, placeholder: def, validate: v }); if (p.isCancel(r)) return "back"; a[key] = typeof r === "string" ? r.trim() : ""; return "next"; },
      cf: (msg: string, key: string, def: boolean): Step =>
        async () => { const r = await p.confirm({ message: msg, initialValue: def }); if (p.isCancel(r)) return "back"; a[key] = r; return "next"; },
    };

    const run = async (steps: Step[]): Promise<"next" | "back"> => {
      let i = 0;
      while (i < steps.length) {
        const act = await steps[i]();
        if (act === "next") i++;
        else if (i > 0) i--;
        else return "back";
      }
      return "next";
    };

    // ── PHASE 1: ESSENTIALS (required) ─────────────────────────────────────────
    console.log(boxen(pc.cyan("PHASE 1: ESSENTIALS"), { padding: 1, borderStyle: 'round', borderColor: 'cyan' }));
    p.note("Press Ctrl+C at any prompt to go back. Fields marked with * are required.", "ESSENTIAL CONFIGURATION");

    if ((await run([
      S.sl("Browser executable path *", {
        initialValue: "auto", options: [
          { value: "auto", label: "Auto-detect", hint: "Automatically find Chrome/Edge/Brave" },
          { value: "custom", label: "Custom path", hint: "Specify exact browser executable" }
        ]
      }, "browserChoice"),
      async (): Promise<"next" | "back"> => {
        if (a.browserChoice === "custom") {
          const raw = await p.text({ message: "Enter browser executable path *", placeholder: "/path/to/browser" });
          if (p.isCancel(raw)) return "back";
          if (typeof raw !== "string" || !raw.trim()) {
            console.log(pc.red("Path is required for custom browser."));
            return "back";
          }
          a.browser = raw.trim();
        } else {
          const detected = detectBrowserPath();
          a.browser = detected !== "auto" ? detected : "auto";
          if (detected !== "auto") {
            console.log(pc.green(`[OK] Detected: ${detected}`));
          } else {
            console.log(pc.yellow("[WARN] No browser detected, will use system default"));
          }
        }
        return "next";
      },
      S.sl("Role *", {
        initialValue: "operator", options: [
          { value: "operator", label: "Operator (Recommended)", hint: "Standard agent role with full automation access" },
          { value: "viewer", label: "Viewer", hint: "Least-privilege read-only access (map, find, scrape, console)" },
          { value: "automation", label: "Automation", hint: "Non-interactive CI/CD mode (burst, plan, wait, map)" },
          { value: "admin", label: "Admin", hint: "Unrestricted access to all tools and system operations" },
        ]
      }, "role"),
      S.cf("Run browser in headless mode? *", "headless", false),
      S.cf("Enable Developer Mode? *", "devMode", false),
      S.tx("Maximum pages to keep alive at once", "maxTabs", "3", val => {
        const parsed = parseInt(val ?? "", 10);
        if (isNaN(parsed) || parsed < 1) return "Must be at least 1";
        return undefined;
      }),
      S.tx("Actionability timeout (ms)", "actionabilityTimeout", "500", val => {
        const parsed = parseInt(val ?? "", 10);
        if (isNaN(parsed) || parsed < 10) return "Must be at least 10";
        return undefined;
      }),
      S.tx("Domains to block (optional, comma-separated)", "blockRaw", ""),
      S.tx("Domains to allow (optional, comma-separated)", "allowRaw", ""),
    ])) === "back") process.exit(0);

    // Process block/allow lists
    a.block = typeof a.blockRaw === "string" && a.blockRaw.trim() ? a.blockRaw.split(",").map((d: string) => d.trim()).filter(Boolean) : [];
    a.allow = typeof a.allowRaw === "string" && a.allowRaw.trim() ? a.allowRaw.split(",").map((d: string) => d.trim()).filter(Boolean) : [];
    delete a.blockRaw; delete a.allowRaw; delete a.browserChoice;

    // ── PHASE 2: ADVANCED TREE (optional) ───────────────────────────────────────
    console.log(boxen(pc.yellow("PHASE 2: ADVANCED"), { padding: 1, borderStyle: 'round', borderColor: 'yellow' }));
    p.note(pc.yellow("[NOTE] Most users can skip this. Press Enter to skip advanced configuration."), "OPTIONAL");

    const configureAdvanced = await p.confirm({
      message: "Configure advanced settings?",
      initialValue: false
    });

    if (p.isCancel(configureAdvanced)) {
      a.advanced = false;
    } else {
      a.advanced = configureAdvanced;
    }

    if (a.advanced) {
      // Advanced section picker
      const sectionChoice = await p.select({
        message: "Select advanced section to configure:",
        options: [
          { value: "A", label: "A — Browser Engine & Flags", hint: "Engine type, extensions, flags, profile, cookies" },
          { value: "B", label: "B — Timeouts & Limits", hint: "Session, navigation, idle timeouts, rate limits" },
          { value: "C", label: "C — Developer & Theming", hint: "Dark mode, telemetry, GitHub cache" },
          { value: "D", label: "D — Storage & Proxy", hint: "Download directory, proxy settings" },
          { value: "E", label: "E — Policies", hint: "Raw JSON policy entries" },
          { value: "skip", label: "Skip advanced", hint: "Use defaults for all advanced settings" },
        ]
      });

      if (p.isCancel(sectionChoice) || sectionChoice === "skip") {
        a.advanced = false;
      } else {
        // Section A: Browser Engine & Flags
        if (sectionChoice === "A") {
          console.log(boxen(pc.cyan("SECTION A: BROWSER ENGINE & FLAGS"), { padding: 1, borderStyle: 'round', borderColor: 'cyan' }));
          if ((await run([
            S.sl("Browser engine", {
              initialValue: "chromium", options: [
                { value: "chromium", label: "Chromium", hint: "Chrome, Edge, Brave" },
                { value: "firefox", label: "Firefox", hint: "Experimental" },
                { value: "webkit", label: "WebKit", hint: "Experimental" },
              ]
            }, "browserType"),
            S.cf("Enable Weavetab browser extension?", "extension", true),
            S.cf("Persist cookies across sessions?", "cookies", false),
            S.cf("Sync browser data across profiles?", "syncDataAcrossBrowsers", false),
            S.tx("Extra browser flags (space-separated)", "browserFlagsRaw", ""),
            S.tx("Custom browser profile directory", "profileDir", ""),
          ])) === "back") process.exit(0);
          a.browserFlags = typeof a.browserFlagsRaw === "string" && a.browserFlagsRaw.trim()
            ? (a.browserFlagsRaw.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || []).map(f => f.replace(/^(['"])(.*)\1$/, "$2"))
            : [];
          delete a.browserFlagsRaw;
        }

        // Section B: Timeouts & Limits
        if (sectionChoice === "B") {
          console.log(boxen(pc.cyan("SECTION B: TIMEOUTS & LIMITS"), { padding: 1, borderStyle: 'round', borderColor: 'cyan' }));
          if ((await run([
            S.tx("Session timeout (seconds)", "sessionTimeout", "3600", (v) => { const n = parseInt(v ?? ""); if (isNaN(n) || n < 60) return "Min 60 seconds."; }),
            S.tx("Navigation timeout (ms)", "navigationTimeout", "30000", (v) => { const n = parseInt(v ?? ""); if (isNaN(n) || n < 1000 || n > 120000) return "1000-120000 ms."; }),
            S.tx("Idle timeout (ms)", "idleTimeout", "60000", (v) => { const n = parseInt(v ?? ""); if (isNaN(n) || n < 5000) return "Min 5000 ms."; }),
            S.tx("Max actions per minute", "maxActionsPerMinute", "60", (v) => { const n = parseInt(v ?? ""); if (isNaN(n) || n < 1) return "Positive integer."; }),
            S.tx("Actionability timeout (ms)", "actionabilityTimeoutMs", "300", (v) => { const n = parseInt(v ?? ""); if (isNaN(n) || n < 50 || n > 15000) return "50-15000 ms."; }),
            S.tx("Ref cache TTL (ms) — stale element handle expiry", "refCacheTtlMs", "30000", (v) => { const n = parseInt(v ?? ""); if (isNaN(n) || n < 1000) return "Min 1000 ms."; }),
          ])) === "back") process.exit(0);
        }

        // Section C: Developer & Telemetry
        if (sectionChoice === "C") {
          console.log(boxen(pc.cyan("SECTION C: DEVELOPER & TELEMETRY"), { padding: 1, borderStyle: 'round', borderColor: 'cyan' }));
          if ((await run([
            S.cf("Send anonymous telemetry?", "telemetry", false),
          ])) === "back") process.exit(0);
        }

        // Section D: Storage & Proxy
        if (sectionChoice === "D") {
          console.log(boxen(pc.cyan("SECTION D: STORAGE & PROXY"), { padding: 1, borderStyle: 'round', borderColor: 'cyan' }));
          if ((await run([
            S.tx("Download directory", "downloadDir", ""),
            S.tx("PDF output directory", "pdfDir", ""),
            S.tx("Snapshot directory (screenshots)", "snapshotDir", ""),
            S.tx("Recording output directory", "recordingDir", ""),
            S.tx("Proxy URL (or $WT_PROXY_URL)", "proxy", ""),
          ])) === "back") process.exit(0);
        }

        // Section E: Policies
        if (sectionChoice === "E") {
          console.log(boxen(pc.cyan("SECTION E: POLICIES"), { padding: 1, borderStyle: 'round', borderColor: 'cyan' }));
          const policiesRaw = await p.text({
            message: "Policy entries (JSON array)",
            placeholder: '[{"pattern": "*.bank.*", "mode": "deny"}]',
            defaultValue: "[]"
          });
          if (p.isCancel(policiesRaw)) process.exit(0);
          try {
            a.policies = JSON.parse(policiesRaw as string);
          } catch {
            console.log(pc.red("Invalid JSON, using empty policies."));
            a.policies = [];
          }
        }
      }
    }

    // ── PHASE 3: SAVE LOCATION (final step) ───────────────────────────────────────
    console.log(boxen(pc.green("PHASE 3: SAVE LOCATION"), { padding: 1, borderStyle: 'round', borderColor: 'green' }));
    console.log(pc.cyan(`Configuration will be saved globally to: ${GLOBAL_CONFIG_DIR}`));
    a.saveLocation = "global";

    // ── WRITE CONFIG ─────────────────────────────────────────────────────────────
    const s = p.spinner();
    s.start("Writing configuration…");

    try {
      const partialConfig: Record<string, any> = {
        mode: "session",
        browserPath: a.browser,
        role: a.role,
        headless: a.headless,
        devMode: a.devMode,
        maxTabs: parseInt(a.maxTabs as string, 10),
        actionabilityTimeoutMs: parseInt(a.actionabilityTimeout as string, 10) || 500,
        block: a.block,
        allow: a.allow,
      };

      if (a.advanced) {
        if (a.browserType !== undefined) partialConfig.browserType = a.browserType;
        if (a.extension !== undefined) partialConfig.extension = a.extension;
        if (a.cookies !== undefined) partialConfig.cookies = a.cookies;
        if (a.syncDataAcrossBrowsers !== undefined) partialConfig.syncDataAcrossBrowsers = a.syncDataAcrossBrowsers;
        if (a.browserFlags !== undefined) partialConfig.browserFlags = a.browserFlags;
        if (a.profileDir !== undefined) partialConfig.profileDir = a.profileDir;
        if (a.sessionTimeout !== undefined) partialConfig.sessionTimeout = parseInt(a.sessionTimeout as string, 10) || 3600;
        if (a.navigationTimeout !== undefined) partialConfig.navigationTimeout = parseInt(a.navigationTimeout as string, 10) || 30000;
        if (a.idleTimeout !== undefined) partialConfig.idleTimeout = parseInt(a.idleTimeout as string, 10) || 60000;
        if (a.maxActionsPerMinute !== undefined) partialConfig.maxActionsPerMinute = parseInt(a.maxActionsPerMinute as string, 10) || 60;
        if (a.actionabilityTimeoutMs !== undefined) partialConfig.actionabilityTimeoutMs = parseInt(a.actionabilityTimeoutMs as string, 10) || 300;
        if (a.refCacheTtlMs !== undefined) partialConfig.refCacheTtlMs = parseInt(a.refCacheTtlMs as string, 10) || 30000;
        if (a.telemetry !== undefined) partialConfig.telemetry = a.telemetry;
        if (a.downloadDir !== undefined) partialConfig.downloadDir = a.downloadDir;
        if (a.pdfDir !== undefined) partialConfig.pdfDir = a.pdfDir;
        if (a.snapshotDir !== undefined) partialConfig.snapshotDir = a.snapshotDir;
        if (a.recordingDir !== undefined) partialConfig.recordingDir = a.recordingDir;
        if (a.proxy !== undefined) partialConfig.proxy = typeof a.proxy === "string" && a.proxy.trim() ? a.proxy.trim() : undefined;
        if (a.policies !== undefined) partialConfig.policies = a.policies;
      }

      const configDir = GLOBAL_CONFIG_DIR;
      if (!fs.existsSync(configDir)) fs.mkdirSync(configDir, { recursive: true });
      const configFilePath = path.join(configDir, "config.json");
      const existing = fs.existsSync(configFilePath)
        ? JSON.parse(fs.readFileSync(configFilePath, "utf-8"))
        : {};
      saveConfig({ ...existing, ...partialConfig });
      await loadConfig();

      s.stop(pc.green("[OK] Configuration saved"));

      // ── PHASE 4: MCP CONFIG INTEGRATION ─────────────────────────────────────────
      console.log(boxen(pc.magenta("PHASE 4: MCP CONFIGURATION"), { padding: 1, borderStyle: 'round', borderColor: 'magenta' }));

      const detectedIDEs = detectIDEs();
      let mcpConfigured = false;

      if (detectedIDEs.length > 0) {
        const ideNames = detectedIDEs.map(ide => ide.name).join(", ");
        const configureMCP = await p.confirm({
          message: `Detected ${ideNames}. Add Weavetab to MCP config?`,
          initialValue: true
        });

        if (!p.isCancel(configureMCP) && configureMCP) {
          const targetIDE = detectedIDEs.length === 1 ? detectedIDEs[0] :
            (await p.select({
              message: "Select IDE to configure:",
              options: detectedIDEs.map(ide => ({ value: ide.name, label: ide.name, hint: ide.configPath }))
            }));

          if (!p.isCancel(targetIDE)) {
            const targetName = typeof targetIDE === "string" ? targetIDE : targetIDE.name;
            const ide = detectedIDEs.find(i => i.name === targetName);
            if (ide) {
              const action = await p.select({
                message: "How would you like to add the config?",
                options: [
                  { value: "merge", label: "Merge (safe)", hint: "Backup existing, merge, and confirm" },
                  { value: "copy", label: "Copy to clipboard", hint: "Copy config snippet, paste manually" },
                  { value: "skip", label: "Skip", hint: "Configure manually later" },
                ]
              });

              if (!p.isCancel(action) && action !== "skip") {
                if (action === "merge") {
                  // Safe merge with backup
                  try {
                    const backupPath = `${ide.configPath}.backup`;
                    fs.copyFileSync(ide.configPath, backupPath);

                    let existingConfig: any = {};
                    try {
                      existingConfig = JSON.parse(fs.readFileSync(ide.configPath, "utf-8"));
                    } catch {
                      existingConfig = { mcpServers: {} };
                    }

                    if (!existingConfig.mcpServers) existingConfig.mcpServers = {};
                    existingConfig.mcpServers.weavetab = {
                      command: "npx",
      args: ["-y", "@weavetab/mcp"]
                    };

                    fs.writeFileSync(ide.configPath, JSON.stringify(existingConfig, null, 2));
                    console.log(pc.green(`[OK] Merged config to ${ide.configPath}`));
                    console.log(pc.dim(`  Backup saved to ${backupPath}`));
                    mcpConfigured = true;
                  } catch (err) {
                    console.log(pc.red(`[ERROR] Failed to merge config: ${err}`));
                  }
                } else if (action === "copy") {
                  const configSnippet = JSON.stringify({
                    mcpServers: {
                      weavetab: {
                        command: "npx",
      args: ["-y", "@weavetab/mcp"]
                      }
                    }
                  }, null, 2);
                  await copyToClipboard(configSnippet);
                  console.log(pc.green("[OK] Config copied to clipboard"));
                  console.log(pc.dim(`  Paste this into ${ide.configPath}`));
                  mcpConfigured = true;
                }
              }
            }
          }
        }
      } else {
        const manualConfig = await p.confirm({
          message: "No IDE detected. Generate MCP config for manual setup?",
          initialValue: false
        });

        if (!p.isCancel(manualConfig) && manualConfig) {
          const configSnippet = JSON.stringify({
            mcpServers: {
              weavetab: {
                command: "npx",
      args: ["-y", "@weavetab/mcp"]
              }
            }
          }, null, 2);
          await copyToClipboard(configSnippet);
          console.log(pc.green("[OK] Config copied to clipboard"));
          console.log(pc.dim("  Add this to your IDE's MCP config file"));
          mcpConfigured = true;
        }
      }

      // ── PHASE 5: AGENT SKILLS ────────────────────────────────────────────────────
      console.log(boxen(pc.blue("PHASE 5: AGENT SKILLS"), { padding: 1, borderStyle: 'round', borderColor: 'blue' }));

      let skillsInstalled = false;
      const installSkillsNow = await p.confirm({
        message: "Install or update Weavetab agent skills? (domain guides for your AI agent)",
        initialValue: true
      });

      if (!p.isCancel(installSkillsNow) && installSkillsNow) {
        const agentFramework = await p.select({
          message: "Select your target AI agent framework:",
          options: [
            { value: ".agent", label: "Antigravity", hint: ".agent/skills/<domain>/SKILL.md" },
            { value: ".cursor", label: "Cursor IDE", hint: ".cursor/rules/weavetab-<domain>.mdc" },
            { value: ".clinerules", label: "Cline", hint: ".clinerules" },
            { value: ".windsurf", label: "Windsurf", hint: ".windsurf/rules/" },
            { value: ".openclaw", label: "OpenClaw", hint: ".openclaw/skills/" },
            { value: ".roocode", label: "RooCode", hint: ".roocode/rules/" },
            { value: "generic", label: "Raw Markdown", hint: "weavetab-skills/ directory" },
          ]
        });

        if (!p.isCancel(agentFramework)) {
          const { spawnSync } = await import("node:child_process");
          const npxBin = process.platform === "win32" ? "npx.cmd" : "npx";
          const pinnedPkg = `@weavetab/skills@${WEAVETAB_VERSION}`;
          p.note(
            `${pc.dim("Installing skills for")} ${pc.cyan(agentFramework as string)} ${pc.dim("via")} ${pc.cyan(`npx ${pinnedPkg}`)}...`,
            "SKILLS INSTALLER"
          );
          console.log();
          const res = spawnSync(npxBin, [pinnedPkg, "--framework", String(agentFramework)], {
            stdio: "inherit",
            shell: false
          });
          if (res.status === 0) {
            skillsInstalled = true;
          } else {
            console.log(pc.yellow(`[WARN] Skills install failed — run 'npx ${pinnedPkg} -f ${agentFramework}' manually`));
          }
        }
      }

      // ── PHASE 6: SUMMARY ───────────────────────────────────────────────────────
      console.log(boxen(pc.green("CONFIGURATION COMPLETE"), { padding: 1, borderStyle: 'round', borderColor: 'green' }));

      const summary: string[] = [
        `${pc.dim("Browser:")}        ${a.browser}`,
        `${pc.dim("Role:")}           ${a.role}`,
        `${pc.dim("Headless:")}       ${a.headless ? "yes" : "no"}`,
        `${pc.dim("Dev Mode:")}       ${a.devMode ? "yes" : "no"}`,
        `${pc.dim("Max tabs:")}       ${partialConfig.maxTabs}`,
        `${pc.dim("Config location:")} ~/.weavetab/config.json`,
        `${pc.dim("MCP Config:")}     ${mcpConfigured ? pc.green("[OK] Configured") : pc.yellow("Pending")}`,
        `${pc.dim("Skills:")}         ${skillsInstalled ? pc.green("[OK] Installed") : pc.dim("Skipped")}`,
      ];

      if (a.block?.length) summary.push(`${pc.dim("Blocked:")}   ${a.block.join(", ")}`);
      if (a.allow?.length) summary.push(`${pc.dim("Allowed:")}   ${a.allow.join(", ")}`);

      p.note(summary.join("\n"), "SUMMARY");

      if (!mcpConfigured) {
        console.log(pc.dim("\nTo configure MCP manually, run: weavetab config"));
      }

      p.outro(`${pc.green("Weavetab is ready!")}  ${pc.dim("Run")} ${pc.cyan("weavetab help")} ${pc.dim("to see available commands.")}`);
    } catch (err) {
      s.stop(pc.red("Failed to save configuration."));
      throw err;
    }
  }

  async function runReset(skipConfirm = false) {
    const ora = (await import("ora")).default;
    const { execSync, spawnSync } = await import("node:child_process");

    if (!skipConfirm) {
      console.clear();
      console.log(boxen(pc.yellow("SYSTEM RESET"), { padding: 1, borderStyle: 'round', borderColor: 'yellow' }));

      console.log(pc.yellow("[WARNING] This will:"));
      console.log("  - Terminate all Weavetab browser processes");
      console.log("  - Clear all lockfiles and mutexes");
      console.log("  - Purge session registry");
      console.log("  - Reset system state");
      console.log();

      const p = await import("@clack/prompts");
      const confirm = await p.confirm({
        message: "Proceed with system reset?",
        initialValue: false
      });

      if (p.isCancel(confirm) || !confirm) {
        console.log(pc.dim("Reset cancelled."));
        process.exit(0);
      }
    }

    const spinner = ora("Purging profiles and clearing lockfiles...").start();

    try {
      const lockDir = path.join(os.homedir(), ".weavetab-system", "locks");
      const lockFile = path.join(lockDir, ".weavetab.lock");
      const defaultProfilePath = path.join(os.homedir(), ".weavetab-system", "session-profile");
      let profilePath = defaultProfilePath;

      // Step 1: Read profileDir and kill process from lock file BEFORE unlinking
      if (fs.existsSync(lockFile)) {
        try {
          const lockData = JSON.parse(fs.readFileSync(lockFile, "utf-8"));
          if (lockData.profileDir && typeof lockData.profileDir === "string" && lockData.profileDir.trim()) {
            profilePath = lockData.profileDir;
          }
          if (lockData.pid) {
            try {
              process.kill(lockData.pid);
              spinner.text = "Terminating locked process...";
            } catch {
              // Process may already be dead
            }
          }
        } catch { /* ignore */ }
      }

      const mutexFile = path.join(lockDir, ".weavetab.lock.mutex");
      if (fs.existsSync(mutexFile)) {
        try {
          const mutexPid = parseInt(fs.readFileSync(mutexFile, "utf-8").trim(), 10);
          if (!isNaN(mutexPid)) {
            try {
              process.kill(mutexPid, 9);
              spinner.text = "Terminating Node process holding mutex...";
            } catch { /* ignore */ }
          }
        } catch { /* ignore */ }
      }

      // Step 2: Clear system lockfiles
      spinner.text = "Clearing system lockfiles...";
      if (fs.existsSync(lockDir)) {
        const files = fs.readdirSync(lockDir);
        for (const file of files) {
          if (file.endsWith(".lock") || file.endsWith(".mutex")) {
            try {
              const p = path.join(lockDir, file);
              if (fs.statSync(p).isDirectory()) {
                fs.rmSync(p, { recursive: true, force: true });
              } else {
                fs.unlinkSync(p);
              }
            } catch { /* ignore */ }
          }
        }
      }

      // Step 3: Clear registry
      spinner.text = "Clearing session registry...";
      const registryDir = path.join(os.homedir(), ".weavetab-system", "registry");
      const registryFile = path.join(registryDir, "contexts.json");
      if (fs.existsSync(registryFile)) {
        try { fs.unlinkSync(registryFile); } catch { /* ignore */ }
      }

      // Step 4: Kill orphan browser processes
      spinner.text = "Terminating orphan browser processes...";

      // Never interpolate profilePath into a shell command string.
      // Windows: parse tasklist output in JS, kill each matching PID with taskkill args array.
      // Unix: parse ps output in JS, kill each matching PID with process.kill().
      try {
        const normalizedProfilePath = path.resolve(profilePath).toLowerCase();
        if (os.platform() === 'win32') {
          // tasklist /FO CSV /NH — no user data in the command string at all
          const result = execSync('tasklist /FO CSV /NH /V', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
          const lines = result.split('\n');
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            // CSV fields: "Image Name","PID","Session Name","Session#","Mem Usage","Status","User Name","CPU Time","Window Title"
            const fields = trimmed.split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/).map(f => f.replace(/^"|"$/g, ''));
            const imageName = (fields[0] ?? '').toLowerCase();
            const pid = parseInt(fields[1] ?? '0', 10);
            const windowTitle = (fields[8] ?? '').toLowerCase();
            // Filter by browser process name and profile path in window title or command line
            const isBrowser = imageName === 'chrome.exe' || imageName === 'msedge.exe' || imageName === 'brave.exe';
            if (isBrowser && pid > 0 && windowTitle.includes(normalizedProfilePath)) {
              spawnSync('taskkill', ['/F', '/PID', String(pid)], { stdio: 'ignore' });
            }
          }
          // Also try with wmic-free approach via PowerShell if available, matching by profile in commandline
          try {
            // Pass the profile path as a PowerShell variable via -Command with a
            // param block so it is never evaluated as code. This avoids escaping
            // pitfalls where metacharacters like $(), backtick, |, ; in a tampered
            // lock file could be executed.
            const psCommand = [
              'param([string]$ProfilePath)',
              'Get-WmiObject Win32_Process',
              '| Where-Object { $_.CommandLine -like ("*" + $ProfilePath + "*") -and ($_.Name -eq "chrome.exe" -or $_.Name -eq "msedge.exe" -or $_.Name -eq "brave.exe") }',
              '| Select-Object -ExpandProperty ProcessId',
            ].join(' ');
            const psResult = spawnSync('powershell', [
              '-NoProfile', '-NonInteractive', '-Command',
              `& { ${psCommand} }`, normalizedProfilePath,
            ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
            if (psResult.status === 0 && psResult.stdout) {
              for (const pidLine of psResult.stdout.split('\n')) {
                const pid = parseInt(pidLine.trim(), 10);
                if (pid > 0) {
                  spawnSync('taskkill', ['/F', '/PID', String(pid)], { stdio: 'ignore' });
                }
              }
            }
          } catch { /* PowerShell not available, tasklist approach above is sufficient */ }
        } else {
          // Unix: read ps output in JS, filter in JS, kill with process.kill — never interpolate into shell
          const psResult = execSync('ps -ax -o pid= -o command=', { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
          for (const line of psResult.split('\n')) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            const spaceIdx = trimmed.indexOf(' ');
            if (spaceIdx === -1) continue;
            const pid = parseInt(trimmed.slice(0, spaceIdx), 10);
            const cmd = trimmed.slice(spaceIdx + 1);
            if (!isNaN(pid) && pid > 0 && cmd.toLowerCase().includes(normalizedProfilePath)) {
              try { process.kill(pid, 'SIGKILL'); } catch { /* process already gone */ }
            }
          }
        }
      } catch { /* ignore */ }

      spinner.succeed(chalk.green("[OK] System reset complete"));

      console.log();
      console.log(pc.dim("Cleared:"));
      console.log("  - Lockfiles and mutexes");
      console.log("  - Session registry");
      console.log("  - Orphan browser processes");
      console.log();

      // Invalidate config cache so next launch re-reads from disk
      const { invalidateConfigCache } = await import("./config/loader.js");
      invalidateConfigCache();

      console.log(pc.green("[OK] Config cache invalidated"));
      console.log(pc.dim("Next launch will re-read configuration from disk"));

    } catch (e) {
      spinner.fail(chalk.red(`[ERROR] Reset failed: ${e}`));
      process.exit(1);
    }

    await new Promise((resolve) => setTimeout(resolve, 2000));
  }

  async function reloadExtension() {
    const ora = (await import("ora")).default;
    const CDP = (await import("chrome-remote-interface")).default;

    console.log(boxen(pc.cyan("EXTENSION RELOAD"), { padding: 1, borderStyle: 'round', borderColor: 'cyan' }));

    const lockDir = path.join(os.homedir(), ".weavetab-system", "locks");
    const lockFile = path.join(lockDir, ".weavetab.lock");

    if (!fs.existsSync(lockFile)) {
      console.log(pc.red("[ERROR] No running Weavetab browser instance found."));
      console.log(pc.dim("Start Weavetab first to reload the extension."));
      process.exit(1);
    }

    let lockData: any;
    try {
      lockData = JSON.parse(fs.readFileSync(lockFile, "utf-8"));
    } catch {
      console.log(pc.red("[ERROR] Failed to read lock file."));
      process.exit(1);
    }

    const spinner = ora("Connecting to browser...").start();
    try {
      const browser = await CDP({ host: "127.0.0.1", port: lockData.port });
      const { Target } = browser;

      const { targetInfos } = await Target.getTargets();
      const page = targetInfos.find((t: any) => t.type === "page");
      if (!page) {
        spinner.fail(pc.red("[ERROR] No available tab to send reload signal."));
        await browser.close();
        process.exit(1);
      }

      await browser.close();
      const client = await CDP({ host: "127.0.0.1", port: lockData.port, target: page.targetId });
      const { Runtime } = client;
      await Runtime.evaluate({
        expression: `try { window.dispatchEvent(new CustomEvent('Weavetab-msg-in', { detail: { type: 'Weavetab_RELOAD_EXTENSION' } })); } catch(e) {}`,
      });
      await client.close();
      spinner.succeed(pc.green("[OK] Extension reload signal sent. Extension will reload momentarily."));
    } catch (e: any) {
      spinner.fail(pc.red(`[ERROR] Failed to reload extension: ${e?.message || e}`));
      process.exit(1);
    }
    process.exit(0);
  }

  async function printConfig() {
    const config = await loadConfig();
    const globalConfigPath = GLOBAL_CONFIG_PATH;
    const hasGlobal = fs.existsSync(globalConfigPath);

    console.clear();

    // Config resolution info
    console.log(boxen(pc.cyan("CONFIG RESOLUTION"), { padding: 1, borderStyle: 'round', borderColor: 'cyan' }));

    const resolution: string[] = [];
    if (hasGlobal) {
      resolution.push(pc.green("[ACTIVE] Global config: ") + pc.dim(globalConfigPath));
    } else {
      resolution.push(pc.yellow("[WARNING] No config found - using built-in defaults"));
      resolution.push(pc.dim("Run 'weavetab config' to create a configuration"));
    }

    console.log(resolution.join("\n"));
    console.log();

    // Active config display
    console.log(boxen(pc.cyan("ACTIVE CONFIGURATION"), { padding: 1, borderStyle: 'round', borderColor: 'cyan' }));

    const configLines: string[] = [
      `${pc.dim("Mode:")}              ${getConfigMode(config)}`,
      `${pc.dim("Browser:")}           ${getConfigBrowserPath(config)}`,
      `${pc.dim("Browser Type:")}     ${getConfigBrowserType(config)}`,
      `${pc.dim("Role:")}              ${getConfigRole(config)}`,
      `${pc.dim("Headless:")}          ${getConfigHeadless(config) ? "yes" : "no"}`,
      `${pc.dim("Dev Mode:")}          ${typeof getConfigDevMode(config) === "boolean" ? (getConfigDevMode(config) ? "yes" : "no") : "advanced"}`,
      `${pc.dim("Extension:")}         ${getConfigExtension(config) ? "yes" : "no"}`,
      `${pc.dim("Max Tabs:")}          ${getConfigMaxTabs(config)}`,
      `${pc.dim("Session Timeout:")}   ${getConfigSessionTimeout(config)}s`,
      `${pc.dim("Navigation Timeout:")} ${getConfigNavigationTimeout(config)}ms`,
      `${pc.dim("Idle Timeout:")}      ${getConfigIdleTimeout(config)}ms`,
      `${pc.dim("Max Actions/Min:")}   ${getConfigMaxActionsPerMinute(config)}`,
      `${pc.dim("Telemetry:")}         ${getConfigTelemetry(config) ? "yes" : "no"}`,
    ];

    const electronApps = getElectronApps(config);
    const appNames = Object.keys(electronApps);
    if (appNames.length > 0) {
      configLines.push(`${pc.dim("Electron Apps:")}    ${appNames.join(", ")}`);
    }

    const blockList = getConfigBlock(config);
    if (blockList?.length) {
      configLines.push(`${pc.dim("Blocked Domains:")}   ${blockList.join(", ")}`);
    }
    const allowList = getConfigAllow(config);
    if (allowList?.length) {
      configLines.push(`${pc.dim("Allowed Domains:")}   ${allowList.join(", ")}`);
    }
    const policies = getConfigPolicies(config);
    if (policies?.length) {
      configLines.push(`${pc.dim("Policies:")}          ${policies.length} entries`);
    }
    const proxy = getConfigProxy(config);
    if (proxy) {
      configLines.push(`${pc.dim("Proxy:")}             ${proxy}`);
    }
    const downloadDir = getDownloadDir(config);
    if (downloadDir) {
      configLines.push(`${pc.dim("Download Dir:")}      ${downloadDir}`);
    }
    configLines.push(`${pc.dim("PDF Dir:")}            ${getOutputDir("pdfs", config)}`);
    configLines.push(`${pc.dim("Snapshot Dir:")}       ${getOutputDir("snapshots", config)}`);
    configLines.push(`${pc.dim("Recording Dir:")}      ${getOutputDir("recordings", config)}`);

    console.log(configLines.join("\n"));
    console.log();

    if (!process.stdin.isTTY) {
      return;
    }

    // Raw config option
    console.log(pc.dim("Press [R] to view raw JSON, [Q] to quit"));

    await new Promise<void>((resolve) => {
      process.stdin.setRawMode(true);
      process.stdin.resume();
      process.stdin.setEncoding("utf8");

      const onKey = (key: string) => {
        if (key.toLowerCase() === "q" || key === "\u0003") {
          process.stdin.removeListener("data", onKey);
          process.stdin.setRawMode(false);
          process.stdin.pause();
          resolve();
        } else if (key.toLowerCase() === "r") {
          process.stdin.removeListener("data", onKey);

          console.clear();
          console.log(boxen(pc.cyan("RAW CONFIGURATION JSON"), { padding: 1, borderStyle: 'round', borderColor: 'cyan' }));
          console.log(JSON.stringify(config, null, 2));
          console.log(pc.dim("\nPress any key to return..."));

          process.stdin.resume();
          process.stdin.once("data", () => {
            process.stdin.setRawMode(false);
            process.stdin.pause();
            resolve();
          });
        }
      };

      process.stdin.on("data", onKey);
    });
  }

  async function runMainUI() {
    const open = (await import("open")).default;
    const config = await loadConfig();
    const _require = createRequire(import.meta.url);
    const version = _require("../package.json").version || WEAVETAB_VERSION;

    console.clear();
    await checkForUpdates();

    // Config resolution info
    const globalConfigPath = GLOBAL_CONFIG_PATH;
    const hasGlobal = fs.existsSync(globalConfigPath);

    let configStatus = "";
    if (hasGlobal) {
      configStatus = pc.dim("[GLOBAL] ") + pc.green("Global config active");
    } else {
      configStatus = pc.yellow("[DEFAULTS] ") + pc.dim("Using built-in defaults");
    }

    console.log(boxen(pc.cyan(`Weavetab Server v${version}`), { padding: 1, borderStyle: 'round', borderColor: 'cyan' }));

    console.log(pc.dim("Production-grade MCP server for Chrome DevTools Protocol"));
    console.log();
    console.log(pc.dim("Config: ") + configStatus);
    console.log(pc.dim("Role: ") + pc.cyan(getConfigRole(config)));
    console.log(pc.dim("Mode: ") + pc.cyan(getConfigMode(config)));
    console.log();

    console.log(pc.bold("COMMANDS"));
    console.log(`  ${pc.cyan("[C]")}  Config    Launch the configuration wizard`);
    console.log(`  ${pc.cyan("[V]")}  View      View current active configuration`);
    console.log(`  ${pc.cyan("[P]")}  Plugins   List installed Weavetab plugins`);
    console.log(`  ${pc.cyan("[R]")}  Reset     Purge browser profiles and lockfiles`);
    console.log(`  ${pc.cyan("[H]")}  Help      Show help information`);
    console.log(`  ${pc.cyan("[Q]")}  Quit      Exit Weavetab`);
    console.log();

    console.log(pc.bold("LINKS"));
    console.log(`  ${pc.cyan("[G]")}  GitHub    ${pc.dim("github.com/Weavetab")}`);
    console.log(`  ${pc.cyan("[N]")}  NPM       ${pc.dim("npmjs.com/package/Weavetab")}`);
    console.log(`  ${pc.cyan("[W]")}  Website   ${pc.dim("weavetab.dev")}`);
    console.log();

    console.log(pc.dim("Awaiting command..."));

    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");

    const onKey = async (key: string) => {
      const k = key.toLowerCase();
      if (k === "q" || key === "\u0003") {
        process.stdin.removeListener("data", onKey);
        process.stdin.setRawMode(false);
        process.stdin.pause();
        console.log(pc.dim("\n[SHUTDOWN] Exiting Weavetab\n"));
        process.exit(0);
      }
      if (k === "c") {
        process.stdin.removeListener("data", onKey);
        process.stdin.setRawMode(false);
        process.stdin.pause();
        await runConfigWizard();
        runMainUI();
      }
      if (k === "p") {
        process.stdin.removeListener("data", onKey);
        process.stdin.setRawMode(false);
        process.stdin.pause();
        const { runPluginList } = await import("./cli/plugin.js");
        await runPluginList();
        console.log(pc.dim("Press any key to return..."));
        await new Promise<void>((resolve) => {
          process.stdin.setRawMode(true);
          process.stdin.resume();
          process.stdin.once("data", () => {
            process.stdin.setRawMode(false);
            process.stdin.pause();
            resolve();
          });
        });
        runMainUI();
      }
      if (k === "r") {
        process.stdin.removeListener("data", onKey);
        process.stdin.setRawMode(false);
        process.stdin.pause();
        await runReset();
        runMainUI();
      }
      if (k === "v") {
        process.stdin.removeListener("data", onKey);
        process.stdin.setRawMode(false);
        process.stdin.pause();
        await printConfig();
        runMainUI();
      }
      if (k === "h") {
        process.stdin.removeListener("data", onKey);
        process.stdin.setRawMode(false);
        process.stdin.pause();
        await runHelp();
        runMainUI();
      }
      if (k === "g") {
        await open("https://github.com/weavetab/mcp");
      }
      if (k === "n") {
        await open("https://www.npmjs.com/package/@weavetab/mcp");
      }
      if (k === "w") {
        await open("https://weavetab.dev");
      }
    };

    process.stdin.on("data", onKey);
  }

  function runHelp(): void {
    const _require = createRequire(import.meta.url);
    const version = _require("../package.json").version || WEAVETAB_VERSION;

    if (process.stdout.isTTY) console.clear();

    console.log(boxen(pc.cyan(`Weavetab v${version}`), { padding: 1, borderStyle: 'round', borderColor: 'cyan' }));

    console.log(pc.dim("Production-grade MCP server for Chrome DevTools Protocol"));
    console.log();

    console.log(pc.bold("USAGE"));
    console.log(`  ${pc.cyan("weavetab <command> [options]")}`);
    console.log();

    console.log(pc.bold("COMMANDS"));
    console.log(`  ${pc.cyan("plugin")}        Manage Weavetab plugins (add, remove, list, info, use, enable, disable, update, verify)`);
    console.log(`  ${pc.cyan("use")}           Shorthand for 'weavetab plugin use <pkg> [cmd]'`);
    console.log(`  ${pc.cyan("config")}        Launch the interactive configuration wizard`);
    console.log(`  ${pc.cyan("skills")}        Install or update AI agent skills (@weavetab/skills)`);
    console.log(`  ${pc.cyan("view")}          Display the current active configuration`);
    console.log(`  ${pc.cyan("reset")}         Purge browser profiles, lockfiles, and orphan processes`);
    console.log(`  ${pc.cyan("secrets")}       Manage blind-injected credentials (set, list, rm, init)`);
    console.log(`  ${pc.cyan("reload-ext")}    Send a reload signal to the browser extension`);
    console.log(`  ${pc.cyan("--ws")}          Start the WebSocket daemon (default port 3000, override with --port)`);
    console.log(`  ${pc.cyan("--version")}     Print version and exit`);
    console.log(`  ${pc.cyan("help")}          Show this help message`);
    console.log();

    console.log(pc.bold("AGENT SKILLS (@weavetab/skills)"));
    console.log(`  ${pc.dim("Install/update skills:")} ${pc.cyan(`npx @weavetab/skills@${WEAVETAB_VERSION}`)}`);
    console.log(`  ${pc.dim("Via CLI:")}               ${pc.cyan("weavetab skills [options]")}`);
    console.log();

    console.log(pc.bold("PLUGIN COMMANDS (User & AI Agent)"));
    console.log(`  ${pc.cyan("weavetab plugin use <pkg> [cmd]")}     Run a plugin CLI command, MCP tool, or inspect its surface`);
    console.log(`  ${pc.cyan("weavetab use <pkg> [cmd]")}            Shorthand alias for 'weavetab plugin use'`);
    console.log(`  ${pc.cyan("weavetab plugin info <pkg>")}          Inspect an installed plugin's manifest, tools & permissions`);
    console.log(`  ${pc.cyan("weavetab plugin enable <pkg>")}        Enable a disabled plugin`);
    console.log(`  ${pc.cyan("weavetab plugin disable <pkg>")}       Disable a plugin without uninstalling it`);
    console.log(`  ${pc.cyan("weavetab plugin instructions [pkg]")}  Print bounded operational instructions from weavetab.json`);
    console.log(`  ${pc.cyan("weavetab plugin add <pkg|path>")}      Install a plugin from npm or local path (alias: install)`);
    console.log(`  ${pc.cyan("weavetab plugin update <pkg>")}        Upgrade an installed plugin to a newer published version`);
    console.log(`  ${pc.cyan("weavetab plugin list")}                List all installed plugins, status, commands, tools & utilities`);
    console.log(`  ${pc.cyan("weavetab plugin remove <pkg>")}        Uninstall a plugin (alias: rm, uninstall)`);
    console.log(`  ${pc.cyan("weavetab plugin browse")}              Interactive terminal explorer to browse & install`);
    console.log(`  ${pc.cyan("weavetab plugin search [query]")}      Search plugins across registry & npm`);
    console.log(`  ${pc.cyan("weavetab plugin verify <pkg>")}        Check trust tier and instructions compliance`);
    console.log();

    console.log(pc.bold("PLUGIN DEVELOPER SDK (@weavetab/sdk)"));
    console.log(`  ${pc.dim("Auto-forwarded when installed:")} ${pc.cyan("weavetab init | build | dev | validate | preflight | doctor | publish")}`);
    console.log(`  ${pc.dim("Explicit passthrough:")}          ${pc.cyan("weavetab sdk <cmd> [options]")}`);
    console.log(`  ${pc.dim("One-off without install:")}       ${pc.cyan("npx -y @weavetab/sdk init <name>")}`);
    console.log();

    console.log(pc.bold("SECRETS SUBCOMMANDS"));
    console.log(`  ${pc.cyan("weavetab secrets set <key>")}        Store a new encrypted secret`);
    console.log(`  ${pc.cyan("weavetab secrets list")}             List all stored secrets`);
    console.log(`  ${pc.cyan("weavetab secrets rm <key>")}         Remove a secret by key`);
    console.log(`  ${pc.cyan("weavetab secrets init --project")}   Initialize project-scoped secrets`);
    console.log();

    console.log(pc.bold("ENVIRONMENT VARIABLES"));
    console.log(`  ${pc.cyan("WT_PROXY_URL")}      Proxy URL (overrides config value)`);
    console.log(`  ${pc.cyan("WT_AGENT_ID")}       Agent identifier (auto-generated if unset)`);
    console.log();

    console.log(pc.bold("LINKS"));
    console.log(`  ${pc.cyan("GitHub:")}  ${pc.dim("https://github.com/weavetab/mcp")}`);
    console.log(`  ${pc.cyan("npm:")}     ${pc.dim("https://www.npmjs.com/package/@weavetab/mcp")}`);
    console.log(`  ${pc.cyan("Website:")} ${pc.dim("https://weavetab.dev")}`);
    console.log();
  }
}

main().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  process.stderr.write(`[Weavetab] Fatal: ${message}\n`);
  if (!process.stdin.isTTY) process.exit(1);
});

async function runSecretsCommand(args: string[]) {
    const { secretStore } = await import("./security/secrets.js");
    const p = await import("@clack/prompts");

    if (args.length === 0) {
      console.log(pc.red("[ERROR] Usage: weavetab secrets <set|list|rm|init> [key]"));
      process.exit(1);
    }

    const subcmd = args[0].toLowerCase();

    if (subcmd === "init") {
      const { initProjectSecrets } = await import("./security/secrets.js");
      const filePath = initProjectSecrets();
      console.log(pc.green(`[OK] Project secrets initialized: ${filePath}`));
      console.log(pc.dim("Keys in this file take precedence over ~/.weavetab/secrets.json when Weavetab runs from this directory."));
      return;
    }

    if (subcmd === "list") {
      const list = await secretStore.listSecrets();
      console.log(boxen(pc.cyan("STORED SECRETS"), { padding: 1, borderStyle: 'round', borderColor: 'cyan' }));

      if (list.length === 0) {
        console.log(pc.dim("No secrets found."));
        return;
      }

      console.log(pc.dim(`Location: ${secretStore.getSecretsFilePath()}`));
      console.log();

      for (const entry of list) {
        console.log(pc.green(`[KEY] ${entry.key}`));
        console.log(pc.dim(`  Domains: ${entry.domains.length === 0 ? "ANY (Wildcard)" : entry.domains.join(", ")}`));
        console.log(pc.dim(`  Updated: ${entry.updatedAt}`));
        console.log();
      }
      return;
    }

    if (subcmd === "rm") {
      const key = args[1];
      if (!key) {
        console.log(pc.red("[ERROR] Usage: weavetab secrets rm <key>"));
        process.exit(1);
      }
      const removed = await secretStore.removeSecret(key);
      if (removed) {
        console.log(pc.green(`[OK] Secret "${key}" removed.`));
      } else {
        console.log(pc.red(`[ERROR] Secret "${key}" not found.`));
      }
      return;
    }

    if (subcmd === "set") {
      const key = args[1];
      if (!key) {
        console.log(pc.red("[ERROR] Usage: weavetab secrets set <key>"));
        process.exit(1);
      }

      console.clear();
      console.log(boxen(pc.cyan(`SET SECRET: ${key}`), { padding: 1, borderStyle: 'round', borderColor: 'cyan' }));
      console.log(pc.dim(`Target: ${secretStore.getSecretsFilePath()}`));
      console.log();

      const value = await p.password({
        message: `Enter value for ${key}`,
        validate: (v) => (!v ? "Value cannot be empty" : undefined)
      });
      if (p.isCancel(value)) { p.cancel("Cancelled."); process.exit(0); }

      const domainsRaw = await p.text({
        message: "Allowed domains (comma-separated, e.g. 'github.com, gitlab.com')",
        placeholder: "leave empty for ANY domain (not recommended)",
        defaultValue: ""
      });
      if (p.isCancel(domainsRaw)) { p.cancel("Cancelled."); process.exit(0); }

      const domains = (typeof domainsRaw === "string" ? domainsRaw : "")
        .split(",")
        .map(d => d.trim())
        .filter(Boolean);

      if (domains.length === 0) {
        const confirm = await p.confirm({
          message: pc.yellow("[WARNING] Empty domain list allows this secret to be used on ANY website. Are you sure?"),
          initialValue: false
        });
        if (p.isCancel(confirm) || !confirm) { p.cancel("Cancelled."); process.exit(0); }
      }

      await secretStore.setSecret(key, value as string, domains);
      console.log(pc.green(`[OK] Secret "${key}" saved.`));
      return;
    }

    console.log(pc.red(`[ERROR] Unknown secrets command: ${subcmd}`));
    console.log(pc.red("Usage: weavetab secrets <set|list|rm|init> [key]"));
    process.exit(1);
  }
