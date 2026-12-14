import { execCliFile } from "./platform.mjs";
import { sanitizeChildEnv } from "./security.mjs";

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
