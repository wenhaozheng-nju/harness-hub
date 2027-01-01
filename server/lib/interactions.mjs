// Live pending-interaction normalization and state store across all Harness Hub adapters.
// Supports 4 normalized interaction kinds: approval, user_input, form_elicitation, exit_plan_mode.

export const VALID_INTERACTION_KINDS = Object.freeze(["approval", "user_input", "form_elicitation", "exit_plan_mode"]);
const VALID_KIND_SET = new Set(VALID_INTERACTION_KINDS);
const RECOMMENDED_LABEL_RE = /(?:\(recommended\)|（推荐）)/i;

function defaultTitleForKind(kind) {
  switch (kind) {
    case "user_input":
      return "Input required";
    case "form_elicitation":
      return "Form input required";
    case "exit_plan_mode":
      return "Plan confirmation required";
    case "approval":
    default:
      return "Action confirmation required";
  }
}

function safeHttpUrl(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  try {
    const u = new URL(s);
    if (u.protocol === "http:" || u.protocol === "https:") return u.toString();
  } catch {}
  return "";
}

function inferActionStyle(id, explicitStyle = "") {
  if (explicitStyle) return String(explicitStyle).trim();
  const low = String(id || "").toLowerCase();
  if (low === "approve" || low === "accept" || low === "allow" || low === "confirm") return "primary";
  if (low === "deny" || low === "reject" || low === "decline" || low === "cancel") return "danger";
  return "secondary";
}

function defaultActionsForKind(kind) {
  if (kind === "approval") {
    return [
      { id: "approve", label: "Approve", style: "primary" },
      { id: "deny", label: "Deny", style: "danger" },
    ];
  }
  if (kind === "exit_plan_mode") {
    return [
      { id: "approve", label: "Approve Plan", style: "primary" },
      { id: "reject", label: "Reject", style: "danger" },
    ];
  }
  return [];
}

export function normalizeQuestionOption(opt) {
  if (typeof opt === "string") {
    const label = opt.trim();
    return {
      label,
      description: "",
      recommended: RECOMMENDED_LABEL_RE.test(label),
    };
  }
  if (!opt || typeof opt !== "object") {
    return { label: "", description: "", recommended: false };
  }
  const label = String(opt.label ?? opt.title ?? opt.text ?? opt.value ?? "").trim();
  const value = typeof opt.value === "string" && opt.value.trim() ? opt.value.trim() : undefined;
  const recommended =
    opt.recommended !== undefined
      ? Boolean(opt.recommended)
      : RECOMMENDED_LABEL_RE.test(label);
  return {
    label,
    description: String(opt.description || ""),
    recommended,
    ...(value !== undefined ? { value } : {}),
  };
}

export function normalizeQuestion(q, idx = 0) {
  if (!q || typeof q !== "object") {
    return {
      id: "q" + (idx + 1),
      header: "",
      question: String(q || ""),
      options: [],
      allowFreeform: true,
      isOther: true,
      isSecret: false,
      required: true,
    };
  }
  const rawOpts = Array.isArray(q.options)
    ? q.options
    : Array.isArray(q.choices)
    ? q.choices
    : [];
  const options = rawOpts.map(normalizeQuestionOption).filter((o) => o.label !== "");
  const isOther = q.isOther !== undefined ? Boolean(q.isOther) : true;
  const allowFreeform =
    q.allowFreeform !== undefined
      ? Boolean(q.allowFreeform)
      : options.length === 0
      ? true
      : isOther;
  const multiSelect = q.multiSelect === true || q.isMultiSelect === true;
  return {
    id: String(q.id || q.questionId || "q" + (idx + 1)),
    header: String(q.header || ""),
    question: String(q.question ?? q.prompt ?? q.title ?? ""),
    options,
    allowFreeform,
    isOther,
    isSecret: Boolean(q.isSecret),
    required: q.required !== false && q.allowEmpty !== true,
    ...(multiSelect ? { multiSelect: true } : {}),
    ...(q.allowEmpty === true ? { allowEmpty: true } : {}),
    ...(q.canDismiss === true ? { canDismiss: true } : {}),
  };
}

