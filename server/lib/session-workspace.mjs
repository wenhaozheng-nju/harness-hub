import fs from "node:fs";
import path from "node:path";

const WINDOWS_ABSOLUTE_PATH = /^(?:[a-z]:[\\/]|\\\\)/i;

export function sameSessionWorkspace(left, right) {
  if (!left || !right) return false;
  if (left === right) return true;
  if (WINDOWS_ABSOLUTE_PATH.test(left) && WINDOWS_ABSOLUTE_PATH.test(right)) {
    return path.win32.relative(left, right) === "";
  }
  if (!path.posix.isAbsolute(left) || !path.posix.isAbsolute(right)) return false;
  if (path.posix.relative(left, right) === "") return true;
  try { return fs.realpathSync(left) === fs.realpathSync(right); } catch { return false; }
}

// A workspace filter includes directories inside that workspace, but never
// similarly named siblings. Resolve Windows paths on the Mac bridge as well.
export function matchesSessionWorkspace(session, workspace) {
  const cwd = String(session?.projectCwd ?? session?.cwd ?? "").trim();
  const requested = String(workspace || "").trim();
  const windows = WINDOWS_ABSOLUTE_PATH.test(requested);
  if (!cwd || !requested || WINDOWS_ABSOLUTE_PATH.test(cwd) !== windows) return false;
  const paths = windows ? path.win32 : path.posix;
  if (!paths.isAbsolute(cwd) || !paths.isAbsolute(requested)) return false;
  const relative = paths.relative(requested, cwd);
  return !paths.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + paths.sep);
}
