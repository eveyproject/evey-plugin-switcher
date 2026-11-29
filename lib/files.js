// SourceFile entries and the int32 clamp the plugin API asks for. Pure.

"use strict";

const INT32_MAX = 2147483647;

// A non-negative integer that fits an int32: 0 when missing or negative,
// INT32_MAX when larger.
function int32(v) {
  const n = Math.floor(Number(v));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(n, INT32_MAX);
}

// "C:\Media\x.mkv" or "\\nas\share\x.mkv": a Windows server, whose paths
// compare without case and with either separator.
function windowsLike(p) {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\");
}

// The part of `path` below the longest root that holds it, "/" separated,
// or "" when no root does.
function relativePath(path, roots) {
  if (typeof path !== "string" || path === "") return "";
  const win = windowsLike(path);
  const p = win ? path.replace(/\\/g, "/") : path;
  let best = -1;
  for (const raw of roots || []) {
    if (typeof raw !== "string" || raw === "") continue;
    let r = win ? raw.replace(/\\/g, "/") : raw;
    r = r.replace(/\/+$/, "");
    const prefix = r + "/";
    if (prefix.length <= best || p.length <= prefix.length) continue;
    const head = p.slice(0, prefix.length);
    if (win ? head.toLowerCase() === prefix.toLowerCase() : head === prefix) best = prefix.length;
  }
  return best < 0 ? "" : p.slice(best);
}

// One SourceFile, or null without a path.
function sourceFile(path, size, roots) {
  if (typeof path !== "string" || path === "") return null;
  const n = Number(size);
  return {
    path,
    library_relative_path: relativePath(path, roots),
    size_bytes: Number.isFinite(n) && n > 0 ? Math.floor(n) : 0,
  };
}

// Milliseconds since the epoch as an RFC 3339 UTC string, "" when unknown.
function rfc3339(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  return new Date(ms).toISOString().replace(".000Z", "Z");
}

module.exports = { INT32_MAX, int32, relativePath, sourceFile, rfc3339 };