function normalizeQuestions(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((q, idx) => normalizeQuestion(q, idx))
    .filter((q) => q.question);
}

export function normalizeAction(a) {
  if (typeof a === "string") {
    const id = a.trim();
    return { id, label: id, style: inferActionStyle(id) };
  }
  if (!a || typeof a !== "object") {
    return { id: "", label: "", style: "secondary" };
  }
  const id = String(a.id || a.value || "").trim();
  const label = String(a.label || a.title || id).trim();
  return {
    id,
    label,
    style: inferActionStyle(id, a.style),
  };
}

function normalizeStringList(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => (typeof item === "string" ? item.trim() : String(item?.path || item?.file || item || "").trim()))
    .filter(Boolean);
}

export function normalizeApprovalDetails(raw, existing = null) {
  const rawDetails = raw?.details && typeof raw.details === "object" && !Array.isArray(raw.details) ? raw.details : {};
  const prevDetails = existing?.details && typeof existing.details === "object" && !Array.isArray(existing.details) ? existing.details : {};
  const merged = { ...prevDetails, ...rawDetails };

  const command = String(raw?.command ?? rawDetails.command ?? prevDetails.command ?? existing?.command ?? "").trim();
  const cwd = String(raw?.cwd ?? rawDetails.cwd ?? prevDetails.cwd ?? existing?.cwd ?? "").trim();
  const mcpServer = String(raw?.mcpServer ?? rawDetails.mcpServer ?? rawDetails.server ?? prevDetails.mcpServer ?? "").trim();
  const reason = String(raw?.reason ?? rawDetails.reason ?? prevDetails.reason ?? "").trim();
  const patch = String(raw?.patch ?? raw?.diff ?? rawDetails.patch ?? rawDetails.diff ?? prevDetails.patch ?? existing?.diff ?? "");
  const grantRoot = String(raw?.grantRoot ?? rawDetails.grantRoot ?? prevDetails.grantRoot ?? "").trim();
  const toolName = String(raw?.toolName ?? rawDetails.toolName ?? rawDetails.tool ?? prevDetails.toolName ?? "").trim();
  const files = normalizeStringList(raw?.files ?? rawDetails.files ?? prevDetails.files);
  const permissions = raw?.permissions ?? rawDetails.permissions ?? prevDetails.permissions;

  if (command) merged.command = command;
  if (cwd) merged.cwd = cwd;
  if (mcpServer) merged.mcpServer = mcpServer;
  if (reason) merged.reason = reason;
  if (files.length > 0) merged.files = files;
  else if (Array.isArray(raw?.files) || Array.isArray(rawDetails.files)) merged.files = [];
  if (patch) {
    merged.patch = patch;
    merged.diff = patch;
  }
  if (grantRoot) merged.grantRoot = grantRoot;
  if (toolName) merged.toolName = toolName;
  if (permissions !== undefined) merged.permissions = permissions;

  return merged;
}

function normalizeSchemaField(name, prop, requiredSet) {
  const p = prop && typeof prop === "object" ? prop : {};
  const rawType = Array.isArray(p.type) ? p.type.find((t) => t !== "null") || "string" : p.type;
  const type = String(rawType || (Array.isArray(p.enum) || Array.isArray(p.oneOf) ? "string" : "string")).toLowerCase();
  const format = String(p.format || "").trim();
  const secret =
    Boolean(p.secret || p.isSecret || p.writeOnly) ||
    format.toLowerCase() === "password";
  return {
    name: String(name),
    type,
    title: String(p.title || name),
    description: String(p.description || ""),
    ...(Array.isArray(p.enum) ? { enum: p.enum.slice() } : {}),
    ...(Array.isArray(p.oneOf) ? { oneOf: p.oneOf.slice() } : {}),
    ...(Array.isArray(p.anyOf) ? { anyOf: p.anyOf.slice() } : {}),
    ...(p.const !== undefined ? { const: p.const } : {}),
    ...(p.items && typeof p.items === "object" ? { items: { ...p.items } } : {}),
    ...(p.default !== undefined ? { default: p.default } : {}),
    required: requiredSet.has(String(name)) || Boolean(p.required),
    secret,
    ...(format ? { format } : {}),
    ...(typeof p.minimum === "number" ? { minimum: p.minimum } : {}),
    ...(typeof p.maximum === "number" ? { maximum: p.maximum } : {}),
    ...(typeof p.placeholder === "string" ? { placeholder: p.placeholder } : {}),
  };
}

