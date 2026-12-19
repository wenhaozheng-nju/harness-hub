import { dispatchDesktopSteer, hasDesktopSteerEndpoint } from "../../bin/copilot-desktop-steer.mjs";

const SESSION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAX_PROMPT_BYTES = 16 * 1024;

function steerError(statusCode, code, message) {
  return Object.assign(new Error(message), { statusCode, code });
}

export function createCopilotDesktopSteerer({
  getActiveTurn,
  dispatch = dispatchDesktopSteer,
  available = hasDesktopSteerEndpoint,
  copilotHome,
}) {
  const dispatching = new Set();
  return async ({ sessionId, expectedTurnId, prompt, inputImages = [], images = [] } = {}) => {
    if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId) ||
        typeof expectedTurnId !== "string" || !expectedTurnId.startsWith("desktop:") ||
        expectedTurnId.length > 100) {
      throw steerError(400, "COPILOT_DESKTOP_STEER_INVALID", "A valid Copilot Desktop session and active turn are required.");
    }
    if (!Array.isArray(inputImages) || !Array.isArray(images) || inputImages.length || images.length) {
      throw steerError(415, "COPILOT_DESKTOP_STEER_TEXT_ONLY", "Copilot Desktop steering accepts text only.");
    }
    const text = typeof prompt === "string" ? prompt.trim() : "";
    if (!text || Buffer.byteLength(text, "utf8") > MAX_PROMPT_BYTES) {
      throw steerError(400, "COPILOT_DESKTOP_STEER_INVALID", "Enter a steering message of up to 16 KiB.");
    }
    if (dispatching.has(sessionId)) {
      throw steerError(409, "COPILOT_DESKTOP_STEER_BUSY", "A Copilot Desktop steering message is already being submitted.");
    }
    dispatching.add(sessionId);
    try {
      if (await getActiveTurn(sessionId) !== expectedTurnId) {
        throw steerError(409, "COPILOT_DESKTOP_TURN_CHANGED", "The active Copilot Desktop turn changed. Refresh the session and try again.");
      }
      if (!available(sessionId, copilotHome)) {
        throw steerError(503, "COPILOT_DESKTOP_STEER_UNAVAILABLE", "The Copilot Desktop session is not connected to the Harness Hub extension. Reopen the session in Copilot.");
      }
      const result = await dispatch({ sessionId, prompt: text, turnId: expectedTurnId, copilotHome });
      if (result?.ok !== true) {
        throw steerError(result?.statusCode === 503 ? 503 : result?.statusCode === 502 ? 502 : 409,
          result?.code || "COPILOT_DESKTOP_STEER_BLOCKED", result?.error || "Copilot Desktop rejected the steering message.");
      }
      if (result.delivery === "steering" || result.steered === true) {
        return { sessionId, turnId: expectedTurnId, steered: true };
      }
      return {
        sessionId,
        turnId: expectedTurnId,
        steered: false,
        accepted: true,
        delivery: result.delivery === "queued" || result.delivery === "idle" ? result.delivery : "pending",
      };
    } finally {
      dispatching.delete(sessionId);
    }
  };
}
