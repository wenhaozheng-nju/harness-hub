import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { sanitizeChildEnv } from "./security.mjs";

const run = promisify(execFile);

export function createCliFlagProbe(helpArgs, flag) {
  const flagPattern = new RegExp(`(?:^|\\s)${flag}(?=[=\\s]|$)`, "m");
  let cached;
  return (binary) => {
    if (cached?.binary !== binary) {
      cached = {
        binary,
        result: run(binary, [...helpArgs, "--help"], {
          env: sanitizeChildEnv(), timeout: 5000, maxBuffer: 128 * 1024, windowsHide: true,
        }).then(({ stdout }) => flagPattern.test(stdout)).catch(() => false),
      };
    }
    return cached.result;
  };
}