export function normalizeFormSchema(rawSchema, rawFields = null) {
  const hasSchemaObj = rawSchema && typeof rawSchema === "object" && !Array.isArray(rawSchema);
  const properties = hasSchemaObj && rawSchema.properties && typeof rawSchema.properties === "object" && !Array.isArray(rawSchema.properties)
    ? { ...rawSchema.properties }
    : {};
  const requiredList = hasSchemaObj && Array.isArray(rawSchema.required)
    ? rawSchema.required.map((r) => String(r)).filter(Boolean)
    : [];
  const requiredSet = new Set(requiredList);

  let fields = [];
  if (Object.keys(properties).length > 0) {
    fields = Object.entries(properties).map(([name, prop]) => normalizeSchemaField(name, prop, requiredSet));
  } else if (Array.isArray(rawFields) && rawFields.length > 0) {
    fields = rawFields
      .filter((f) => f && typeof f === "object" && (f.name || f.id))
      .map((f) => {
        const fieldName = String(f.name || f.id);
        if (f.required) requiredSet.add(fieldName);
        properties[fieldName] = {
          type: f.type || "string",
          title: f.title || f.label || fieldName,
          description: f.description || "",
          ...(Array.isArray(f.enum) ? { enum: f.enum } : {}),
          ...(f.default !== undefined ? { default: f.default } : {}),
          ...(f.format ? { format: f.format } : {}),
        };
        return normalizeSchemaField(fieldName, { ...f, title: f.title || f.label || fieldName }, requiredSet);
      });
  }

  if (!hasSchemaObj && fields.length === 0) {
    return { schema: null, fields: [] };
  }

  const normalizedSchema = {
    ...(hasSchemaObj ? rawSchema : {}),
    type: (hasSchemaObj && rawSchema.type) || "object",
    properties,
    required: Array.from(requiredSet),
    fields,
  };
  return { schema: normalizedSchema, fields };
}

