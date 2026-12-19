#!/usr/bin/env node

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const PLUGIN_NAME = "codex-plugin-agy";
const SOURCE_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const INSTALL_ENTRIES = [
  "plugin.json",
  "hooks.json",
  "mcp_config.json",
  "package.json",
  "LICENSE",
  "NOTICE",
  "README.md",
  "README.zh-CN.md",
  "assets",
  "rules",
  "skills",
  "prompts",
  "schemas",
  "scripts",
  "ui"
];

function parseCliArgs(argv) {
  const options = { link: false, uninstall: false, home: os.homedir() };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--link") {
      options.link = true;
    } else if (arg === "--uninstall") {
      options.uninstall = true;
    } else if (arg === "--home" && argv[i + 1]) {
      options.home = path.resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "-h" || arg === "--help") {
      options.help = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return options;
}

function printUsage() {
  console.log(
    [
      "Usage: node scripts/install.mjs [--link] [--uninstall] [--home <dir>]",
      "  (default)    Copy plugin files into ~/.gemini/config/plugins/codex-plugin-agy",
      "  --link       Create a symlink/junction for local plugin development",
      "  --uninstall  Remove ~/.gemini/config/plugins/codex-plugin-agy"
    ].join("\n")
  );
}

function assertSafeTarget(targetDir) {
  if (!fs.existsSync(targetDir)) {
    return;
  }
  const stat = fs.lstatSync(targetDir);
  if (stat.isSymbolicLink()) {
    return;
  }
  const manifestPath = path.join(targetDir, "plugin.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Refusing to overwrite non-plugin directory: ${targetDir}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.name !== PLUGIN_NAME) {
    throw new Error(`Refusing to overwrite different plugin "${manifest.name}" at: ${targetDir}`);
  }
}

function removeExistingTarget(targetDir) {
  if (!fs.existsSync(targetDir) && !fs.lstatSync(targetDir, { throwIfNoEntry: false })) {
    return;
  }
  const stat = fs.lstatSync(targetDir);
  if (stat.isSymbolicLink()) {
    fs.unlinkSync(targetDir);
    return;
  }
  assertSafeTarget(targetDir);
  fs.rmSync(targetDir, { recursive: true, force: true });
}

function installCopy(targetDir) {
  if (path.resolve(SOURCE_DIR) === path.resolve(targetDir)) {
    console.log(`Plugin is already located at ${targetDir}. Nothing to copy.`);
    return;
  }
  removeExistingTarget(targetDir);
  fs.mkdirSync(targetDir, { recursive: true });
  for (const entry of INSTALL_ENTRIES) {
    const src = path.join(SOURCE_DIR, entry);
    if (!fs.existsSync(src)) {
      continue;
    }
    fs.cpSync(src, path.join(targetDir, entry), { recursive: true });
  }
  console.log(`Installed ${PLUGIN_NAME} to: ${targetDir}`);
  console.log("Antigravity will automatically load its rules, skills, hooks, and Codex Monitor MCP App on the next turn.");
}

function installLink(targetDir) {
  if (path.resolve(SOURCE_DIR) === path.resolve(targetDir)) {
    console.log(`Plugin is already located at ${targetDir}. Nothing to link.`);
    return;
  }
  removeExistingTarget(targetDir);
  fs.mkdirSync(path.dirname(targetDir), { recursive: true });
  const linkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(SOURCE_DIR, targetDir, linkType);
  console.log(`Linked ${PLUGIN_NAME}: ${targetDir} -> ${SOURCE_DIR}`);
  console.log("Antigravity will automatically load its rules, skills, hooks, and Codex Monitor MCP App on the next turn.");
}

function uninstall(targetDir) {
  const stat = fs.lstatSync(targetDir, { throwIfNoEntry: false });
  if (!stat) {
    console.log(`Plugin is not installed at: ${targetDir}`);
    return;
  }
  removeExistingTarget(targetDir);
  console.log(`Removed ${PLUGIN_NAME} from: ${targetDir}`);
}

function main() {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.help) {
    printUsage();
    return;
  }
  if (options.link && options.uninstall) {
    throw new Error("Choose either --link or --uninstall, not both.");
  }

  const targetDir = path.join(options.home, ".gemini", "config", "plugins", PLUGIN_NAME);
  if (options.uninstall) {
    uninstall(targetDir);
  } else if (options.link) {
    installLink(targetDir);
  } else {
    installCopy(targetDir);
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(`Error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
