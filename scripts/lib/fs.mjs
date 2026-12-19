import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function ensureAbsolutePath(cwd, maybePath) {
  return path.isAbsolute(maybePath) ? maybePath : path.resolve(cwd, maybePath);
}

export function createTempDir(prefix = "codex-plugin-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

export function writeJsonFile(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function safeReadFile(filePath) {
  return fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : "";
}

export function isProbablyText(buffer) {
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
  for (const value of sample) {
    if (value === 0) {
      return false;
    }
  }
  return true;
}

export function readStdinIfPiped() {
  if (process.stdin.isTTY) {
    return "";
  }
  return fs.readFileSync(0, "utf8");
}

export function readFileTailUtf8(filePath, maxBytes = 64 * 1024) {
  if (!filePath || !fs.existsSync(filePath)) {
    return { text: "", truncated: false };
  }
  const stat = fs.statSync(filePath);
  const size = Number(stat.size) || 0;
  if (size <= 0) {
    return { text: "", truncated: false };
  }
  const limit = Math.max(1, Math.floor(maxBytes));
  const bytesToRead = Math.min(size, limit);
  const offset = size - bytesToRead;
  const buffer = Buffer.allocUnsafe(bytesToRead);
  const fd = fs.openSync(filePath, "r");
  let bytesRead = 0;
  try {
    bytesRead = fs.readSync(fd, buffer, 0, bytesToRead, offset);
  } finally {
    fs.closeSync(fd);
  }
  let start = 0;
  if (offset > 0) {
    while (start < bytesRead && (buffer[start] & 0xc0) === 0x80) {
      start += 1;
    }
  }
  return {
    text: buffer.subarray(start, bytesRead).toString("utf8"),
    truncated: offset > 0
  };
}