export function normalizeInteraction(raw, existing = null) {
  if (!raw || typeof raw !== "object") {
    throw new Error("Invalid interaction payload");
  }
  const requestId = String(raw.requestId || raw.id || "").trim();
  if (!requestId) {
    throw new Error("Interaction requestId is required");
  }

  const now = Date.now();
  const rawKind = String(raw.kind || existing?.kind || "approval").trim();
  const kind = VALID_KIND_SET.has(rawKind) ? rawKind : "approval";

  const prompt = String(raw.prompt ?? raw.message ?? existing?.prompt ?? existing?.message ?? "").trim();
  const message = String(raw.message ?? raw.prompt ?? existing?.message ?? existing?.prompt ?? "").trim();
  const details = normalizeApprovalDetails(raw, existing);

  const questions =
    raw.questions !== undefined
      ? normalizeQuestions(raw.questions)
      : existing?.questions || [];

  const rawFormSchema = raw.schema !== undefined ? raw.schema : existing?.schema || null;
  const rawFormFields = raw.fields !== undefined ? raw.fields : existing?.fields || null;
  const { schema, fields } = normalizeFormSchema(rawFormSchema, rawFormFields);

  const authUrl = safeHttpUrl(
    raw.authUrl ?? raw.details?.authUrl ?? raw.schema?.authUrl ?? existing?.authUrl ?? existing?.details?.authUrl
  );
  if (authUrl) details.authUrl = authUrl;

  const planMarkdown = String(
    raw.planMarkdown ?? raw.plan ?? raw.details?.planMarkdown ?? raw.details?.plan ?? existing?.planMarkdown ?? ""
  );
  if (planMarkdown) details.planMarkdown = planMarkdown;

  let actions = [];
  if (Array.isArray(raw.actions)) {
    actions = raw.actions.map(normalizeAction).filter((a) => a.id);
  } else if (Array.isArray(raw.options)) {
    actions = raw.options.map(normalizeAction).filter((a) => a.id);
  } else if (Array.isArray(existing?.actions) && existing.actions.length > 0) {
    actions = existing.actions.map(normalizeAction).filter((a) => a.id);
  } else {
    actions = defaultActionsForKind(kind);
  }

  const options = Array.isArray(raw.options)
    ? raw.options.map((o) => (typeof o === "string" ? o : String(o?.id || o?.label || ""))).filter(Boolean)
    : actions.length > 0
    ? actions.map((a) => a.id)
    : existing?.options || (kind === "approval" ? ["approve", "deny"] : []);

  const command = String(details.command || "");
  const cwd = String(details.cwd || "");
  const patch = String(details.patch || "");
  const mcpServer = String(details.mcpServer || "");
  const reason = String(details.reason || "");
  const files = Array.isArray(details.files) ? details.files.slice() : [];

  const mergedSource =
    existing?.source === "hub" || raw.source === "hub"
      ? "hub"
      : raw.source === "observer" || existing?.source === "observer"
      ? "observer"
      : "hub";

  return {
    requestId,
    rawRequestId: raw.rawRequestId !== undefined ? raw.rawRequestId : existing?.rawRequestId ?? requestId,
    harness: String(raw.harness || existing?.harness || "").trim(),
    sessionId: String(raw.sessionId || existing?.sessionId || "").trim(),
    runId: String(raw.runId || existing?.runId || "").trim(),
    turnId: String(raw.turnId || existing?.turnId || "").trim(),
    method: String(raw.method || existing?.method || "").trim(),
    kind,
    title: String(raw.title || existing?.title || defaultTitleForKind(kind)).trim(),
    prompt,
    message,
    command,
    cwd,
    diff: patch,
    patch,
    mcpServer,
    reason,
    files,
    details,
    questions,
    schema,
    fields,
    authUrl,
    planMarkdown,
    allowFeedback: raw.allowFeedback !== undefined ? Boolean(raw.allowFeedback) : existing?.allowFeedback ?? true,
    actions,
    options,
    isBlocking: raw.isBlocking !== undefined ? Boolean(raw.isBlocking) : existing?.isBlocking ?? true,
    source: mergedSource,
    createdAtMs: existing?.createdAtMs
      ? Math.min(existing.createdAtMs, Number(raw.createdAtMs) || existing.createdAtMs)
      : Number(raw.createdAtMs) || now,
    updatedAtMs: now,
  };
}

/**
 * Normalize user_input answers payload into structured wire format:
 *   { [questionId]: { answers: string[] } }
 */
export function normalizeUserInputAnswers(rawAnswers, questions = []) {
  const out = {};
  if (!rawAnswers) return out;

  const toAnswerList = (val) => {
    if (val === undefined || val === null) return [];
    if (Array.isArray(val)) {
      return val.map((x) => String(x ?? "").trim()).filter((x) => x.length > 0);
    }
    if (typeof val === "object" && Array.isArray(val.answers)) {
      return val.answers.map((x) => String(x ?? "").trim()).filter((x) => x.length > 0);
    }
    const str = String(val).trim();
    return str ? [str] : [];
  };

  if (typeof rawAnswers === "string" || Array.isArray(rawAnswers)) {
    const firstId = questions[0]?.id || "q1";
    out[firstId] = { answers: toAnswerList(rawAnswers) };
    return out;
  }

  if (typeof rawAnswers === "object") {
    for (const [qId, val] of Object.entries(rawAnswers)) {
      if (!qId) continue;
      out[String(qId)] = { answers: toAnswerList(val) };
    }
  }
  return out;
}

function stableInteractionComparable(item) {
  if (!item || typeof item !== "object") return null;
  const { updatedAtMs: _ignored, ...rest } = item;
  return rest;
}

