import { parentPort } from "node:worker_threads";
import { parseCopilotEvents, readBoundedText } from "./copilot-events.mjs";

async function parse({ id, eventsPath, sessionId, times, maxBytes }) {
  try {
    const text = await readBoundedText(eventsPath, maxBytes);
    parentPort.postMessage({ id, parsed: parseCopilotEvents(text, sessionId, times) });
  } catch (error) {
    parentPort.postMessage({ id, error: error.message });
  }
}

let reads = Promise.resolve();
parentPort.on("message", (job) => {
  reads = reads.then(() => parse(job));
});
