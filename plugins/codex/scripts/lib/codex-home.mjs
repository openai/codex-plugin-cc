import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { binaryAvailable } from "./process.mjs";

const SHARED_FILES = ["config.toml", "AGENTS.md", "AGENTS.override.md", "hooks.json"];
const SHARED_DIRECTORIES = ["agents", "rules", "skills"];

export function resolveCodexHome(env = process.env) {
  return path.resolve(env.CODEX_HOME || path.join(os.homedir(), ".codex"));
}

export function resolveTaskCodexHome(env = process.env) {
  return path.join(resolveCodexHome(env), "claude-code");
}

function linkSetting(source, target, type, allowCopy = true) {
  if (!fs.existsSync(source)) {
    return;
  }
  try {
    fs.symlinkSync(source, target, type);
  } catch (error) {
    if (error.code === "EEXIST") {
      return;
    }
    if (process.platform !== "win32" || type !== "file" || !["EACCES", "EPERM"].includes(error.code)) {
      throw error;
    }
    if (allowCopy) {
      try {
        fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
      } catch (copyError) {
        if (copyError.code !== "EEXIST") {
          throw copyError;
        }
      }
    }
  }
}

function canShareFileAuth(cwd, env) {
  const { detail } = binaryAvailable("codex", ["--version"], { cwd, env });
  const version = /^codex-cli (\d+)\.(\d+)\.\d+/m.exec(detail);
  // Since 0.167 Codex resolves credential symlinks before locking and writing.
  return version !== null && (Number(version[1]) > 0 || Number(version[2]) >= 167);
}

export function prepareTaskCodexHome(codexHome, cwd, env) {
  const sharedHome = resolveCodexHome(env);
  fs.mkdirSync(codexHome, { recursive: true, mode: 0o700 });
  if (fs.existsSync(sharedHome) && fs.realpathSync(codexHome) === fs.realpathSync(sharedHome)) {
    throw new Error("The Claude Code task home resolves to the shared Codex home.");
  }
  for (const name of SHARED_FILES) {
    linkSetting(path.join(sharedHome, name), path.join(codexHome, name), "file");
  }
  for (const name of SHARED_DIRECTORIES) {
    linkSetting(path.join(sharedHome, name), path.join(codexHome, name), process.platform === "win32" ? "junction" : "dir");
  }
  const sharedAuth = path.join(sharedHome, "auth.json");
  const taskAuth = path.join(codexHome, "auth.json");
  if (fs.existsSync(sharedAuth) && !fs.existsSync(taskAuth) && canShareFileAuth(cwd, env)) {
    linkSetting(sharedAuth, taskAuth, "file", false);
  }
}

export function taskSqliteConfig(codexHome) {
  const sqlitePath = process.platform === "win32" ? codexHome.replaceAll("\\", "/") : codexHome;
  return `sqlite_home=${JSON.stringify(sqlitePath)}`;
}

function shellQuote(value) {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

export function codexCommandForHome(codexHome) {
  if (!codexHome) {
    return "codex";
  }
  return `env CODEX_HOME=${shellQuote(codexHome)} codex -c ${shellQuote(taskSqliteConfig(codexHome))}`;
}