export function createInteractionStore() {
  const byRequestId = new Map();
  const responders = new Map();
  const inFlight = new Set();
  const listeners = new Set();

  function subscribe(fn) {
    if (typeof fn !== "function") return () => {};
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }

  function emit(event) {
    if (!event || typeof event !== "object") return;
    for (const fn of Array.from(listeners)) {
      try {
        fn(event);
      } catch {
        // Isolate subscriber errors from adapter event loops
      }
    }
  }

  function upsert(raw) {
    if (!raw || typeof raw !== "object") {
      throw new Error("Invalid interaction payload");
    }
    const requestId = String(raw.requestId || raw.id || "").trim();
    if (!requestId) {
      throw new Error("Interaction requestId is required");
    }
    const existing = byRequestId.get(requestId) || null;
    if (
      existing &&
      ((existing.harness && raw.harness && existing.harness !== String(raw.harness).trim()) ||
        (existing.sessionId && raw.sessionId && existing.sessionId !== String(raw.sessionId).trim()))
    ) {
      const err = new Error("Interaction identifier is already bound to another session");
      err.statusCode = 409;
      throw err;
    }
    const candidate = normalizeInteraction(raw, existing);
    const changed =
      !existing ||
      JSON.stringify(stableInteractionComparable(existing)) !==
        JSON.stringify(stableInteractionComparable(candidate));
    const item = !existing || changed ? candidate : existing;
    if (!existing || changed) {
      byRequestId.set(requestId, item);
    }
    if (typeof raw.onRespond === "function") {
      responders.set(requestId, raw.onRespond);
    }
    return {
      item,
      interaction: item,
      isNew: !existing,
      created: !existing,
      changed,
    };
  }

  function create(raw) {
    const res = upsert(raw);
    return res ? res.item : null;
  }

  function registerResponder(requestId, fn) {
    const key = String(requestId || "").trim();
    if (key && typeof fn === "function") {
      responders.set(key, fn);
    }
  }

  function hasResponder(requestId) {
    return responders.has(String(requestId || "").trim());
  }

  async function respond(requestId, payload = {}) {
    const key = String(requestId || "").trim();
    const item = byRequestId.get(key);
    if (!item) {
      const err = new Error("Interaction not found or already resolved");
      err.statusCode = 404;
      throw err;
    }
    if (inFlight.has(key)) {
      const err = new Error("Interaction response is already in progress");
      err.statusCode = 409;
      throw err;
    }
    const handler = responders.get(key);
    const decision = String(payload.decision || payload.action || "approve");
    const feedback = typeof payload.feedback === "string" ? payload.feedback : typeof payload.note === "string" ? payload.note : "";
    const note = typeof payload.note === "string" ? payload.note : feedback;
    const answers = payload.answers && typeof payload.answers === "object" ? payload.answers : undefined;
    const normalizedAnswers = item.kind === "user_input" && payload.answers !== undefined
      ? normalizeUserInputAnswers(payload.answers, item.questions)
      : undefined;
    const values =
      payload.values && typeof payload.values === "object" && !Array.isArray(payload.values)
        ? payload.values
        : payload.formValues && typeof payload.formValues === "object" && !Array.isArray(payload.formValues)
        ? payload.formValues
        : undefined;

    const resolution = {
      ...item,
      decision,
      action: decision,
      answers,
      ...(normalizedAnswers ? { normalizedAnswers } : {}),
      ...(values ? { values } : {}),
      feedback,
      note,
      resolvedAtMs: Date.now(),
      resolvedReason: String(payload.resolvedReason || "user_response"),
    };
    inFlight.add(key);
    try {
      let handlerResult;
      if (typeof handler === "function") {
        handlerResult = await handler(resolution);
      }
      if (handlerResult && typeof handlerResult === "object" && handlerResult.ok === false) {
        if (handlerResult.notFound) {
          byRequestId.delete(key);
          responders.delete(key);
        }
        const err = new Error(handlerResult.error || "Failed to respond to interaction");
        err.statusCode = handlerResult.statusCode || (handlerResult.notFound ? 410 : 409);
        err.notFound = Boolean(handlerResult.notFound);
        throw err;
      }
      byRequestId.delete(key);
      responders.delete(key);
      return resolution;
    } finally {
      inFlight.delete(key);
    }
  }

  function resolve(requestId, { reason = "resolved", harness = "", sessionId = "" } = {}) {
    const key = String(requestId || "").trim();
    const item = byRequestId.get(key);
    if (!item) return null;
    if (harness && item.harness && item.harness !== harness) return null;
    if (sessionId && item.sessionId && item.sessionId !== sessionId) return null;
    byRequestId.delete(key);
    responders.delete(key);
    return { ...item, resolvedReason: reason, resolvedAtMs: Date.now() };
  }

  function resolveBySession(harness, sessionId, { reason = "session_ended", runId = "", turnId = "", sessionIdle = false } = {}) {
    const removed = [];
    for (const [key, item] of byRequestId.entries()) {
      if (harness && item.harness !== harness) continue;
      if (sessionId && item.sessionId !== sessionId) continue;
      if (reason === "completed" && !item.isBlocking) continue;
      if (runId || turnId) {
        const hasScope = Boolean(item.runId || item.turnId);
        if (!hasScope) {
          if (!sessionIdle) continue;
        } else {
          const runMatches = runId && item.runId === runId;
          const turnMatches = turnId && item.turnId === turnId;
          if (!runMatches && !turnMatches) continue;
        }
      }
      byRequestId.delete(key);
      responders.delete(key);
      removed.push({ ...item, resolvedReason: reason, resolvedAtMs: Date.now() });
    }
    return removed;
  }

  function migrateSessionId(harness, oldSessionId, newSessionId) {
    if (!harness || !oldSessionId || !newSessionId || oldSessionId === newSessionId) return 0;
    let moved = 0;
    for (const [key, item] of byRequestId.entries()) {
      if (item.harness === harness && item.sessionId === oldSessionId) {
        byRequestId.set(key, { ...item, sessionId: newSessionId });
        moved++;
      }
    }
    return moved;
  }

  function clearForRun(runId, { reason = "run_ended" } = {}) {
    const target = String(runId || "").trim();
    if (!target) return [];
    const removed = [];
    for (const [key, item] of byRequestId.entries()) {
      if (item.runId !== target) continue;
      if (reason === "completed" && !item.isBlocking) continue;
      byRequestId.delete(key);
      responders.delete(key);
      removed.push({ ...item, resolvedReason: reason, resolvedAtMs: Date.now() });
    }
    return removed;
  }

  function get(requestId) {
    return byRequestId.get(String(requestId || "").trim()) || null;
  }

  function list({ harness = "", sessionId = "", runId = "", kind = "" } = {}) {
    const items = [];
    for (const item of byRequestId.values()) {
      if (harness && item.harness !== harness) continue;
      if (sessionId && item.sessionId !== sessionId) continue;
      if (runId && item.runId !== runId) continue;
      if (kind && item.kind !== kind) continue;
      items.push(item);
    }
    items.sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0));
    return items;
  }

  function countForSession(harness, sessionId, { blockingOnly = false } = {}) {
    if (!harness || !sessionId) return 0;
    let count = 0;
    for (const item of byRequestId.values()) {
      if (item.harness === harness && item.sessionId === sessionId && (!blockingOnly || item.isBlocking)) count++;
    }
    return count;
  }

  function hasForSession(harness, sessionId) {
    return countForSession(harness, sessionId) > 0;
  }

  function decorateSession(session) {
    if (!session || typeof session !== "object") return session;
    const count = countForSession(session.harness, session.id);
    if (count > 0 && countForSession(session.harness, session.id, { blockingOnly: true }) > 0) {
      return {
        ...session,
        waitingInput: true,
        pendingInteractionCount: count,
        status: "waiting_input",
      };
    }
    return {
      ...session,
      waitingInput: false,
      pendingInteractionCount: count,
      ...(session.status === "waiting_input" ? { status: "idle" } : {}),
    };
  }

  function clear() {
    byRequestId.clear();
    responders.clear();
    inFlight.clear();
  }

  return {
    create,
    upsert,
    registerResponder,
    hasResponder,
    subscribe,
    emit,
    respond,
    resolve,
    resolveBySession,
    migrateSessionId,
    clearForRun,
    clearForSession: resolveBySession,
    get,
    list,
    countForSession,
    hasForSession,
    decorateSession,
    clear,
  };
}
