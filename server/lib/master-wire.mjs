export function normalizeMasterWire(value, baseUrl = "") {
  const clean = String(value || "").trim().toLowerCase();
  if (clean === "responses" || (!clean && /\/responses\/*$/.test(baseUrl))) return "responses";
  return "chat-completions";
}

export function masterEndpoint(baseUrl, route) {
  const url = new URL(baseUrl);
  const base = url.pathname.replace(/\/+$/, "").replace(/\/(?:chat\/completions|responses|models)$/, "");
  url.pathname = base.endsWith("/v1") ? base + "/" + route : base + "/v1/" + route;
  return url.href;
}

export function buildMasterRequest(spec, messages, outputLimit) {
  const wireApi = normalizeMasterWire(spec.wireApi, spec.baseUrl);
  if (wireApi !== "responses") {
    return {
      url: masterEndpoint(spec.baseUrl, "chat/completions"),
      payload: { model: spec.model, stream: false, temperature: 0.15, max_tokens: outputLimit, messages },
      readText: (reply) => String(reply?.choices?.[0]?.message?.content || "").trim(),
    };
  }
  const input = messages.filter((row) => row.role !== "system").map(({ role, content }) => ({ role, content }));
  const instructions = messages.filter((row) => row.role === "system").map((row) => row.content).join("\n\n");
  return {
    url: masterEndpoint(spec.baseUrl, "responses"),
    payload: {
      model: spec.model, stream: false, store: false, max_output_tokens: outputLimit, input,
      ...(instructions ? { instructions } : {}),
    },
    readText(reply) {
      if (reply?.status === "failed" || reply?.status === "incomplete") {
        throw new Error("Responses provider returned " + reply.status);
      }
      if (typeof reply?.output_text === "string" && reply.output_text.trim()) return reply.output_text.trim();
      return (Array.isArray(reply?.output) ? reply.output : [])
        .filter((item) => item?.type === "message" && item.role === "assistant")
        .flatMap((item) => Array.isArray(item.content) ? item.content : [])
        .filter((part) => part?.type === "output_text" && typeof part.text === "string")
        .map((part) => part.text).join("\n").trim();
    },
  };
}
