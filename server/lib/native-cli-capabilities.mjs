import os from "node:os";
import { execCliFile } from "./platform.mjs";
import { sanitizeChildEnv } from "./security.mjs";

export function createCliHelpProbe(helpArgs = []) {
  let cached;
  return (binary) => {
    if (cached?.binary !== binary) {
      cached = {
        binary,
        result: execCliFile(binary, [...helpArgs, "--help"], {
          cwd: os.tmpdir(),
          env: sanitizeChildEnv(),
          timeout: 5000,
          maxBuffer: 128 * 1024,
          windowsHide: true,
        })
          .then(({ stdout, stderr }) => String(stdout || "") + "\n" + String(stderr || ""))
          .catch(() => ""),
      };
    }
    return cached.result;
  };
}

export function createCliFlagProbe(helpArgs, flag) {
  const flagPattern = new RegExp(`(?:^|\\s)${flag}(?=[=\\s]|$)`, "m");
  let cached;
  return (binary) => {
    if (cached?.binary !== binary) {
      cached = {
        binary,
        result: execCliFile(binary, [...helpArgs, "--help"], {
          env: sanitizeChildEnv(), timeout: 5000, maxBuffer: 128 * 1024, windowsHide: true,
        }).then(({ stdout }) => flagPattern.test(String(stdout || ""))).catch(() => false),
      };
    }
    return cached.result;
  };
}
