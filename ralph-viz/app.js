const runSelect = document.getElementById("runSelect");
const refreshRuns = document.getElementById("refreshRuns");
const reloadRun = document.getElementById("reloadRun");
const viewerMode = document.getElementById("viewerMode");
const codexDetail = document.getElementById("codexDetail");
const summaryTitle = document.getElementById("summaryTitle");
const timelineTitle = document.getElementById("timelineTitle");
const summaryEl = document.getElementById("summary");
const timelineEl = document.getElementById("timeline");
const progressDock = document.getElementById("progressDock");
const runDocsCard = document.getElementById("runDocsCard");
const runDocsEl = document.getElementById("runDocs");
const runComparisonCard = document.getElementById("runComparisonCard");
const runComparisonEl = document.getElementById("runComparison");
const runComparisonMeta = document.getElementById("runComparisonMeta");
const runComparisonThrough = document.getElementById("runComparisonThrough");
const runComparisonLayout = document.getElementById("runComparisonLayout");
const eventFilter = document.getElementById("eventFilter");
const eventCountEl = document.getElementById("eventCount");
const hideNoiseToggle = document.getElementById("hideNoise");
const autoRefreshToggle = document.getElementById("autoRefresh");
const combinedViewToggle = document.getElementById("combinedView");
const themeSelect = document.getElementById("themeSelect");
const prismThemeDark = document.getElementById("prismThemeDark");
const prismThemeLight = document.getElementById("prismThemeLight");

const AUTO_REFRESH_MS = 2500;
const SUBAGENT_TRAJECTORY_REFRESH_MS = 2500;
const BOTTOM_STICKY_PX = 32;
const COMPACT_TURN_CARD_LIMIT = 50;
const COMBINED_RUN_CARD_LIMIT = 3;
const ACTIVE_EVENT_GAP_MS = 10 * 60 * 1000;
const SCROLL_JUMP_LOG_PX = 80;
const MOBILE_SCROLL_REFRESH_PAUSE_MS = AUTO_REFRESH_MS;
const TEXT_SELECTION_REFRESH_PAUSE_MS = AUTO_REFRESH_MS * 2;
const DROPDOWN_REFRESH_PAUSE_MS = 8000;
const SCROLL_DEBUG_PARAM = "scrollDebug";
const SCROLL_DEBUG_STORAGE_KEY = "ralphScrollDebug";
const SCROLL_DEBUG_DEFAULT = false;
const PROGRESS_DOCK_EXTRA_SPACE_PX = 18;
const PROGRESS_BEST_STORAGE_KEY = "ralphProgressBest:v3";
const PROGRESS_BEST_CACHE_LIMIT = 600;
const THEME_STORAGE_KEY = "ralphTheme";
const STATIC_DATA_ROOT = staticDataRootFromUrl();
const ECHARTS_CDN_URL = "https://cdn.jsdelivr.net/npm/echarts@5/dist/echarts.min.js";
const RUN_COMPARISON_REFRESH_MS = 60 * 1000;
let echartsLoadPromise = null;

const API_PRICE_RATES = new Map(Object.entries(globalThis.RALPH_MODEL_PRICE_RATES ?? {}));
const MODEL_PRICING = globalThis.RALPH_MODEL_PRICING;
const ASSIGNMENT_LAYOUT = globalThis.RALPH_ASSIGNMENT_LAYOUT;
const COMMAND_STATUS = globalThis.RALPH_COMMAND_STATUS;
const ENTRY_DEDUPE = globalThis.RALPH_ENTRY_DEDUPE;
const SAFE_MARKDOWN = globalThis.RALPH_SAFE_MARKDOWN;
const TEST_STATUS_SUMMARY = globalThis.RALPH_TEST_STATUS_SUMMARY;
const TEST_PROGRESS_EVIDENCE = globalThis.RALPH_TEST_PROGRESS_EVIDENCE;
const TEST_COMMAND_PROVENANCE = globalThis.RALPH_TEST_COMMAND_PROVENANCE;
const TURN_LIFECYCLE = globalThis.RALPH_TURN_LIFECYCLE;

const API_PRICE_MODEL_ALIASES = [
  [/(\b|-)opus(\b|-)/, "claude-opus-4-8"],
  [/(\b|-)fable(?:[- .]?5[- .]?1)(\b|-)/, "claude-fable-5-1"],
  [/(\b|-)fable(\b|-)/, "claude-fable-5"],
  [/(\b|-)haiku(\b|-)/, "claude-haiku-4-5"],
];

function staticDataRootFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const root = params.get("data")?.trim();
  return root ? root.replace(/\/+$/, "") : "data";
}

function initializeTheme() {
  let theme = "system";
  try {
    theme = window.localStorage.getItem(THEME_STORAGE_KEY) ?? "system";
  } catch (_) {
    // Storage can be unavailable in privacy modes; system preference remains usable.
  }
  applyTheme(theme);
  themeSelect?.addEventListener("change", () => {
    applyTheme(themeSelect.value);
    scheduleThemeChartRefresh();
  });
  window.matchMedia?.("(prefers-color-scheme: light)")?.addEventListener?.("change", () => {
    if ((themeSelect?.value ?? "system") === "system") {
      applyPrismTheme("system");
      scheduleThemeChartRefresh();
    }
  });
}

function applyTheme(value) {
  const theme = ["dark", "light"].includes(value) ? value : "system";
  if (theme === "system") {
    delete document.documentElement.dataset.theme;
  } else {
    document.documentElement.dataset.theme = theme;
  }
  if (themeSelect) themeSelect.value = theme;
  applyPrismTheme(theme);
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
  } catch (_) {
    // Applying the theme does not depend on persistence succeeding.
  }
}

function applyPrismTheme(theme) {
  const light = theme === "light" ||
    (theme === "system" && window.matchMedia?.("(prefers-color-scheme: light)")?.matches);
  if (prismThemeDark) prismThemeDark.disabled = Boolean(light);
  if (prismThemeLight) prismThemeLight.disabled = !light;
}

function scheduleThemeChartRefresh() {
  window.requestAnimationFrame(() => {
    if (isCombinedView()) {
      hydrateCombinedProgressCharts();
      const cached = state.combinedComparison;
      if (cached?.data) {
        delete runComparisonCard.dataset.renderKey;
        renderCombinedComparisonPanel(cached)
          .catch((error) => console.error("theme chart refresh failed", error));
      }
      return;
    }
    if (isRunsPage() && !isCombinedView() && state.events.length) {
      renderProgressDock(buildSummary(state.events, state.shapeUsage, selectedRunMeta()));
    }
    if (currentViewerMode() === "compare") {
      renderComparisonView().catch((error) => console.error("theme chart refresh failed", error));
      return;
    }
    const run = state.runs.find((candidate) => candidate.id === state.selectedRun);
    const cached = run ? state.runComparisons.get(run.id) : null;
    if (!run || !cached?.data || !runComparisonCard || !runComparisonEl || runComparisonCard.hidden) return;
    delete runComparisonCard.dataset.renderKey;
    renderRunComparisonPanel(run, cached.data, cached.loadedAt)
      .catch((error) => console.error("theme chart refresh failed", error));
  });
}

const state = {
  runs: [],
  selectedRun: null,
  currentRun: null,
  shapeUsage: null,
  codexDetail: null,
  events: [],
  combinedRuns: [],
  combinedComparison: null,
  combinedComparisonThrough: null,
  raw: [],
  staticMode: false,
  staticManifest: null,
  staticRunSummaries: new Map(),
  staticRunDocs: new Map(),
  staticComparison: null,
  runComparisons: new Map(),
  runComparisonThrough: new Map(),
  comparisonRunVisibility: new Map(),
  subagentTrajectories: new Map(),
  runComparisonRequestId: 0,
  loadRequestId: 0,
  compareThrough: null,
  comparisonRequestId: 0,
  comparisonLayout: "capabilities",
  selectedDocName: null,
  autoRefreshTimer: null,
  openTurnReloadTimer: null,
  refreshInFlight: false,
  openEntryKeys: new Set(),
  fullCardTurns: new Set(),
  expandedUsageTurns: new Set(),
  dockUsageExpanded: false,
  userScrollVersion: 0,
  latestLayoutScrollSnapshot: null,
  stickToBottomAfterLayout: false,
  followLiveTail: false,
  liveTailDetached: false,
  lastTouchY: null,
  preferScrollTopAfterLayout: false,
  progressDockSpacePx: 0,
  scrollDebugEnabled: initialScrollDebugEnabled(),
  scrollDebugPageId: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
  scrollDebugSeq: 0,
  progressBestCache: loadProgressBestCache(),
  appVersion: null,
  lastObservedScrollTop: null,
  lastUserScrollAt: 0,
  mobileScrollPauseUntil: 0,
  interactionRefreshPauseUntil: 0,
  lastProgrammaticScrollAt: 0,
  lastProgrammaticScrollReason: null,
};

let progressDockSpaceFrame = 0;

// Noise event types that clutter the view
const NOISE_TYPES = new Set([
  "thread.started", "turn.started", "turn.completed", "turn.failed",
  "item.started", "error", "codex.session.token_count", "codex.task_complete",
  "codex.thread_goal_updated", "ralph.test-status",
  "ralph.agent-progress", "ralph.turn-restart",
  // Gemini streaming noise
  "content", "finished", "model_info", "tool_call_response",
]);

const SCROLL_KEYS = new Set([
  "ArrowDown", "ArrowUp", "End", "Home", "PageDown", "PageUp", " ",
]);

function fmt(time) {
  return time
    ? new Date(time).toLocaleString([], {
        month: "short", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
      })
    : "n/a";
}

function fmtShort(time) {
  return time
    ? new Date(time).toLocaleString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })
    : "";
}

function initialScrollDebugEnabled() {
  const params = new URLSearchParams(window.location.search);
  if (params.get(SCROLL_DEBUG_PARAM) === "1") {
    try {
      window.localStorage.setItem(SCROLL_DEBUG_STORAGE_KEY, "1");
    } catch (_) {}
    return true;
  }
  if (params.get(SCROLL_DEBUG_PARAM) === "0") {
    try {
      window.localStorage.removeItem(SCROLL_DEBUG_STORAGE_KEY);
    } catch (_) {}
    return false;
  }
  try {
    return window.localStorage.getItem(SCROLL_DEBUG_STORAGE_KEY) === "1" || SCROLL_DEBUG_DEFAULT;
  } catch (_) {
    return SCROLL_DEBUG_DEFAULT;
  }
}

function formatBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let amount = bytes / 1024;
  let unit = units[0];
  for (let i = 1; i < units.length && amount >= 1024; i += 1) {
    amount /= 1024;
    unit = units[i];
  }
  return `${amount >= 10 ? amount.toFixed(0) : amount.toFixed(1)} ${unit}`;
}

function cleanText(text) {
  return textValue(text).trim();
}

function textValue(value) {
  if (value == null) {
    return "";
  }
  if (typeof value === "string") {
    return structuredTextStringValue(value);
  }
  if (Array.isArray(value)) {
    return joinTextParts(value.map((entry) => textValue(entry)));
  }
  if (typeof value === "object") {
    if (isCodexCommandOutputChunk(value)) {
      return value.output;
    }
    if (value.status === "fulfilled" && isCodexCommandOutputPayload(value.value)) {
      return textValue(value.value);
    }
    if (typeof value.text === "string") {
      return value.text;
    }
    if (typeof value.output === "string") {
      return value.output;
    }
    try {
      return JSON.stringify(value);
    } catch (_) {
      return String(value);
    }
  }
  return String(value);
}

function commandOutputText(value) {
  const chunks = codexCommandOutputChunks(value);
  if (chunks.length > 0) {
    return joinTextParts(chunks.map((chunk) => chunk.output));
  }
  return stripCommandOutputTransport(textValue(value));
}

function bareCommandOutputSessionId(value) {
  if (value == null) {
    return null;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      const sessionId = bareCommandOutputSessionId(entry);
      if (sessionId != null) {
        return sessionId;
      }
    }
    return null;
  }
  if (typeof value === "object") {
    if (value.session_id != null && value.session_id !== "") {
      return String(value.session_id);
    }
    return bareCommandOutputSessionId(value.text ?? value.output ?? null);
  }
  const text = String(value).trim();
  if (!text) {
    return null;
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed?.session_id != null && parsed.session_id !== "") {
      return String(parsed.session_id);
    }
  } catch (_) {
    // Fall through to the transport-envelope form.
  }
  const match = text.match(
    /(?:^|\n)\s*(?:\{\s*"session_id"\s*:\s*"?([A-Za-z0-9._-]+)"?\s*\}|SESSION_ID=([A-Za-z0-9._-]+))\s*$/,
  );
  return match ? match[1] ?? match[2] : null;
}

function stripCommandOutputTransport(value) {
  return String(value ?? "")
    .replace(/^Script completed\r?\nWall time [^\r\n]*\r?\nOutput:\r?\n/, "")
    .replace(/^Script running with cell ID\s+[^\r\n]+\r?\n?/, "")
    .replace(
      /(?:^|\n)\s*(?:\{\s*"session_id"\s*:\s*"?[A-Za-z0-9._-]+"?\s*\}|SESSION_ID=[A-Za-z0-9._-]+)\s*$/m,
      "",
    )
    .replace(/(?:^|\n)\s*EXIT_CODE=(?:undefined|null)\s*$/m, "")
    .trim();
}

function structuredTextStringValue(value) {
  const envelope = codexCommandOutputEnvelopeText(value);
  if (envelope != null) {
    return envelope;
  }
  const trimmed = value.trim();
  if (!trimmed || (trimmed[0] !== "[" && trimmed[0] !== "{")) {
    return value;
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (_) {
    return value;
  }
  return isStructuredTextPayload(parsed) || isCodexCommandOutputPayload(parsed)
    ? textValue(parsed)
    : value;
}

function codexCommandOutputEnvelopeText(value) {
  const text = String(value ?? "");
  const match = text.match(/^([\s\S]*?\bOutput:\r?\n)(\{[\s\S]*\})\s*$/);
  if (!match) {
    return null;
  }
  const chunk = parseCodexCommandOutputChunk(match[2]);
  return chunk ? `${match[1]}${chunk.output}` : null;
}

function codexCommandOutputChunks(value) {
  const chunks = [];
  collectCodexCommandOutputChunks(value, chunks);
  if (chunks.length === 0) {
    const labeled = parseLabeledCodexCommandOutputChunks(rawTextValue(value));
    if (labeled.length > 0) {
      chunks.push(...labeled);
    }
  }
  return chunks;
}

function collectCodexCommandOutputChunks(value, chunks) {
  if (value == null) {
    return;
  }
  if (typeof value === "string") {
    const direct = parseCodexCommandOutputChunk(value);
    if (direct) {
      chunks.push(direct);
      return;
    }
    // text() can serialize an array or a Promise.allSettled result wrapper.
    // Decode only recognized command payloads, not arbitrary program JSON.
    try {
      const parsed = JSON.parse(stripCodexOutputTruncationNotice(value).trim());
      if (isCodexCommandOutputPayload(parsed)) {
        collectCodexCommandOutputChunks(parsed, chunks);
        return;
      }
    } catch (_) {}
    const labeled = parseLabeledCodexCommandOutputChunks(value);
    if (labeled.length > 0) {
      chunks.push(...labeled);
      return;
    }
    const envelope = String(value).match(/\bOutput:\s*(\{[\s\S]*\})\s*$/);
    const nested = envelope ? parseCodexCommandOutputChunk(envelope[1]) : null;
    if (nested) {
      chunks.push(nested);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectCodexCommandOutputChunks(entry, chunks);
    }
    return;
  }
  if (typeof value === "object") {
    if (isCodexCommandOutputChunk(value)) {
      chunks.push(value);
      return;
    }
    if (value.status === "fulfilled" && isCodexCommandOutputPayload(value.value)) {
      collectCodexCommandOutputChunks(value.value, chunks);
      return;
    }
    if (typeof value.text === "string") {
      collectCodexCommandOutputChunks(value.text, chunks);
    }
    if (typeof value.output === "string") {
      collectCodexCommandOutputChunks(value.output, chunks);
    }
  }
}

function parseLabeledCodexCommandOutputChunks(value) {
  const outputs = parseLabeledCommandOutputs(value);
  const chunks = [];
  for (const output of outputs) {
    const chunk = parseCodexCommandOutputChunk(output.output);
    if (!chunk) {
      return [];
    }
    chunks.push(chunk);
  }
  return chunks;
}

function codexLabeledCommandOutputs(value) {
  return parseLabeledCommandOutputs(rawTextValue(value));
}

function parseLabeledCommandOutputs(value) {
  const text = String(value ?? "");
  const marker = /^---\s+(?:result\s+)?(\d+)(?:\s+(.*?))?\s+---\s*$/gim;
  const matches = [...text.matchAll(marker)];
  if (matches.length <= 1) {
    return [];
  }
  const firstLabel = Number.parseInt(matches[0][1], 10);
  if (firstLabel !== 0 && firstLabel !== 1) {
    return [];
  }
  const outputs = [];
  for (let index = 0; index < matches.length; index += 1) {
    if (Number.parseInt(matches[index][1], 10) !== firstLabel + index) {
      return [];
    }
    const start = matches[index].index + matches[index][0].length;
    const end = matches[index + 1]?.index ?? text.length;
    const suffixExitCode = String(matches[index][2] ?? "").match(/\bexit=(-?\d+)\b/i);
    outputs.push({
      output: text.slice(start, end).replace(/^\r?\n/, "").replace(/\r?\n$/, ""),
      exit_code: suffixExitCode ? Number.parseInt(suffixExitCode[1], 10) : null,
    });
  }
  return outputs;
}

function rawTextValue(value) {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return joinTextParts(value.map((entry) => rawTextValue(entry)));
  if (typeof value === "object") {
    if (typeof value.text === "string") return value.text;
    if (typeof value.output === "string") return value.output;
  }
  return String(value);
}

function parseCodexCommandOutputChunk(value) {
  const trimmed = stripCodexOutputTruncationNotice(value).trim();
  if (!trimmed || trimmed[0] !== "{") {
    return null;
  }
  try {
    const parsed = JSON.parse(trimmed);
    return isCodexCommandOutputChunk(parsed) ? parsed : null;
  } catch (_) {
    return null;
  }
}

function stripCodexOutputTruncationNotice(value) {
  return String(value ?? "").replace(
    /^Warning: truncated output \(original token count: \d+\)\r?\nTotal output lines: \d+\r?\n\r?\n(?=\{)/,
    "",
  );
}

function isCodexCommandOutputChunk(value) {
  return Boolean(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      typeof value.output === "string" &&
      (typeof value.chunk_id === "string" ||
        Object.prototype.hasOwnProperty.call(value, "wall_time_seconds") ||
        Object.prototype.hasOwnProperty.call(value, "session_id") ||
        Object.prototype.hasOwnProperty.call(value, "exit_code") ||
        Object.prototype.hasOwnProperty.call(value, "original_token_count")),
  );
}

function isCodexCommandOutputPayload(value) {
  if (isCodexCommandOutputChunk(value)) return true;
  if (Array.isArray(value)) {
    return value.length > 0 && value.every(isCodexCommandOutputPayload);
  }
  return value?.status === "fulfilled" && isCodexCommandOutputPayload(value.value);
}

function isStructuredTextPayload(value) {
  if (Array.isArray(value)) {
    return value.length > 0 && value.every(isStructuredTextPayload);
  }
  const type = typeof value?.type === "string" ? value.type : "";
  return Boolean(
    value &&
      typeof value === "object" &&
      (type === "input_text" || type === "output_text") &&
      (typeof value.text === "string" || typeof value.output === "string"),
  );
}

function joinTextParts(parts) {
  const filtered = parts.filter((part) => part !== "");
  let result = "";
  for (const part of filtered) {
    if (result && !/[\r\n]$/.test(result) && !/^[\r\n]/.test(part)) {
      result += "\n";
    }
    result += part;
  }
  return result;
}

function unwrapCommand(command) {
  const text = cleanText(command);
  const prefix = "/bin/bash -lc ";
  const wrapped = text.startsWith(prefix) ? text.slice(prefix.length).trim() : text;
  if (wrapped.length >= 2) {
    const first = wrapped[0], last = wrapped[wrapped.length - 1];
    if ((first === "'" && last === "'") || (first === '"' && last === '"'))
      return wrapped.slice(1, -1);
  }
  const toolCommands = extractToolExecCommandsFromSource(wrapped);
  if (toolCommands.length === 1) {
    return toolCommands[0];
  }
  return wrapped;
}

function extractToolExecCommandsFromSource(source) {
  const text = String(source ?? "");
  const commands = extractMappedToolExecCommandsFromSource(text);
  const regex = /(?:\bcmd\b|["']cmd["'])\s*:\s*(["'`])((?:\\[\s\S]|(?!\1)[\s\S])*?)\1/g;
  let match;
  while ((match = regex.exec(text)) !== null) {
    commands.push({ index: match.index, command: decodeToolString(match[2]) });
  }
  return commands
    .sort((left, right) => left.index - right.index)
    .map((entry) => entry.command);
}

function extractMappedToolExecCommandsFromSource(source) {
  const text = String(source ?? "");
  const entries = [];
  const mapRegex = /\b([A-Za-z_$][\w$]*)\.map\(\s*([A-Za-z_$][\w$]*)\s*=>\s*tools\.exec_command\s*\(\s*\{([\s\S]*?)\}\s*\)\s*\)/g;
  let mapMatch;
  while ((mapMatch = mapRegex.exec(text)) !== null) {
    const [, arrayName, parameterName, properties] = mapMatch;
    const escapedParameter = escapeRegExp(parameterName);
    const usesParameter = new RegExp(
      `(?:\\bcmd\\b|["']cmd["'])\\s*:\\s*${escapedParameter}\\b`,
    ).test(properties) || (
      parameterName === "cmd" && /(?:^|,)\s*cmd\s*(?=,|$)/.test(properties)
    );
    if (!usesParameter) continue;
    const initializer = findJsArrayInitializer(text, arrayName, mapMatch.index);
    if (!initializer) continue;
    const literalRegex = /(["'`])((?:\\[\s\S]|(?!\1)[\s\S])*?)\1/g;
    let literalMatch;
    while ((literalMatch = literalRegex.exec(initializer.body)) !== null) {
      entries.push({
        index: initializer.start + literalMatch.index,
        command: decodeToolString(literalMatch[2]),
      });
    }
  }
  return entries;
}

function findJsArrayInitializer(text, variableName, beforeIndex) {
  const declaration = new RegExp(
    `\\b(?:const|let|var)\\s+${escapeRegExp(variableName)}\\s*=\\s*\\[`,
    "g",
  );
  let match;
  let latest = null;
  while ((match = declaration.exec(text)) !== null && match.index < beforeIndex) {
    latest = match;
  }
  if (!latest) return null;
  const open = latest.index + latest[0].lastIndexOf("[");
  let quote = null;
  let escaped = false;
  let depth = 1;
  for (let index = open + 1; index < text.length; index += 1) {
    const character = text[index];
    if (quote) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === quote) quote = null;
      continue;
    }
    if (character === "\"" || character === "'" || character === "`") quote = character;
    else if (character === "[") depth += 1;
    else if (character === "]") {
      depth -= 1;
      if (depth === 0) return { body: text.slice(open + 1, index), start: open + 1 };
    }
  }
  return null;
}

function escapeRegExp(value) {
  return String(value ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function decodeToolString(value) {
  return String(value ?? "")
    .replace(/\\u\{([0-9a-fA-F]+)\}/g, (_, code) => String.fromCodePoint(Number.parseInt(code, 16)))
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, code) => String.fromCharCode(Number.parseInt(code, 16)))
    .replace(/\\x([0-9a-fA-F]{2})/g, (_, code) => String.fromCharCode(Number.parseInt(code, 16)))
    .replace(/\\([\s\S])/g, (_, escaped) => {
      if (escaped === "n") return "\n";
      if (escaped === "r") return "\r";
      if (escaped === "t") return "\t";
      return escaped;
    });
}

function commandToolSource(item) {
  return String(item?.raw?.input ?? item?.command ?? "");
}

function isWriteStdinCommandItem(item) {
  return item?.type === "command_execution" &&
    !/\btools\.exec_command\s*\(/.test(commandToolSource(item)) &&
    (/\btools\.write_stdin\s*\(/.test(commandToolSource(item)) ||
      /^write_stdin\b/.test(String(item?.command ?? "")));
}

function commandSessionLoadKey(item) {
  if (!isWriteStdinCommandItem(item)) {
    return null;
  }
  const match = commandToolSource(item).match(/\bload\s*\(\s*(["'])([^"']+)\1\s*\)/);
  return match ? match[2] : null;
}

function commandSessionStoreKey(item) {
  const match = commandToolSource(item).match(
    /\bstore\s*\(\s*(["'])([^"']+)\1\s*,\s*[^\n)]*?\.session_id\b/,
  );
  return match ? match[2] : null;
}

function asyncOutputIds(output) {
  const ids = new Set();
  for (const chunk of codexCommandOutputChunks(output)) {
    if (chunk.session_id != null && chunk.session_id !== "") {
      ids.add(String(chunk.session_id));
    }
  }
  const bareSessionId = bareCommandOutputSessionId(output);
  if (bareSessionId != null) {
    ids.add(String(bareSessionId));
  }
  for (const match of cleanText(output).matchAll(/Script running with cell ID\s+([A-Za-z0-9._-]+)/g)) {
    ids.add(match[1]);
  }
  return [...ids];
}

function asyncItemIds(item) {
  const ids = new Set(asyncOutputIds(item?.aggregated_output));
  if (item?.session_id != null && item.session_id !== "") {
    ids.add(String(item.session_id));
  }
  return [...ids];
}

function isAsyncTransportFailure(output) {
  return /Script error:\s*(?:\r?\n)?exec cell\s+\S+\s+not found/i.test(cleanText(output));
}

function asyncRecordMapKey(record, value) {
  return [
    record?.threadId ?? "",
    displayTurnForRecord(record) ?? "",
    String(value ?? ""),
  ].join("\u0000");
}

function collapseMirroredCodexItems(records) {
  const richStreams = new Set();
  for (const record of records ?? []) {
    if (isNativeCodexStdoutItem(record)) continue;
    const key = mirroredCodexItemStreamKey(record);
    if (key) richStreams.add(key);
  }
  if (richStreams.size === 0) return records ?? [];

  return (records ?? []).filter((record) => {
    if (!isNativeCodexStdoutItem(record)) return true;
    const key = mirroredCodexItemStreamKey(record);
    return !key || !richStreams.has(key);
  });
}

function isNativeCodexStdoutItem(record) {
  return /^item_\d+$/.test(String(record?.event?.item?.id ?? ""));
}

function mirroredCodexItemStreamKey(record) {
  const item = record?.event?.item;
  if (!item || !record?.eventType?.startsWith?.("item.")) return null;
  if (!["agent_message", "command_execution", "file_change", "reasoning"].includes(item.type)) {
    return null;
  }
  return [record.threadId ?? "", record.turnNumber ?? "", item.type].join("\u0000");
}

function waitCommandCellId(command) {
  const text = unwrapCommand(command);
  if ((text.match(/^command \d+:/gm) ?? []).length > 1) {
    return null;
  }
  const continuedMatch = text.match(/\(continued session ([^)]+)\)\s*$/);
  if (continuedMatch) {
    return continuedMatch[1];
  }
  const writeStdinMatch = text.match(/\btools\.write_stdin\s*\(\s*\{[\s\S]*?(?:\bsession_id\b|["']session_id["'])\s*:\s*(?:"([^"]*)"|'([^']*)'|([0-9]+))/);
  if (writeStdinMatch) {
    return writeStdinMatch[1] ?? writeStdinMatch[2] ?? writeStdinMatch[3] ?? null;
  }
  const normalizedWriteStdinMatch = text.match(/^write_stdin session ([^\s]+)(?:\s|$)/);
  if (normalizedWriteStdinMatch) {
    return normalizedWriteStdinMatch[1];
  }
  const match = text.match(/^wait\s+(\{.*\})$/s);
  if (!match) {
    return null;
  }
  try {
    const parsed = JSON.parse(match[1]);
    return parsed?.cell_id != null ? String(parsed.cell_id) : null;
  } catch (_) {
    const fallback = text.match(/"cell_id"\s*:\s*"([^"]+)"/);
    return fallback ? fallback[1] : null;
  }
}

function isWaitCommandItem(item) {
  return item?.type === "command_execution" && waitCommandCellId(item.command) != null;
}

function isApplyPatchCommand(command) {
  return unwrapCommand(command).trim() === "apply_patch";
}

function asyncCellIdFromOutput(output) {
  const chunkSessionId = codexCommandOutputChunks(output)
    .map((chunk) => chunk.session_id)
    .find((sessionId) => sessionId != null && sessionId !== "");
  if (chunkSessionId != null) {
    return String(chunkSessionId);
  }
  const bareSessionId = bareCommandOutputSessionId(output);
  if (bareSessionId != null) {
    return bareSessionId;
  }
  const match = cleanText(output).match(/Script running with cell ID\s+([A-Za-z0-9._-]+)/);
  return match ? match[1] : null;
}

function asyncOutputCompleted(output) {
  const chunks = codexCommandOutputChunks(output);
  if (chunks.length > 0) {
    return chunks.some((chunk) => Number.isFinite(chunk.exit_code));
  }
  return /^Script completed\b/m.test(cleanText(output));
}

function asyncOutputStillRunning(output) {
  const chunks = codexCommandOutputChunks(output);
  if (chunks.length > 0) {
    return chunks.some((chunk) => chunk.session_id != null && chunk.session_id !== "") &&
      !chunks.some((chunk) => Number.isFinite(chunk.exit_code));
  }
  if (bareCommandOutputSessionId(output) != null) {
    return true;
  }
  return /^Script running with cell ID\b/m.test(cleanText(output));
}

function truncate(text, max = 120) {
  if (!text || text.length <= max) return text;
  return text.slice(0, max) + "...";
}

function inlineSummary(text, max = 120) {
  return truncate(String(text ?? "").replace(/\s+/g, " ").trim(), max);
}

function buildSummary(events, shapeUsage = null, run = null) {
  const turnSet = new Set();
  for (const r of events) {
    const turn = displayTurnForRecord(r);
    if (Number.isInteger(turn)) turnSet.add(turn);
  }
  const first = events.at(0)?.recordedAt ?? null;
  const last = events.at(-1)?.recordedAt ?? null;
  const priceModel = inferPriceModel(run);

  const typeCounts = new Map();
  for (const r of events) {
    const t = r.eventType ?? "unknown";
    typeCounts.set(t, (typeCounts.get(t) ?? 0) + 1);
  }

  const testProgress = applyProgressBestCache(buildAgentTestProgressState(events), run);
  const normalizedShapeUsage = normalizeShapeUsage(shapeUsage);
  const subagentEstimateModel = buildSubagentEstimateModel(events);

  return {
    threadId: events.at(0)?.threadId ?? "n/a",
    events: events.length,
    turns: turnSet.size,
    first, last,
    activeDurationMs: activeEventDurationMs(events),
    tokenUsage: latestCumulativeUsage(events, priceModel),
    shapeUsage: normalizedShapeUsage,
    priceModel,
    latestTurn: latestTurnOverview(events, priceModel, normalizedShapeUsage, run),
    latestPhaseStatus: latestPhaseStatus(events),
    testProgress,
    sourceProgressHistory: run?.sourceProgressHistory ?? [],
    latestTestStatus: latestTestStatus(events),
    subagents: buildSubagentStats(events, subagentEstimateModel),
    typeStats: [...typeCounts.entries()].sort((a, b) => b[1] - a[1]),
  };
}

function latestTurnOverview(events, priceModel, shapeUsage = null, run = null) {
  const turn = latestNumericTurn(events);
  if (turn == null) {
    return null;
  }
  const durationMap = buildTurnDurationMap(events);
  const activeStartMs = activeCurrentRunTurnStartMs(run, turn, events);
  const duration = durationText(bestTurnDurationSpan(shapeUsage, turn, durationMap, {
    activeCurrentTurn: isActiveCurrentRunTurn(run, turn, events),
    activeStartMs,
    limitWaits: activeCurrentTurnLimitWaits(events, turn, activeStartMs),
  }));
  const usage = bestTurnUsage(shapeUsage, turn, buildUsageMap(events, priceModel).get(turn));
  const cost = usage ? costEstimateText(usage, priceModel) : "n/a";
  return { turn, duration, cost };
}

function bestTurnDurationSpan(shapeUsage, turn, durationMap, options = {}) {
  const cached = shapeUsageTurnDuration(shapeUsage, turn);
  const live = durationMap?.get(turn) ?? null;
  let best = null;
  if (!cached) {
    best = live;
  } else {
    best = cached;
  }
  return options.activeCurrentTurn ? activeCurrentTurnDurationSpan(best, cached, live, options) : best;
}

function activeCurrentTurnDurationSpan(best, cached, live, options = {}) {
  const candidates = [best, cached, live].filter(Boolean);
  if (!candidates.length) {
    return best;
  }
  if (options.activeStartMs == null) {
    return best;
  }
  const activeStartMs = Number(options.activeStartMs);
  if (!Number.isFinite(activeStartMs) || activeStartMs <= 0) {
    return best;
  }
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const first = activeStartMs;
  const lastValues = candidates
    .map((entry) => Number(entry.last))
    .filter(Number.isFinite);
  const last = Math.max(nowMs, ...lastValues, first);
  const elapsedMs = subtractLimitWaitOverlap(last - first, first, last, options.limitWaits);
  return {
    ...(best ?? {}),
    first,
    last,
    durationMs: Math.max(Number(best?.durationMs) || 0, elapsedMs),
  };
}

function activeCurrentTurnLimitWaits(records, turn, activeStartMs) {
  if (!Number.isInteger(turn) || turn <= 0) {
    return [];
  }
  const startFloor = Number.isFinite(activeStartMs) ? activeStartMs : -Infinity;
  const waits = [];
  for (const record of Array.isArray(records) ? records : []) {
    if (displayTurnForRecord(record) !== turn) {
      continue;
    }
    const time = Date.parse(record.recordedAt ?? "");
    if (!Number.isFinite(time) || time < startFloor) {
      continue;
    }
    if (isLimitWaitEvent(record)) {
      const waitMs = Number(record.event?.wait_ms ?? 0);
      if (Number.isFinite(waitMs) && waitMs > 0) {
        waits.push({ startMs: time, durationMs: waitMs });
      }
    } else if (isLimitWaitBypassEvent(record)) {
      clampLimitWaitsAt(waits, time);
    }
  }
  return waits;
}

function isActiveCurrentRunTurn(run, turn, records = []) {
  if (!run?.state?.active || !Number.isInteger(turn) || turn <= 0) {
    return false;
  }
  if (run.state.activeTurn?.status === "failed" || TURN_LIFECYCLE.failedAttemptEndMs(records, turn) != null) return false;
  const completed = Number(run.state.turnsCompleted);
  return Number.isInteger(completed) && turn > completed;
}

function activeCurrentRunTurnStartMs(run, turn, records = []) {
  if (!isActiveCurrentRunTurn(run, turn, records)) {
    return null;
  }
  const latestEventStartMs = latestTurnStartMs(records, turn);
  if (Number.isFinite(latestEventStartMs)) {
    return latestEventStartMs;
  }
  return null;
}

function latestTurnStartMs(records, turn) {
  let latest = null;
  for (const record of Array.isArray(records) ? records : []) {
    if (
      !isTurnAttemptBoundaryRecord(record) ||
      displayTurnForRecord(record) !== turn
    ) {
      continue;
    }
    const time = Date.parse(record.recordedAt ?? "");
    if (Number.isFinite(time) && (latest == null || time > latest)) {
      latest = time;
    }
  }
  return latest;
}

function shapeUsageTurnDuration(shapeUsage, turn) {
  if (!Number.isInteger(turn) || turn <= 0) {
    return null;
  }
  let first = null;
  let last = null;
  let durationMs = 0;
  for (const run of Array.isArray(shapeUsage?.runs) ? shapeUsage.runs : []) {
    for (const entry of Array.isArray(run?.turnDurations) ? run.turnDurations : []) {
      if (Number(entry?.turnNumber) !== turn) {
        continue;
      }
      const entryDurationMs = Number(entry?.durationMs);
      if (!Number.isFinite(entryDurationMs) || entryDurationMs <= 0) {
        continue;
      }
      const entryFirst = entry.firstAt ? Date.parse(entry.firstAt) : null;
      const entryLast = entry.lastAt ? Date.parse(entry.lastAt) : null;
      if (Number.isFinite(entryFirst)) {
        first = first == null ? entryFirst : Math.min(first, entryFirst);
      }
      if (Number.isFinite(entryLast)) {
        last = last == null ? entryLast : Math.max(last, entryLast);
      }
      durationMs += entryDurationMs;
    }
  }
  return durationMs > 0 ? { first, last, durationMs } : null;
}

function bestTurnUsage(shapeUsage, turn, liveUsage = null) {
  const cached = shapeUsageTurnUsage(shapeUsage, turn);
  if (!cached) {
    return liveUsage;
  }
  if (!liveUsage) {
    return cached;
  }
  if (
    normalizeUsage(liveUsage)?.model_usage?.length &&
    usageMagnitude(liveUsage) >= usageMagnitude(cached)
  ) {
    return liveUsage;
  }
  return usageMagnitude(liveUsage) > usageMagnitude(cached) ? liveUsage : cached;
}

function shapeUsageTurnUsage(shapeUsage, turn) {
  if (!Number.isInteger(turn) || turn <= 0) {
    return null;
  }
  let usage = null;
  for (const run of Array.isArray(shapeUsage?.runs) ? shapeUsage.runs : []) {
    for (const entry of Array.isArray(run?.turnUsages) ? run.turnUsages : []) {
      if (Number(entry?.turnNumber) !== turn) {
        continue;
      }
      const normalized = normalizeUsage(entry?.usage);
      if (hasTokenUsage(normalized)) {
        usage = addUsage(usage, normalized);
      }
    }
  }
  return hasTokenUsage(usage) ? usage : null;
}

function usageMagnitude(usage) {
  const normalized = normalizeUsage(usage);
  if (!normalized) {
    return 0;
  }
  return normalized.total_tokens ||
    normalized.input_tokens +
      normalized.cached_input_tokens +
      normalized.output_tokens +
      normalized.reasoning_output_tokens ||
    normalized.cost_usd;
}

function latestNumericTurn(events) {
  let latest = null;
  for (const record of events) {
    const turn = displayTurnForRecord(record);
    if (Number.isInteger(turn) && (latest == null || turn > latest)) {
      latest = turn;
    }
  }
  return latest;
}

function displayTurnForRecord(record) {
  if (Number.isInteger(record?._displayTurn) && record._displayTurn > 0) {
    return record._displayTurn;
  }
  if (Number.isInteger(record.turnNumber) && record.turnNumber > 0) {
    return record.turnNumber;
  }
  return "setup";
}

function annotateDisplayTurns(records) {
  const sorted = [...records].sort((a, b) =>
    String(a.recordedAt ?? "").localeCompare(String(b.recordedAt ?? "")));
  let maxDisplayTurn = 0;
  let maxStartedSourceTurn = 0;
  let active = null;
  let lastChecked = null;

  for (const record of sorted) {
    const sourceTurn = Number.isInteger(record.turnNumber) && record.turnNumber > 0
      ? record.turnNumber
      : null;
    if (!sourceTurn) {
      record._displayTurn = null;
      continue;
    }

    const phaseStatus = record.eventType === "ralph.phase-status"
      ? record.event?.phaseStatus
      : null;
    const action = record.event?.action ?? null;

    if (phaseStatus && action === "turn-start") {
      const replayedSourceTurn = sourceTurn < maxStartedSourceTurn && active?.sourceTurn !== sourceTurn;
      const displayTurn = replayedSourceTurn ? maxDisplayTurn + 1 : sourceTurn;
      maxStartedSourceTurn = Math.max(maxStartedSourceTurn, sourceTurn);
      maxDisplayTurn = Math.max(maxDisplayTurn, displayTurn);
      active = {
        sourceTurn,
        displayTurn,
        phase: phaseStatus.phase ?? null,
        stage: phaseStatus.stage ?? null,
        subset: phaseStatus.subset ?? null,
      };
      lastChecked = null;
      record._displayTurn = displayTurn;
      continue;
    }

    if (phaseStatus && action === "checked" && active && phaseStatusMatchesActive(phaseStatus, active)) {
      record._displayTurn = active.displayTurn;
      lastChecked = {
        displayTurn: active.displayTurn,
        stage: phaseStatus.stage ?? null,
        subset: phaseStatus.subset ?? null,
        recordedAt: record.recordedAt ?? null,
      };
      continue;
    }

    if (record.eventType === "ralph.test-status" && lastChecked) {
      const testStatus = record.event?.testStatus;
      if (testStatusMatchesCheckedTurn(testStatus, lastChecked, record.recordedAt)) {
        record._displayTurn = lastChecked.displayTurn;
        continue;
      }
    }

    if (active && sourceTurn === active.sourceTurn) {
      record._displayTurn = active.displayTurn;
      continue;
    }

    record._displayTurn = sourceTurn;
  }

  return records;
}

function phaseStatusMatchesActive(phaseStatus, active) {
  return (
    phaseStatus?.phase === active.phase &&
    phaseStatus?.stage === active.stage &&
    normalizeOptionalText(phaseStatus?.subset) === normalizeOptionalText(active.subset)
  );
}

function testStatusMatchesCheckedTurn(testStatus, checked, recordedAt) {
  if (!testStatus || testStatus.targetStage !== checked.stage) {
    return false;
  }
  if (normalizeOptionalText(testStatus.targetSubset) !== normalizeOptionalText(checked.subset)) {
    return false;
  }
  const checkedAt = Date.parse(checked.recordedAt ?? "");
  const eventAt = Date.parse(recordedAt ?? "");
  return !Number.isFinite(checkedAt) ||
    !Number.isFinite(eventAt) ||
    Math.abs(eventAt - checkedAt) <= 60_000;
}

function normalizeOptionalText(value) {
  return value == null || value === "" ? "" : String(value);
}

function renderSummary(events) {
  const s = buildSummary(events, state.shapeUsage, selectedRunMeta());
  const chips = s.typeStats.slice(0, 8)
    .map(([type, count]) => `<span class="pill">${type}: ${count}</span>`)
    .join(" ");
  const usage = preferredUsageSummary(s);
  const usageText = usage
    ? usageSummaryText(usage.usage, s.priceModel, {
        durationMs: usage.durationMs,
        totalDurationMs: usage.totalDurationMs,
        includeModel: true,
        includeModelBreakdown: true,
        suffix: usage.suffix,
        costUsd: usage.costUsd,
      })
    : '<span class="muted">n/a</span>';
  const detailText = codexDetailSummaryHtml(state.codexDetail);
  const progressText = latestProgressSummaryHtml(s.testProgress.latest);
  const phaseText = s.latestPhaseStatus
    ? latestPhaseStatusHtml(s.latestPhaseStatus.status)
    : '<span class="muted">n/a</span>';

  summaryEl.innerHTML = `
    <div><strong>thread</strong>${truncate(s.threadId, 24)}</div>
    <div><strong>events</strong>${s.events}</div>
    <div><strong>turns</strong>${s.turns}</div>
    <div><strong>subagents</strong>${subagentStatsText(s.subagents)}</div>
    <div><strong>started</strong>${fmt(s.first)}</div>
    <div><strong>latest</strong>${fmt(s.last)}</div>
    <div><strong>detail</strong>${detailText}</div>
    <div class="summary-wide"><strong>phase</strong>${phaseText}</div>
    <div class="summary-wide"><strong>test progress</strong>${progressText}</div>
    <div class="summary-wide"><strong>usage</strong>${usageText}</div>
    <div style="grid-column:1/-1"><strong>types</strong>${chips || '<span class="muted">none</span>'}</div>
  `;
  renderProgressDock(s);
}

function codexDetailSummaryHtml(detail) {
  if (!detail?.mode) {
    return '<span class="muted">n/a</span>';
  }
  if (detail.mode === "none") {
    return "Ralph only";
  }
  if (detail.mode === "all") {
    return "All detail";
  }
  if (detail.mode === "turns") {
    const turns = Array.isArray(detail.turns) ? detail.turns.join(", ") : "";
    return turns ? `Turns ${escapeHtml(turns)}` : '<span class="muted">No detail turns</span>';
  }
  if (detail.mode === "tail") {
    return `Last ${fmtInt(detail.tailTurns ?? 2)} turns`;
  }
  return escapeHtml(detail.mode);
}

function renderProgressDock(summary) {
  if (!progressDock) {
    return;
  }
  const run = selectedRunMeta();
  const details = runDetailHtml(summary, run, {
    includeName: true,
    metaClass: "dock-meta",
    compact: true,
    expandableUsage: true,
  });
  setProgressDockHtml(details || '<span class="muted">No run</span>');
  hydrateDockProgressChart(
    progressDock,
    summary?.latestPhaseStatus?.status ?? null,
    summary?.testProgress?.latest ?? null,
  );
  const usage = progressDock.querySelector(".dock-usage[aria-expanded]");
  usage?.addEventListener("click", () => {
    state.dockUsageExpanded = !state.dockUsageExpanded;
    usage.setAttribute("aria-expanded", String(state.dockUsageExpanded));
    scheduleProgressDockSpaceUpdate();
  });
  updateProgressDockSpace();
}

function isSourceTranslationRun(run) {
  return run?.progressModel?.kind === "source-files";
}

function sourceTranslationProgress(summary, run) {
  if (!isSourceTranslationRun(run)) return null;
  const model = run.progressModel;
  const byTurn = new Map();
  const history = (summary?.sourceProgressHistory ?? []).filter(point =>
    point.stage === model.stage && point.total === model.total &&
    Number.isInteger(point.turn) && point.turn > 0 && Number.isInteger(point.passed) &&
    point.passed >= 0 && point.passed <= model.total);
  if (history[0]?.action === "turn-start") {
    byTurn.set(history[0].turn - 1, { turn: history[0].turn - 1, passed: history[0].passed });
  }
  for (const point of history) byTurn.set(point.turn, { turn: point.turn, passed: point.passed });
  for (const progress of summary?.testProgress?.byTurn?.values?.() ?? []) {
    if (progress.stage !== model.stage || progress.current?.total !== model.total ||
        !Number.isInteger(progress.turn) || !Number.isInteger(progress.current.passed) ||
        progress.current.passed < 0 || progress.current.passed > model.total) continue;
    byTurn.set(progress.turn, { turn: progress.turn, passed: progress.current.passed });
  }
  const points = [...byTurn.values()].sort((a, b) => a.turn - b.turn);
  const latest = points.at(-1);
  return { total: model.total, current: latest?.passed ?? null, points,
    phase: summary?.latestPhaseStatus?.status?.stage === model.stage ? "Source translation" :
      summary?.latestPhaseStatus?.status?.stage ? "Bootstrap proof" : "Source translation" };
}

function sourceTranslationChartHtml(summary, run) {
  const progress = sourceTranslationProgress(summary, run);
  if (!progress) return "";
  const { points, total, current } = progress;
  const firstTurn = points[0]?.turn ?? 0;
  const lastTurn = Math.max(firstTurn + 1, points.at(-1)?.turn ?? 1);
  const x = turn => 35 + (turn - firstTurn) / (lastTurn - firstTurn) * 310;
  const peak = Math.max(0, ...points.map(point => point.passed));
  const scaleMax = Math.min(total, Math.max(10, Math.ceil(peak / 10) * 10));
  const y = passed => 108 - Math.max(0, Math.min(scaleMax, passed)) / scaleMax * 86;
  const line = points.map(point => `${x(point.turn).toFixed(2)},${y(point.passed).toFixed(2)}`).join(" ");
  const chart = points.length ? `<svg viewBox="0 0 365 140" role="img"
      aria-label="Reviewed source files by turn: ${current} of ${total}">
      <path class="source-chart-axis" d="M35 20V108H345"/>
      <text x="30" y="25" text-anchor="end">${scaleMax}</text>
      <text x="30" y="111" text-anchor="end">0</text>
      <text x="35" y="128">${firstTurn === 0 ? "start" : `turn ${firstTurn}`}</text>
      <text x="345" y="128" text-anchor="end">turn ${points.at(-1).turn}</text>
      <polyline class="source-chart-line" points="${line}"/>
      ${points.map(point => `<circle class="source-chart-point" cx="${x(point.turn).toFixed(2)}"
        cy="${y(point.passed).toFixed(2)}" r="2"><title>${point.turn === 0 ? "Start" : `Turn ${point.turn}`}: ${point.passed}/${total} files</title></circle>`).join("")}
    </svg>` : '<p class="muted">Waiting for the first source inventory check.</p>';
  return `<div class="source-translation-panel">
    <div class="source-translation-heading"><strong>${escapeHtml(progress.phase)}</strong>
      <span>${current == null ? "—" : fmtInt(current)}/${fmtInt(total)} reviewed files</span></div>
    ${chart}<p class="muted">Whole-file completion; functional parity and bootstrap are checked separately.</p>
  </div>`;
}

function runDetailHtml(summary, run, options = {}) {
  const originalProgress = summary?.testProgress?.latest ?? null;
  const sourceRun = isSourceTranslationRun(run);
  const progress = originalProgress && sourceRun ? { ...originalProgress,
    displayContext: originalProgress.stage === run.progressModel.stage ? "Source translation" : "Bootstrap proof" } : originalProgress;
  const testStatus = summary?.latestTestStatus?.status ?? null;
  const phaseStatus = summary?.latestPhaseStatus?.status ?? null;
  const latestTurn = summary?.latestTurn ?? null;
  const usage = preferredUsageSummary(summary);
  const latest = summary?.last ? fmtShort(summary.last) : "";
  const nameHtml = options.includeName
    ? `<strong>${escapeHtml(run?.label ?? state.selectedRun ?? "No run")}</strong>${runRepositoryLinkHtml(run)}`
    : "";
  if (options.compact) {
    const progressModel = TEST_STATUS_SUMMARY?.buildTurnProgressModel(progress);
    const progressText = dockPhaseProgressText(phaseStatus, progress);
    const progressHtml = progressModel
      ? dockProgressBarHtml(phaseStatus, progress, progressModel)
      : progressText
        ? `<span class="dock-main${progress?.status === "pass" ? " dock-main-pass" : ""}">${escapeHtml(progressText)}</span>`
        : '<span class="muted">test progress n/a</span>';
    const priorFailures = turnPriorFailureSummary(
      phaseStatus,
      testStatus,
      summary?.testProgress?.testStatusesByTurn?.get(progress?.turn),
      progress,
    );
    const priorFailureHtml = priorFailures.total > 0
      ? `<span class="dock-prior-failures" title="${escapeHtml(priorFailureTitle(priorFailures))}">${fmtInt(priorFailures.total)} prior failure${priorFailures.total === 1 ? "" : "s"}</span>`
      : "";
    const turnHtml = latestTurn
      ? `<span class="dock-turn">${escapeHtml(dockTurnText(latestTurn))}</span>`
      : "";
    const usageHtml = usage
      ? dockUsageHtml(usage, summary.priceModel, options.expandableUsage)
      : "";
    const metaClass = options.metaClass ?? "dock-meta";
    const updatedHtml = latest ? `<span class="${escapeHtml(metaClass)}">updated ${escapeHtml(latest)}</span>` : "";
    return `${nameHtml}${turnHtml}${progressHtml}${priorFailureHtml}${usageHtml}${updatedHtml}`;
  }
  const phaseHtml = phaseStatus
    ? `<span class="dock-phase${phaseStatus.allRequiredPassed ? " dock-phase-pass" : ""}">${escapeHtml(sourceRun ? `${phaseStatus.phase} / ${progress?.displayContext ?? 'Source translation'}` : phaseStatusText(phaseStatus))}</span>`
    : '<span class="muted">phase n/a</span>';
  const progressHtml = progress
    ? `<span class="dock-main">${escapeHtml(sourceRun ? `${progress.displayContext}: ${progressRatioText(progress.current)}` : dockProgressText(progress))}</span>`
    : '<span class="muted">test progress n/a</span>';
  const testHtml = sourceRun ? "" : testStatus
    ? `<span class="dock-tests${testStatus.allTestsPassed ? " dock-tests-pass" : ""}">${escapeHtml(testStatusText(testStatus, { progress }))}</span>`
    : '<span class="muted">tests n/a</span>';
  const turnHtml = latestTurn
    ? `<span class="dock-turn">${escapeHtml(dockTurnText(latestTurn))}</span>`
    : "";
  const usageHtml = usage
    ? `<span class="dock-usage">${escapeHtml(dockUsageText(usage, summary.priceModel))}</span>`
    : "";
  const metaClass = options.metaClass ?? "dock-meta";
  const updatedHtml = latest ? `<span class="${escapeHtml(metaClass)}">updated ${escapeHtml(latest)}</span>` : "";
  return `
    ${nameHtml}
    ${turnHtml}
    ${usageHtml}
    ${phaseHtml}
    ${progressHtml}
    ${testHtml}
    ${updatedHtml}
  `;
}

function dockProgressBarHtml(phase, progress, model) {
  const context = [phase?.phase, progress?.displayContext || phaseTargetText(phase) || progress?.stage]
    .filter(Boolean)
    .join(" / ");
  const ariaLabel = dockProgressAriaLabel(context, model, progress);
  const fallback = model.rows.map((row) => `
    <div class="dock-progress-fallback-row" aria-hidden="true">
      ${row.segments.map((segment) => `
        <span class="dock-progress-fallback-segment dock-progress-${escapeHtml(segment.key)}"
          style="flex-grow:${segment.value}"
          title="${escapeHtml(`${row.label} ${segment.label}: ${segment.value}`)}">
          <span>${escapeHtml(segment.text)}</span>
        </span>
      `).join("")}
    </div>
  `).join("");
  const singleRowClass = model.rows.length === 1 ? " dock-progress-single-row" : "";
  return `
    <div class="dock-progress-block${model.current === model.total ? " dock-progress-pass" : ""}">
      <span class="dock-progress-context">${escapeHtml(context || "test progress")}</span>
      <div class="dock-progress-meter">
        <div class="dock-progress-echart${singleRowClass}" role="img" aria-label="${escapeHtml(ariaLabel)}">
          <div class="dock-progress-fallback${singleRowClass}">${fallback}</div>
        </div>
        ${dockFocusedProgressHtml(model, progress)}
        ${dockProgressLegendHtml(model, progress)}
      </div>
    </div>
  `;
}

function stageProgressLabel(progress) {
  return progress?.latestFocused
    ? progress.fullStageUnmeasured ? "full suite unmeasured" : "last full"
    : "current";
}

function dockFocusedProgressHtml(model, progress) {
  const focused = progress?.latestFocused;
  if (!(focused?.total > 0)) return "";
  const width = Math.min(100, focused.total / model.total * 100);
  const text = focusedProgressText(progress, { plain: true });
  return `<div class="dock-progress-focused${focused.status === "fail" ? " dock-progress-focused-fail" : ""}"
      title="Focused subset; the full-suite bar retains its last result">
    <div class="dock-progress-focused-track" aria-hidden="true"><span style="width:${width}%"></span></div>
    <span>${escapeHtml(text)}</span>
  </div>`;
}

function dockProgressLegendHtml(model, progress) {
  const items = [];
  if (model.hasStart) {
    items.push({ key: "start", text: `start ${fmtInt(model.start)}` });
  }
  const currentText = model.isBounded
    ? `${fmtInt(model.current)}-${fmtInt(model.currentUpper)}`
    : fmtInt(model.current);
  items.push(
    { key: "current", text: `${stageProgressLabel(progress)} ${currentText}` },
    ...(model.isBounded
      ? [{ key: "unknown", text: `${progress?.fullStageUnmeasured ? "unmeasured" : "unrun"} ${fmtInt(model.unknown)}` }]
      : []),
    { key: "best", text: `best ${fmtInt(model.best)}` },
    { key: "total", text: `${fmtInt(model.total)} total` },
  );
  return `<div class="dock-progress-legend">${items.map((item) => `
    <span class="dock-progress-legend-item${item.key === "total" ? " dock-progress-legend-total" : ""}">
      ${item.key === "total" || item.noSwatch ? "" : `<span class="dock-progress-swatch dock-progress-${escapeHtml(item.key)}"></span>`}
      ${escapeHtml(item.text)}
    </span>
  `).join("")}</div>`;
}

function dockProgressAriaLabel(context, model, progress = null) {
  const parts = [context || "Test progress"];
  if (model.hasStart) {
    parts.push(`started with ${model.start} passing`);
    parts.push(`reached a best of ${model.best}, ${model.bestDelta} above the start`);
  }
  parts.push(model.isBounded
    ? `${stageProgressLabel(progress)} result: between ${model.current} and ${model.currentUpper} passing`
    : `${stageProgressLabel(progress)} result: ${model.current} passing`);
  if (model.isBounded) {
    parts.push(`${model.knownFailed} confirmed failing`);
    parts.push(progress?.fullStageUnmeasured
      ? `${model.unknown} not measured in a full-suite run`
      : `${model.unknown} not run after the first failure`);
  } else if (model.regression > 0) {
    parts.push(`${model.regression} below the best`);
  }
  if (!model.isBounded) {
    parts.push(`${model.remaining} remaining`);
  }
  parts.push(`${model.total} total`);
  const focused = focusedProgressText(progress, { plain: true });
  if (focused) parts.push(`latest ${focused}`);
  return parts.join(", ");
}

function hydrateDockProgressChart(container, phase, progress) {
  const el = container?.querySelector?.(".dock-progress-echart");
  const model = TEST_STATUS_SUMMARY?.buildTurnProgressModel(progress);
  if (!el || !model) return;
  const render = () => {
    if (!el.isConnected || !window.echarts) return;
    renderDockProgressChart(el, phase, progress, model);
  };
  if (window.echarts) {
    render();
  } else {
    ensureEChartsLoaded().then((loaded) => {
      if (loaded) render();
    });
  }
}

function renderDockProgressChart(el, phase, progress, model) {
  el._ralphResizeObserver?.disconnect?.();
  el._ralphResizeObserver = null;
  window.echarts.getInstanceByDom?.(el)?.dispose?.();
  const fallback = el.querySelector(".dock-progress-fallback");
  if (fallback) fallback.hidden = true;
  const chart = window.echarts.init(el, null, { renderer: "svg" });
  const colors = {
    start: cssThemeColor("--progress-start", "#496985"),
    current: cssThemeColor("--progress-current", "#9a6b32"),
    best: cssThemeColor("--progress-gain", "#2f8f50"),
    gained: cssThemeColor("--progress-gain", "#2f8f50"),
    lost: cssThemeColor("--progress-loss", "#a94343"),
    unknown: cssThemeColor("--progress-unknown", "#5a6470"),
    remaining: cssThemeColor("--progress-remaining", "#242424"),
  };
  const textColors = {
    start: cssThemeColor("--progress-bar-text", "#f7f7f7"),
    current: cssThemeColor("--progress-bar-text", "#f7f7f7"),
    best: cssThemeColor("--progress-bar-text", "#f7f7f7"),
    gained: cssThemeColor("--progress-bar-text", "#f7f7f7"),
    lost: cssThemeColor("--progress-bar-text", "#f7f7f7"),
    unknown: cssThemeColor("--progress-unknown-text", "#f1f1f1"),
    remaining: cssThemeColor("--progress-remaining-text", "#b9b9b9"),
  };
  chart.setOption({
    animation: false,
    aria: {
      enabled: true,
      description: dockProgressAriaLabel(
        [phase?.phase, phaseTargetText(phase) || progress?.stage].filter(Boolean).join(" / "),
        model,
        progress,
      ),
    },
    backgroundColor: "transparent",
    grid: { left: 0, right: 0, top: 0, bottom: 0 },
    tooltip: {
      trigger: "axis",
      axisPointer: { type: "none" },
      backgroundColor: cssThemeColor("--surface-raised", "#171717"),
      borderColor: cssThemeColor("--border", "#333"),
      textStyle: { color: cssThemeColor("--text", "#ddd"), fontSize: 11 },
      formatter: () => dockProgressTooltipHtml(model, progress),
    },
    xAxis: {
      type: "value",
      min: 0,
      max: model.total,
      show: false,
    },
    yAxis: {
      type: "category",
      data: model.rows.map((row) => row.label),
      inverse: true,
      show: false,
    },
    series: model.rows.flatMap((row, rowIndex) =>
      row.segments.map((segment, segmentIndex) => {
        const first = segmentIndex === 0;
        const last = segmentIndex === row.segments.length - 1;
        return {
          name: `${row.label} ${segment.label}`,
          type: "bar",
          stack: "progress",
          barWidth: model.rows.length === 1 ? 12 : 8,
          emphasis: { disabled: true },
          itemStyle: {
            color: colors[segment.key],
            borderRadius: [first ? 3 : 0, last ? 3 : 0, last ? 3 : 0, first ? 3 : 0],
          },
          label: {
            show: Boolean(segment.text),
            position: "inside",
            formatter: segment.text,
            color: textColors[segment.key],
            fontSize: 8,
            fontWeight: 600,
            textBorderColor: colors[segment.key],
            textBorderWidth: 2,
          },
          data: model.rows.map((_, index) => index === rowIndex ? segment.value : null),
        };
      })
    ),
  });
  const resize = () => chart.resize();
  if (window.ResizeObserver) {
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    el._ralphResizeObserver = observer;
  }
}

function dockProgressTooltipHtml(model, progress) {
  const bestDelta = `+${fmtInt(model.bestDelta)}`;
  const regression = `-${fmtInt(model.regression)}`;
  return `
    <div class="dock-progress-tooltip">
      ${model.hasStart ? `<div><span>Start</span><strong>${fmtInt(model.start)}</strong></div>` : ""}
      <div><span>${escapeHtml(stageProgressLabel(progress))}</span><strong>${model.isBounded ? `${fmtInt(model.current)}-${fmtInt(model.currentUpper)}` : fmtInt(model.current)}</strong></div>
      <div><span>Best</span><strong>${fmtInt(model.best)}</strong></div>
      ${model.hasStart ? `<div><span>Peak gain</span><strong>${bestDelta}</strong></div>` : ""}
      ${model.isBounded
        ? `<div><span>Confirmed failing</span><strong>${fmtInt(model.knownFailed)}</strong></div>
          <div><span>Not run</span><strong>${fmtInt(model.unknown)}</strong></div>`
        : model.regression > 0 ? `<div><span>Below best</span><strong>${regression}</strong></div>` : ""}
      ${model.isBounded ? "" : `<div><span>Remaining</span><strong>${fmtInt(model.remaining)}</strong></div>`}
      <div><span>Total</span><strong>${fmtInt(model.total)}</strong></div>
    </div>
  `;
}

function disposeProgressDockChart(container = progressDock) {
  for (const el of container?.querySelectorAll?.(".dock-progress-echart") ?? []) {
    el._ralphResizeObserver?.disconnect?.();
    el._ralphResizeObserver = null;
    window.echarts?.getInstanceByDom?.(el)?.dispose?.();
  }
}

function setProgressDockHtml(html) {
  if (!progressDock) return;
  disposeProgressDockChart(progressDock);
  progressDock.innerHTML = html;
}

function scheduleProgressDockSpaceUpdate() {
  if (!progressDock) {
    return;
  }
  if (progressDockSpaceFrame) {
    window.cancelAnimationFrame(progressDockSpaceFrame);
  }
  progressDockSpaceFrame = window.requestAnimationFrame(() => {
    progressDockSpaceFrame = 0;
    updateProgressDockSpace();
  });
}

function updateProgressDockSpace() {
  if (!progressDock) {
    return;
  }
  const wasSticky = shouldFollowLiveTail(getScrollMetrics());
  const userScrollVersion = state.userScrollVersion;
  const height = Math.ceil(progressDock.getBoundingClientRect().height || 0);
  const space = Math.max(56, height + PROGRESS_DOCK_EXTRA_SPACE_PX);
  state.progressDockSpacePx = space;
  document.documentElement.style.setProperty("--progress-dock-space", `${space}px`);
  if (wasSticky) {
    afterNextPaint(() => {
      if (userScrollVersion === state.userScrollVersion && shouldFollowLiveTail()) {
        scrollToBottomNow();
      }
    });
  }
}

function dockTurnText(turn) {
  const parts = [`turn ${turn.turn}`];
  if (turn.duration) {
    parts.push(turn.duration);
  }
  parts.push(turn.cost || "n/a");
  return parts.join(" / ");
}

function preferredUsageSummary(summary) {
  const totalDurationMs = shapeUsageTotalAgentDurationMs(summary?.shapeUsage);
  const attributedShapeUsage = normalizeUsage(summary?.shapeUsage?.usage);
  if (attributedShapeUsage?.model_usage?.length) {
    return {
      usage: attributedShapeUsage,
      durationMs: summary.shapeUsage.durationMs,
      totalDurationMs,
      suffix: `${fmtInt(summary.shapeUsage.runCount)} runs`,
      costUsd: attributedShapeUsage.cost_usd,
    };
  }
  const attributedUsage = normalizeUsage(summary?.tokenUsage);
  if (attributedUsage?.model_usage?.length && (summary?.shapeUsage?.runCount ?? 1) <= 1) {
    return {
      usage: attributedUsage,
      durationMs: summary?.shapeUsage?.durationMs ?? summary.activeDurationMs,
      totalDurationMs,
      suffix: summary?.shapeUsage ? `${fmtInt(summary.shapeUsage.runCount)} runs` : "selected thread",
      costUsd: attributedUsage.cost_usd,
    };
  }
  if (summary?.shapeUsage?.usage) {
    return {
      usage: summary.shapeUsage.usage,
      durationMs: summary.shapeUsage.durationMs,
      totalDurationMs,
      suffix: `${fmtInt(summary.shapeUsage.runCount)} runs`,
      costUsd: shapeUsageTurnCost(summary.shapeUsage, summary.priceModel),
    };
  }
  if (summary?.tokenUsage) {
    return {
      usage: summary.tokenUsage,
      durationMs: summary.activeDurationMs,
      suffix: "selected thread",
    };
  }
  return null;
}

function dockUsageText(usageSummary, priceModel) {
  const usage = normalizeUsage(usageSummary?.usage);
  if (!usage) {
    return "usage n/a";
  }
  return `usage ${usageSummaryText(usage, priceModel, {
    durationMs: usageSummary.durationMs,
    compact: true,
    suffix: usageSummary.suffix,
    costUsd: usageSummary.costUsd,
  })}`;
}

function dockUsageHtml(usageSummary, priceModel, expandable) {
  if (!expandable) {
    return `<span class="dock-usage">${escapeHtml(dockUsageText(usageSummary, priceModel))}</span>`;
  }
  const compact = compactDockUsageText(usageSummary, priceModel);
  const detail = detailedDockUsageText(usageSummary);
  return `
    <button type="button" class="dock-usage" aria-expanded="${state.dockUsageExpanded}" title="Show run token breakdown">
      <span>${escapeHtml(compact)}</span>
      <span class="dock-usage-detail">${escapeHtml(detail)}</span>
    </button>
  `;
}

function compactDockUsageText(usageSummary, priceModel) {
  const usage = normalizeUsage(usageSummary?.usage);
  if (!usage) return "usage n/a";
  const parts = ["run"];
  if (Number.isFinite(usageSummary?.durationMs) && usageSummary.durationMs > 0) {
    parts.push(durationText({ durationMs: usageSummary.durationMs }));
  }
  const explicitCost = usageSummary?.costUsd == null ? null : Number(usageSummary.costUsd);
  const cost = Number.isFinite(explicitCost)
    ? fmtUsd(explicitCost)
    : costEstimateText(usage, priceModel);
  if (cost !== "n/a") parts.push(cost);
  return parts.join(" / ");
}

function detailedDockUsageText(usageSummary) {
  const usage = normalizeUsage(usageSummary?.usage);
  if (!usage) return "usage n/a";
  const breakdown = modelUsageBreakdownText(usage, null, { detailed: true });
  const details = [fullUsageText(usage), breakdown].filter(Boolean).join(" / ");
  return usageSummary?.suffix ? `${details} / ${usageSummary.suffix}` : details;
}

function shapeUsageTurnCost(shapeUsage, model) {
  let total = 0;
  let sawCost = false;
  for (const run of Array.isArray(shapeUsage?.runs) ? shapeUsage.runs : []) {
    for (const entry of Array.isArray(run?.turnUsages) ? run.turnUsages : []) {
      const cost = turnUsageCost(entry?.usage, model);
      if (Number.isFinite(cost)) {
        total += cost;
        sawCost = true;
      }
    }
  }
  return sawCost ? total : null;
}

function turnUsageCost(usage, model) {
  const normalized = normalizeUsage(usage);
  if (!hasTokenUsage(normalized)) {
    return null;
  }
  // Cost always comes from the shared pricing helper, which trusts a
  // provider-reported figure only for Anthropic-hosted models. A third-party
  // model routed through Claude Code is priced from a generic fallback card.
  return apiCostEstimate(normalized, model);
}

// --- Display entry building (merge command start/end) ---

function buildDisplayEntries(records, options = {}) {
  const entries = [];
  const cmdStarts = new Map();
  const toolStarts = new Map();
  const subagentEntries = new Map();
  const asyncEntriesByCell = new Map();
  const asyncEntriesByStoreKey = new Map();
  const completedEntriesByCell = new Map();
  const completedEntriesByStoreKey = new Map();
  const pendingCommandCompletions = new Map();
  const todoEntries = new Map();
  // Gemini: accumulate content chunks by traceId into messages
  const contentByTrace = new Map();
  const hideNoise = hideNoiseToggle?.checked ?? true;

  const registerAsyncEntry = (entry) => {
    const item = entry.endRecord?.event?.item ?? {};
    const output = item.aggregated_output;
    const outputIds = asyncItemIds(item);
    if (outputIds.length === 0 || Number.isFinite(item.exit_code) || item.async_completed === true ||
        isWaitCommandItem(entry.endRecord?.event?.item)) {
      return;
    }
    entry.asyncCellId = outputIds.at(-1);
    entry.asyncPollRecords ??= [];
    for (const outputId of outputIds) {
      asyncEntriesByCell.set(asyncRecordMapKey(entry.endRecord, outputId), entry);
    }
    const storeKey = commandSessionStoreKey(entry.startRecord?.event?.item);
    if (storeKey) {
      entry.asyncStoreKey = storeKey;
      asyncEntriesByStoreKey.set(asyncRecordMapKey(entry.endRecord, storeKey), entry);
    }
    for (const outputId of outputIds) {
      const key = asyncRecordMapKey(entry.endRecord, outputId);
      const completion = pendingCommandCompletions.get(key);
      if (!completion) continue;
      pendingCommandCompletions.delete(key);
      const startedAt = entry.startRecord?.recordedAt ?? entry.endRecord?.recordedAt;
      if (String(completion.recordedAt) >= String(startedAt)) {
        continueAsyncEntry(entry, completion);
        break;
      }
    }
  };

  const unregisterAsyncEntry = (entry) => {
    for (const [cellId, candidate] of asyncEntriesByCell.entries()) {
      if (candidate === entry) {
        completedEntriesByCell.set(cellId, entry);
        asyncEntriesByCell.delete(cellId);
      }
    }
    for (const [storeKey, candidate] of asyncEntriesByStoreKey.entries()) {
      if (candidate === entry) {
        completedEntriesByStoreKey.set(storeKey, entry);
        asyncEntriesByStoreKey.delete(storeKey);
      }
    }
  };

  const continueAsyncEntry = (parent, record) => {
    const item = record.event?.item ?? {};
    const output = item.aggregated_output;
    if (!isAsyncTransportFailure(output)) {
      parent.asyncPollRecords ??= [];
      parent.asyncPollRecords.push(record);
    }
    const nextIds = asyncItemIds(item);
    const parentCommand = parent.startRecord?.event?.item?.command ?? item.command ?? "";
    const hasExitCode = Number.isFinite(item.exit_code) ||
      Number.isFinite(parseExplicitCommandOutputExitCode(output)) ||
      Number.isFinite(inferCommandOutputExitCode(parentCommand, output));
    const completed = hasExitCode || item.async_completed === true || asyncOutputCompleted(output);
    if (completed) {
      if (!parent.asyncCompletedRecord || record.eventType === "codex.command.completed") {
        parent.asyncCompletedRecord = record;
      }
      unregisterAsyncEntry(parent);
    } else if (!parent.asyncCompletedRecord && nextIds.length > 0 &&
        (item.session_id != null || asyncOutputStillRunning(output))) {
      parent.asyncCellId = nextIds.at(-1);
      for (const nextId of nextIds) {
        asyncEntriesByCell.set(asyncRecordMapKey(record, nextId), parent);
      }
    }
  };

  const routeBatchEntries = (batchEntries) => {
    const unhandled = [];
    for (const batchEntry of batchEntries) {
      const item = batchEntry.endRecord?.event?.item ?? {};
      const candidateIds = [waitCommandCellId(item.command), ...asyncItemIds(item)]
        .filter((value, index, values) => value != null && values.indexOf(value) === index);
      const parent = candidateIds
        .map((cellId) => {
          const key = asyncRecordMapKey(batchEntry.endRecord, cellId);
          return asyncEntriesByCell.get(key) ??
            (isWaitCommandItem(item) ? completedEntriesByCell.get(key) : null);
        })
        .find(Boolean) ?? null;
      if (parent) {
        continueAsyncEntry(parent, batchEntry.endRecord);
      } else {
        unhandled.push(batchEntry);
        registerAsyncEntry(batchEntry);
      }
    }
    return unhandled;
  };

  const replaceWithBatchEntries = (entry) => {
    const batchEntries = splitCommandBatchEntry(entry);
    if (!batchEntries) {
      return false;
    }
    const unhandled = routeBatchEntries(batchEntries);
    const index = entries.indexOf(entry);
    if (index >= 0) {
      entries.splice(index, 1, ...unhandled);
    }
    return true;
  };

  for (const record of records) {
    const item = record.event?.item;
    if (record.eventType === "codex.command.completed") {
      const key = asyncRecordMapKey(record, item?.session_id);
      const parent = asyncEntriesByCell.get(key) ?? completedEntriesByCell.get(key);
      if (parent) {
        continueAsyncEntry(parent, record);
      } else {
        // Completion can be recorded before the tool result containing the
        // session ID is delivered. Match it once that result arrives.
        pendingCommandCompletions.set(key, record);
      }
      continue;
    }
    if (
      item?.type === "subagent" &&
      (record.eventType === "item.started" ||
        record.eventType === "item.updated" ||
        record.eventType === "item.completed")
    ) {
      const key = subagentRecordKey(record);
      let entry = subagentEntries.get(key);
      if (!entry) {
        entry = {
          kind: "subagent",
          startRecord: null,
          updateRecord: null,
          endRecord: null,
          completionRecords: [],
          estimateModel: options.subagentEstimateModel ?? null,
        };
        subagentEntries.set(key, entry);
        entries.push(entry);
      }
      if (record.eventType === "item.started") {
        entry.startRecord = record;
      } else if (record.eventType === "item.updated") {
        entry.updateRecord = record;
      } else {
        entry.endRecord = record;
        entry.completionRecords.push(record);
      }
      continue;
    }
    const isCmd = item?.type === "command_execution";
    // Older logs can contain turn context converted into an ID-less completion.
    if (isCmd && !item.id && !item.command) continue;
    const waitCellId = isCmd ? waitCommandCellId(item.command) : null;
    const sessionLoadKey = isCmd ? commandSessionLoadKey(item) : null;
    const commandNoise = Boolean(waitCellId) || isWriteStdinCommandItem(item) ||
      (isCmd && isApplyPatchCommand(item.command));

    if (record.eventType === "item.started" && isCmd) {
      const entry = { kind: "command", startRecord: record, endRecord: null };
      if (commandNoise) {
        entry.noise = true;
      }
      if (waitCellId) {
        entry.asyncWaitCellId = waitCellId;
      }
      entry.asyncParent = (waitCellId
        ? asyncEntriesByCell.get(asyncRecordMapKey(record, waitCellId)) ??
          completedEntriesByCell.get(asyncRecordMapKey(record, waitCellId))
        : null) ??
        (sessionLoadKey
          ? asyncEntriesByStoreKey.get(asyncRecordMapKey(record, sessionLoadKey)) ??
            completedEntriesByStoreKey.get(asyncRecordMapKey(record, sessionLoadKey))
          : null) ??
        null;
      if (!commandNoise || !hideNoise) {
        entries.push(entry);
      }
      if (item.id) cmdStarts.set(item.id, entry);
      continue;
    }
    if (record.eventType === "item.completed" && isCmd) {
      const startedEntry = item.id ? cmdStarts.get(item.id) ?? null : null;
      if (startedEntry?.asyncParent) {
        continueAsyncEntry(startedEntry.asyncParent, record);
        cmdStarts.delete(item.id);
        continue;
      }
      if (waitCellId) {
        const key = asyncRecordMapKey(record, waitCellId);
        const parent = asyncEntriesByCell.get(key) ?? completedEntriesByCell.get(key) ?? null;
        if (parent) {
          continueAsyncEntry(parent, record);
          if (item.id) {
            cmdStarts.delete(item.id);
          }
          continue;
        }
      }
      if (item.id && cmdStarts.has(item.id)) {
        const entry = cmdStarts.get(item.id);
        entry.endRecord = record;
        cmdStarts.delete(item.id);
        if (!replaceWithBatchEntries(entry)) {
          registerAsyncEntry(entry);
        }
      } else {
        // Claude emits completed-only command events (no item.started)
        const entry = {
          kind: "command",
          startRecord: null,
          endRecord: record,
          noise: commandNoise,
          asyncWaitCellId: waitCellId,
        };
        const batchEntries = splitCommandBatchEntry(entry);
        const unhandledBatchEntries = batchEntries ? routeBatchEntries(batchEntries) : null;
        if (!commandNoise || !hideNoise) {
          entries.push(...(unhandledBatchEntries ?? [entry]));
        }
        if (!batchEntries) {
          registerAsyncEntry(entry);
        }
      }
      continue;
    }

    if (item?.type === "tool_call" &&
        (record.eventType === "item.started" || record.eventType === "item.completed")) {
      const key = `${record.threadId ?? ""}\u0000${record.turnNumber ?? ""}\u0000${item.id ?? ""}`;
      if (record.eventType === "item.started") {
        const entry = { kind: "tool", startRecord: record, endRecord: null };
        entries.push(entry);
        if (item.id) toolStarts.set(key, entry);
      } else {
        const entry = item.id ? toolStarts.get(key) : null;
        if (entry) {
          entry.endRecord = record;
          toolStarts.delete(key);
        } else {
          entries.push({ kind: "tool", startRecord: null, endRecord: record });
        }
      }
      continue;
    }

    if (
      item?.type === "todo_list" &&
      (record.eventType === "item.started" ||
        record.eventType === "item.updated" ||
        record.eventType === "item.completed")
    ) {
      const key = todoEntryKey(record);
      if (todoEntries.has(key)) {
        todoEntries.get(key).record = record;
      } else {
        const entry = { kind: "todo", record };
        todoEntries.set(key, entry);
        entries.push(entry);
      }
      continue;
    }

    // Gemini: accumulate streaming content chunks into a single message entry
    if (record.eventType === "content" && typeof record.event?.value === "string") {
      const traceId = record.event.traceId ?? "_default";
      if (contentByTrace.has(traceId)) {
        contentByTrace.get(traceId).text += record.event.value;
      } else {
        const entry = { kind: "gemini-message", text: record.event.value, record };
        contentByTrace.set(traceId, entry);
        entries.push(entry);
      }
      continue;
    }

    // Gemini: tool call requests — merge with response by callId
    if (record.eventType === "tool_call_request") {
      const callId = record.event?.value?.callId;
      const entry = { kind: "gemini-tool-call", record, responseRecord: null };
      entries.push(entry);
      if (callId) cmdStarts.set(`gemini:${callId}`, entry);
      continue;
    }

    // Gemini: tool call responses — attach to matching request
    if (record.eventType === "tool_call_response") {
      const callId = record.event?.value?.callId;
      const key = `gemini:${callId}`;
      if (callId && cmdStarts.has(key)) {
        cmdStarts.get(key).responseRecord = record;
        cmdStarts.delete(key);
      }
      continue;
    }

    // Gemini: thought events
    if (record.eventType === "thought") {
      entries.push({ kind: "gemini-thought", record });
      continue;
    }

    entries.push({ kind: "event", record });
  }
  return dedupeDisplayEntries(entries);
}

function dedupeDisplayEntries(entries) {
  return ENTRY_DEDUPE.dedupeRichEntries(
    entries,
    displayEntryIdentity,
    displayEntryRichnessSignature,
  );
}

function displayEntryIdentity(entry) {
  const item = displayEntryItem(entry);
  if (!item?.type || item?.id == null || item.id === "") {
    return null;
  }
  const record = displayEntryRecords(entry).find((candidate) => candidate?.event?.item === item) ??
    displayEntryRecords(entry)[0];
  return [
    record?.threadId ?? "",
    displayTurnForRecord(record) ?? "",
    item.type,
    item.id,
  ].join("\u0000");
}

function displayEntryItem(entry) {
  if (entry.kind === "command" || entry.kind === "subagent" || entry.kind === "tool") {
    return entry.asyncCompletedRecord?.event?.item ??
      entry.endRecord?.event?.item ??
      entry.updateRecord?.event?.item ??
      entry.startRecord?.event?.item ??
      null;
  }
  return entry.record?.event?.item ?? null;
}

function displayEntryRichnessSignature(entry) {
  const records = displayEntryRecords(entry);
  const parts = [];
  for (const record of records) {
    const item = record?.event?.item ?? {};
    parts.push(
      item.text,
      item.command,
      item.aggregated_output,
      item.output,
      item.diff,
      item.path,
      item.movePath,
      item.move_path,
      item.status,
    );
    for (const change of item.changes ?? []) {
      parts.push(change?.kind, change?.path, change?.movePath, change?.move_path, change?.diff);
    }
    if (item.result != null) {
      parts.push(typeof item.result === "string" ? item.result : JSON.stringify(item.result));
    }
    if (item.error != null) {
      parts.push(typeof item.error === "string" ? item.error : JSON.stringify(item.error));
    }
  }
  if (entry.kind === "command") {
    parts.push(commandEntryOutput(entry), commandEntryExitCode(entry));
  }
  return parts
    .filter((part) => part != null && part !== "")
    .map((part) => String(part))
    .join("\u0000");
}

function displayEntryRecords(entry) {
  if (entry.kind === "command" || entry.kind === "subagent" || entry.kind === "tool") {
    return [
      entry.startRecord,
      entry.updateRecord,
      entry.endRecord,
      ...(entry.completionRecords ?? []),
      ...(entry.asyncPollRecords ?? []),
      entry.asyncCompletedRecord,
    ].filter(Boolean);
  }
  return [entry.record, entry.responseRecord].filter(Boolean);
}

function splitCommandBatchEntry(entry) {
  const item = entry.endRecord?.event?.item;
  const parts = commandBatchParts(item);
  if (!parts) {
    return null;
  }
  const baseId = item.id ?? entry.startRecord?.event?.item?.id ?? "batch";
  return parts.map((part, index) => {
    const id = `${baseId}:batch-${index + 1}`;
    const startRecord = entry.startRecord
      ? commandBatchRecord(entry.startRecord, "item.started", {
          id,
          type: "command_execution",
          status: "running",
          command: part.command,
        })
      : null;
    const endRecord = commandBatchRecord(entry.endRecord, "item.completed", {
      id,
      type: "command_execution",
      status: "completed",
      command: part.command,
      exit_code: part.exit_code,
      session_id: part.session_id,
      chunk_id: part.chunk_id,
      aggregated_output: part.output,
    });
    return {
      kind: "command",
      startRecord,
      endRecord,
      batchIndex: index + 1,
      batchSize: parts.length,
      batchDurationSeconds: part.wall_time_seconds,
    };
  });
}

function commandBatchRecord(record, eventType, item) {
  return {
    ...record,
    eventType,
    event: {
      ...record.event,
      type: eventType,
      item,
    },
  };
}

function commandBatchParts(item) {
  if (!item || item.type !== "command_execution" || item.batch_outputs_unordered) {
    return null;
  }
  if (Array.isArray(item.batch_commands) && item.batch_commands.length > 1) {
    return item.batch_commands.map((part) => ({
      command: String(part.command ?? ""),
      output: part.output ?? "",
      exit_code: Number.isFinite(part.exit_code) ? part.exit_code : null,
      wall_time_seconds: Number.isFinite(part.wall_time_seconds) ? part.wall_time_seconds : null,
      session_id: part.session_id ?? null,
      chunk_id: part.chunk_id ?? null,
    }));
  }
  const commands = parseCommandBatchLabels(item.command) ??
    extractToolExecCommandsFromSource(item.command);
  const chunks = codexCommandOutputChunks(item.aggregated_output);
  if (!commands?.length) {
    return null;
  }
  if (commands.length === chunks.length) {
    return commands.map((command, index) => ({
      command,
      output: chunks[index].output,
      exit_code: Number.isFinite(chunks[index].exit_code) ? chunks[index].exit_code : null,
      wall_time_seconds: Number.isFinite(chunks[index].wall_time_seconds)
        ? chunks[index].wall_time_seconds
        : null,
      session_id: chunks[index].session_id ?? null,
      chunk_id: chunks[index].chunk_id ?? null,
    }));
  }
  const labeledOutputs = codexLabeledCommandOutputs(item.aggregated_output);
  if (commands.length !== labeledOutputs.length) {
    return null;
  }
  return commands.map((command, index) => ({
    command,
    output: labeledOutputs[index].output,
    exit_code: labeledOutputs[index].exit_code,
    wall_time_seconds: null,
    session_id: null,
    chunk_id: null,
  }));
}

function parseCommandBatchLabels(command) {
  const lines = String(command ?? "").split(/\r?\n/).filter(Boolean);
  if (lines.length <= 1) {
    return null;
  }
  const commands = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(/^command (\d+): ([\s\S]+)$/);
    if (!match || Number.parseInt(match[1], 10) !== index + 1) {
      return null;
    }
    commands.push(match[2]);
  }
  return commands;
}

function todoEntryKey(record) {
  const item = record?.event?.item ?? {};
  return [
    "todo",
    record?.threadId ?? "thread",
    displayTurnForRecord(record),
    item.id ?? record?.recordedAt ?? "",
  ].join(":");
}

// --- Card renderers ---

function renderCommandCard(entry) {
  const startItem = entry.startRecord?.event?.item ?? {};
  const endItem = entry.endRecord?.event?.item ?? {};
  const item = entry.endRecord ? endItem : startItem;
  const cmd = unwrapCommand(item.command || startItem.command) || "unknown command";
  const uncollected = commandEntryUncollectedEvidence(entry);
  const collectedOutput = commandEntryOutput(entry);
  const output = uncollected
    ? [collectedOutput, uncollected.message].filter(Boolean).join("\n")
    : collectedOutput;
  const exitCode = commandEntryExitCode(entry);
  const time = fmtShort(commandEntryRecordedAt(entry));
  const asyncRunning = entry.asyncCellId && !entry.asyncCompletedRecord && !uncollected;

  const card = document.createElement("div");
  card.className = "ev ev-cmd" + (exitCode != null && exitCode !== 0 ? " ev-cmd-fail" : "");
  const { header: summary, body } = createAccordion(card, {
    key: commandEntryKey(entry),
  });

  const cmdSpan = document.createElement("code");
  cmdSpan.className = "cmd-inline";
  cmdSpan.textContent = inlineSummary(cmd, 200);
  summary.append(cmdSpan);

  if ((entry.asyncCellId || entry.asyncWaitCellId) && !(hideNoiseToggle?.checked ?? true)) {
    const cell = document.createElement("span");
    cell.className = "cmd-cell";
    cell.textContent = `cell ${entry.asyncCellId ?? entry.asyncWaitCellId}`;
    summary.append(cell);
  }

  if (entry.batchSize > 1) {
    const batch = document.createElement("span");
    batch.className = "cmd-cell";
    batch.textContent = `batch ${entry.batchIndex}/${entry.batchSize}`;
    summary.append(batch);
  }

  if (Number.isInteger(startItem.response_step)) {
    const step = document.createElement("span");
    step.className = "cmd-cell";
    step.textContent = `step ${startItem.response_step}`;
    step.title = "Model response that requested this command";
    summary.append(step);
  }

  if (Number.isFinite(entry.batchDurationSeconds)) {
    const duration = document.createElement("span");
    duration.className = "cmd-cell";
    duration.textContent = durationText({ durationMs: entry.batchDurationSeconds * 1000 });
    summary.append(duration);
  }

  if (output) {
    const lineCount = output.split(/\r?\n/).length;
    const lc = document.createElement("span");
    lc.className = "cmd-lines";
    lc.textContent = `${lineCount} line${lineCount !== 1 ? "s" : ""}`;
    summary.append(lc);
  }

  if (time) {
    const ts = document.createElement("span");
    ts.className = "ts";
    ts.textContent = time;
    summary.append(ts);
  }

  if (exitCode != null) {
    const badge = document.createElement("span");
    badge.className = exitCode === 0 ? "pill pill-ok" : "pill pill-bad";
    badge.textContent = exitCode === 0 ? "ok" : `exit ${exitCode}`;
    summary.append(badge);
  } else if (uncollected) {
    const badge = document.createElement("span");
    badge.className = "pill pill-uncollected";
    badge.textContent = "uncollected";
    summary.append(badge);
  } else if (asyncRunning || !entry.endRecord) {
    const badge = document.createElement("span");
    badge.className = "pill pill-running";
    badge.textContent = "running";
    summary.append(badge);
  } else if (entry.asyncCompletedRecord) {
    const badge = document.createElement("span");
    badge.className = "pill pill-ok";
    badge.textContent = "done";
    summary.append(badge);
  }

  appendFullCommand(body, cmd);

  if (output) {
    appendExpandableText(body, output, `out:${commandEntryKey(entry)}`, "cmd-output");
  }

  return card;
}

function commandEntryUncollectedEvidence(entry, nowMs = Date.now()) {
  const item = entry.endRecord?.event?.item ?? {};
  return COMMAND_STATUS?.staleAsyncCommandEvidence({
    command: entry.startRecord?.event?.item?.command ?? item.command ?? "",
    sessionId: entry.asyncCellId ?? item.session_id,
    completed: Boolean(entry.asyncCompletedRecord),
    recordedAt: entry.startRecord?.recordedAt ?? entry.endRecord?.recordedAt,
    nowMs,
  }) ?? null;
}

function commandEntryOutput(entry) {
  const outputRecords = [
    entry.endRecord?.event?.item?.aggregated_output,
    ...(entry.asyncPollRecords ?? []).map((record) => record.event?.item?.aggregated_output),
  ].filter((output) => output != null);
  if (!outputRecords.length) {
    return "";
  }
  const usefulOutputs = [];
  for (const rawOutput of outputRecords) {
    const text = commandOutputText(rawOutput).trim();
    if (!text) {
      continue;
    }
    if (
      asyncOutputStillRunning(rawOutput) &&
      codexCommandOutputChunks(rawOutput).length === 0 &&
      !text
    ) {
      continue;
    }
    usefulOutputs.push(text);
  }
  const uniqueOutputs = [...new Set(usefulOutputs)];
  if (uniqueOutputs.length) {
    return uniqueOutputs.join("\n");
  }
  return commandOutputText(outputRecords[0]).trim();
}

function commandEntryExitCode(entry) {
  const item = entry.asyncCompletedRecord?.event?.item ?? entry.endRecord?.event?.item ?? {};
  if (item.batch_outputs_unordered) return null;
  const chunkExitCode = codexCommandOutputChunks(item.aggregated_output)
    .map((chunk) => chunk.exit_code)
    .find((exitCode) => Number.isFinite(exitCode));
  if (Number.isFinite(chunkExitCode)) {
    return chunkExitCode;
  }
  if (Number.isFinite(item.exit_code)) {
    return item.exit_code;
  }
  const explicitExitCode = parseExplicitCommandOutputExitCode(item.aggregated_output);
  if (Number.isFinite(explicitExitCode)) {
    return explicitExitCode;
  }
  const command = entry.startRecord?.event?.item?.command ?? item.command ?? "";
  return inferCommandOutputExitCode(command, item.aggregated_output);
}

function parseExplicitCommandOutputExitCode(output) {
  const match = commandOutputText(output).match(
    /(?:^|\r?\n)\s*EXIT(?:_CODE)?\s*(?:=\s*)?(-?\d+)\s*$/i,
  );
  return match ? Number.parseInt(match[1], 10) : null;
}

function inferCommandOutputExitCode(command, output) {
  return inferCountedFailureExitCode(command, output) ??
    inferDirectMakeExitCode(command, output);
}

function inferCountedFailureExitCode(command, output) {
  const shell = String(command ?? "")
    .replace(/\s+\(continued session [^)]+\)\s*$/, "")
    .trim();
  const exitMatch = shell.match(
    /(?:^|\n)\s*exit\s+["']?\$\{?([A-Za-z_]\w*)\}?["']?\s*$/,
  );
  if (!exitMatch || !/(?:^|\n)\s*failed=0\s*(?:$|\n)/.test(shell) ||
      !/(?:^|\n)\s*failed=\$\(\(\s*failed\s*\+\s*1\s*\)\)\s*(?:$|\n)/.test(shell)) {
    return null;
  }
  const statusVariable = escapeRegExp(exitMatch[1]);
  if (!new RegExp(`(?:^|\\n)\\s*${statusVariable}=0\\s*(?:$|\\n)`).test(shell)) {
    return null;
  }
  const assignedCodes = [...shell.matchAll(
    new RegExp(`(?:^|\\n)\\s*${statusVariable}=(-?\\d+)\\s*(?=$|\\n)`, "g"),
  )].map((match) => Number.parseInt(match[1], 10));
  const failureCodes = [...new Set(assignedCodes.filter((code) => code !== 0))];
  if (failureCodes.length !== 1) {
    return null;
  }
  const lastLine = commandOutputText(output).trim().split(/\r?\n/).at(-1) ?? "";
  const failures = lastLine.match(/(?:^|\s)failures=(\d+)(?:\s|$)/);
  if (!failures) {
    return null;
  }
  return Number.parseInt(failures[1], 10) === 0 ? 0 : failureCodes[0];
}

function inferDirectMakeExitCode(command, output) {
  const text = String(command ?? "").replace(/\s+\(continued session [^)]+\)\s*$/, "");
  if (!isDirectMakeCommandForExitInference(text)) {
    return null;
  }
  const outputText = commandOutputText(output);
  if (/^make(?:\[\d+\])?: \*\*\* .*?(?:Error \d+|Terminated|Killed)\s*$/m.test(outputText)) {
    return 2;
  }
  return isTerminalSuccessfulMakeOutput(outputText) ? 0 : null;
}

function isTerminalSuccessfulMakeOutput(output) {
  const lastLine = String(output ?? "").trim().split(/\r?\n/).at(-1) ?? "";
  return (
    /^===== ALL TESTS PASSED SUCCESSFULLY!(?: \(\d+\s*\/\s*\d+\))? =====$/.test(lastLine) ||
    /^make: Leaving directory ['"].+['"]$/.test(lastLine) ||
    /^pa\d+ course\/[^:]+: PASS \(\d+\/\d+\)$/.test(lastLine)
  );
}

function isDirectMakeCommandForExitInference(command) {
  const text = String(command ?? "").trim();
  if (!/^\s*(?:env\s+)?(?:[A-Za-z_]\w*=(?:"[^"]*"|'[^']*'|\S+)\s+)*make(?:\s|$)/.test(text)) {
    return false;
  }
  const scanText = shellOperatorScanText(text);
  return !/[\n;&|<>`]/.test(scanText) && !/\$\(/.test(scanText);
}

function commandEntryRecordedAt(entry) {
  return entry.asyncCompletedRecord?.recordedAt ??
    entry.endRecord?.recordedAt ??
    entry.startRecord?.recordedAt;
}

function appendExpandableText(container, text, key, className) {
  const el = document.createElement(className === "thought-body" ? "div" : "pre");
  el.className = className;
  if (key) {
    el.dataset.contentScrollKey = key;
  }
  el.textContent = text;
  if (el.tagName === "PRE") {
    appendCopyableBlock(container, el, text, "Copy output");
  } else {
    container.append(el);
  }
}

function appendFullCommand(body, command) {
  const text = cleanText(command);
  if (!text) {
    return;
  }
  const pre = document.createElement("pre");
  pre.className = "cmd-full";
  pre.textContent = text;
  appendCopyableBlock(body, pre, text, "Copy command");
}

function appendCopyableBlock(container, content, text, label, buttonText = "Copy") {
  const wrapper = document.createElement("div");
  wrapper.className = "copyable-block";
  const copy = document.createElement("button");
  copy.type = "button";
  copy.className = "copy-button";
  copy.textContent = buttonText;
  copy.setAttribute("aria-label", label);
  copy.title = label;
  copy.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
      copy.textContent = "Copied";
    } catch (_) {
      copy.textContent = "Failed";
    }
    window.setTimeout(() => { copy.textContent = buttonText; }, 1200);
  });
  wrapper.append(copy, content);
  container.append(wrapper);
}

function commandEntryKey(entry) {
  const startItem = entry.startRecord?.event?.item ?? {};
  const endItem = entry.endRecord?.event?.item ?? {};
  const id = startItem.id ?? endItem.id;
  const threadId = entry.startRecord?.threadId ?? entry.endRecord?.threadId ?? "thread";
  const turn = entry.startRecord?.turnNumber ?? entry.endRecord?.turnNumber ?? "setup";
  if (id) {
    return `command:${threadId}:${turn}:${id}`;
  }
  const recordedAt = entry.startRecord?.recordedAt ?? entry.endRecord?.recordedAt ?? "";
  const command = unwrapCommand(startItem.command || endItem.command || "");
  return `command:${threadId}:${turn}:${recordedAt}:${command}`;
}

function createAccordion(root, options = {}) {
  const {
    key = null,
    initialOpen = key ? state.openEntryKeys.has(key) : false,
    headerClass = "accordion-header",
    bodyClass = "accordion-body",
    scrollKey = key,
    onToggle = null,
    headerTag = "button",
  } = options;

  root.classList.add("accordion");
  if (key) {
    root.dataset.entryKey = key;
  }

  const header = document.createElement(headerTag);
  if (headerTag === "button") {
    header.type = "button";
  } else {
    header.setAttribute("role", "button");
    header.tabIndex = 0;
  }
  header.className = headerClass;
  if (scrollKey) {
    header.dataset.scrollKey = scrollKey;
  }

  const body = document.createElement("div");
  body.className = bodyClass;

  function setOpen(open) {
    root.classList.toggle("is-open", open);
    root.dataset.open = open ? "true" : "false";
    header.setAttribute("aria-expanded", String(open));
    body.hidden = !open;
  }

  setOpen(Boolean(initialOpen));
  const toggleOpen = () => {
    const scrollSnapshot = captureScrollSnapshot();
    const open = !root.classList.contains("is-open");
    scrollDebug("accordion-click-before", {
      open,
      key,
      root: describeElementForScroll(root),
      header: describeElementForScroll(header),
      snapshot: scrollSnapshot,
    });
    setOpen(open);
    if (key) {
      if (open) {
        state.openEntryKeys.add(key);
      } else {
        state.openEntryKeys.delete(key);
      }
    }
    if (onToggle) {
      onToggle(open);
    }
    const layoutSnapshot = markLayoutScrollIntent(scrollSnapshot);
    restoreScrollAfterRender(layoutSnapshot, { immediate: true });
    scrollDebug("accordion-click-after", {
      open,
      key,
      root: describeElementForScroll(root),
      header: describeElementForScroll(header),
    });
  };
  header.addEventListener("click", toggleOpen);
  if (headerTag !== "button") {
    header.addEventListener("keydown", (event) => {
      if (event.target === header && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        toggleOpen();
      }
    });
  }

  root.append(header, body);
  if (key) {
    addAccordionRail(root, toggleOpen);
  }
  return { header, body, setOpen };
}

function addAccordionRail(root, toggleOpen) {
  const rail = document.createElement("div");
  rail.className = "accordion-rail";
  rail.setAttribute("aria-hidden", "true");
  rail.addEventListener("click", toggleOpen);
  root.append(rail);
}

function renderMessageCard(record) {
  const text = cleanText(record.event?.item?.text);
  if (!text) return null;

  const card = document.createElement("div");
  card.className = "ev ev-msg";
  appendCornerTimestamp(card, record.recordedAt);

  const body = document.createElement("div");
  body.className = "msg-body";
  body.innerHTML = SAFE_MARKDOWN.renderMarkdown(text);
  body.querySelectorAll("pre code").forEach(highlightCodeBlock);

  appendCopyableBlock(card, body, text, "Copy Markdown", "Copy MD");
  return card;
}

function renderFileChangeCard(record) {
  const item = record.event?.item ?? {};
  const changes = item.changes ?? [];
  if (!changes.length) return null;

  const card = document.createElement("div");
  card.className = "ev ev-file";
  const { header: summary, body } = createAccordion(card, {
    key: fileChangeEntryKey(record),
  });
  if (changes.length === 1) {
    summary.append(fileChangeLabel(changes[0]));
  } else {
    summary.innerHTML = `<span class="pill">${changes.length} files</span>`;
  }
  const time = fmtShort(record.recordedAt);
  if (time) {
    const ts = document.createElement("span");
    ts.className = "ts";
    ts.textContent = time;
    summary.append(ts);
  }

  const list = document.createElement("div");
  list.className = "file-list";
  for (const c of changes) {
    const row = document.createElement("div");
    row.className = "file-row";
    const path = c.movePath ? `${c.path} -> ${c.movePath}` : c.path;
    const kind = document.createElement("span");
    kind.className = "file-kind";
    kind.textContent = c.kind;
    const filePath = document.createElement("span");
    filePath.className = "file-path";
    filePath.textContent = path;
    row.append(kind, document.createTextNode(" "), filePath);
    list.append(row);
    const addedText = addedFileTextFromDiff(c);
    if (addedText != null) {
      const lang = sourceLanguageForPath(c.path);
      const pre = document.createElement("pre");
      pre.className = `file-source language-${lang}`;
      pre.dataset.contentScrollKey = `source:${fileChangeEntryKey(record)}:${fileChangePathText(c)}`;
      const code = document.createElement("code");
      code.className = `language-${lang}`;
      code.textContent = addedText;
      pre.append(code);
      highlightCodeBlock(code);
      list.append(pre);
    } else if (c.diff) {
      const pre = document.createElement("pre");
      pre.className = "file-diff";
      pre.dataset.contentScrollKey = `diff:${fileChangeEntryKey(record)}:${fileChangePathText(c)}`;
      const code = document.createElement("code");
      code.className = "language-diff-cpp diff-highlight";
      code.textContent = c.diff;
      pre.append(code);
      highlightCodeBlock(code);
      list.append(pre);
    }
  }

  body.append(list);
  return card;
}

function addedFileTextFromDiff(change) {
  if (change?.kind !== "add" || typeof change?.diff !== "string" || !change.diff) {
    return null;
  }
  const lines = change.diff.split(/\r?\n/);
  const hasUnifiedHeaders = lines.some((line) => line.startsWith("@@") || line.startsWith("--- "));
  const added = [];
  let inHunk = !hasUnifiedHeaders;
  for (const line of lines) {
    if (line.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (hasUnifiedHeaders && (line.startsWith("--- ") || line.startsWith("+++ "))) {
      continue;
    }
    if (line.startsWith("+") && inHunk) {
      added.push(line.slice(1));
    }
  }
  if (added.length === 0 && !change.diff.startsWith("+")) {
    return null;
  }
  return added.join("\n");
}

function sourceLanguageForPath(filePath) {
  const name = String(filePath ?? "").split("/").pop() ?? "";
  const lower = name.toLowerCase();
  if (name === "Makefile" || lower === "makefile" || lower.endsWith(".mk")) return "makefile";
  if (lower.endsWith(".cpp") || lower.endsWith(".cc") || lower.endsWith(".cxx") || lower.endsWith(".hpp") || lower.endsWith(".hh") || lower.endsWith(".hxx") || lower.endsWith(".h")) return "cpp";
  if (lower.endsWith(".c")) return "c";
  if (lower.endsWith(".md") || lower.endsWith(".markdown")) return "markdown";
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return "javascript";
  if (lower.endsWith(".ts")) return "typescript";
  if (lower.endsWith(".json") || lower.endsWith(".jsonl")) return "json";
  if (lower.endsWith(".py")) return "python";
  if (lower.endsWith(".pl") || lower.endsWith(".pm")) return "perl";
  if (lower.endsWith(".sh") || lower.endsWith(".bash")) return "bash";
  if (lower.endsWith(".yml") || lower.endsWith(".yaml")) return "yaml";
  if (lower.endsWith(".html") || lower.endsWith(".xml")) return "markup";
  if (lower.endsWith(".css")) return "css";
  return "none";
}

function highlightCodeBlock(code) {
  if (!code || !window.Prism?.highlightElement) {
    return;
  }
  try {
    window.Prism.highlightElement(code);
  } catch (_) {
    // Keep the raw text visible if Prism fails to parse a large or unusual block.
  }
}

function fileChangePathText(change) {
  const path = change?.movePath ? `${change.path} -> ${change.movePath}` : change?.path;
  return path || "file";
}

function fileChangeLabel(change) {
  const label = document.createElement("span");
  label.className = "file-title";

  const kind = document.createElement("span");
  kind.className = "file-kind";
  kind.textContent = change?.kind ?? "update";

  const path = document.createElement("span");
  path.className = "file-path";
  path.textContent = fileChangePathText(change);

  label.append(kind, " ", path);
  return label;
}

function fileChangeEntryKey(record) {
  const item = record.event?.item ?? {};
  const threadId = record.threadId ?? "thread";
  const turn = record.turnNumber ?? "setup";
  return `file:${threadId}:${turn}:${fileChangeStableDigest(item.changes ?? [])}`;
}

function fileChangeStableDigest(changes) {
  const signature = [...changes]
    .map((change) => [
      change?.kind ?? "update",
      change?.path ?? "",
      change?.movePath ?? change?.move_path ?? "",
      typeof change?.diff === "string" ? change.diff : "",
    ].join("\u0000"))
    .sort()
    .join("\u0001");
  return stableHashString(signature || "file");
}

function stableHashString(value) {
  let hash = 2166136261;
  const text = String(value ?? "");
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

function renderTodoCard(record) {
  const items = record.event?.item?.items ?? [];
  if (!items.length) return null;

  const card = document.createElement("div");
  card.className = "ev ev-todo";
  const { header: summary, body } = createAccordion(card, {
    key: todoEntryKey(record),
  });
  const done = items.filter(t => t.completed).length;
  summary.innerHTML = `<span class="pill">${done}/${items.length} tasks</span>`;

  const list = document.createElement("div");
  list.className = "todo-list";
  for (const t of items) {
    const row = document.createElement("div");
    row.className = t.completed ? "todo-row todo-done" : "todo-row";
    row.textContent = `${t.completed ? "\u2713" : "\u25CB"} ${t.text}`;
    list.append(row);
  }

  body.append(list);
  return card;
}

function renderReasoningCard(record) {
  const text = cleanText(record.event?.item?.text);
  if (!text) return null;

  const card = document.createElement("div");
  card.className = "ev ev-thought";
  appendCornerTimestamp(card, record.recordedAt);

  const item = record.event?.item ?? {};
  if (Number.isInteger(item.response_step)) {
    const label = document.createElement("div");
    label.className = "thought-step";
    const count = Number(item.response_command_count) || 0;
    label.textContent = `Step ${item.response_step}${count
      ? ` · ${count} command${count === 1 ? "" : "s"} requested`
      : ""}`;
    card.append(label);
  }

  appendExpandableText(card, text, `out:${recordScrollKey(record, "reasoning")}`, "thought-body");

  return card;
}

function renderSubagentCard(entry) {
  const startItem = entry.startRecord?.event?.item ?? {};
  const updateItem = entry.updateRecord?.event?.item ?? {};
  const endItem = entry.endRecord?.event?.item ?? {};
  const item = { ...startItem, ...updateItem, ...endItem };
  const completions = entry.completionRecords ?? (entry.endRecord ? [entry.endRecord] : []);
  const failed = item.status === "failed" || item.status === "error";
  const running = completions.length === 0;
  const key = subagentEntryKey(entry);
  const card = document.createElement("div");
  card.className = `ev ev-subagent${failed ? " ev-subagent-fail" : ""}`;
  let loadTrajectory = null;
  const { header: summary, body } = createAccordion(card, {
    key,
    onToggle: (open) => {
      if (open) loadTrajectory?.();
    },
  });

  const label = document.createElement("span");
  label.className = "pill";
  label.textContent = item.model || item.subagent_type || item.provider || "agent";
  summary.append(label);

  const title = document.createElement("span");
  title.className = "subagent-title";
  title.textContent = item.description || item.summary || "Subagent task";
  summary.append(title);

  const stats = buildSubagentStats([
    entry.startRecord,
    entry.updateRecord,
    ...completions,
  ].filter(Boolean), entry.estimateModel);
  if (item.reasoning_effort) {
    const effort = document.createElement("span");
    effort.className = "subagent-meta";
    effort.textContent = item.reasoning_effort;
    summary.append(effort);
  }
  if (stats.runtimeMs > 0) {
    const duration = document.createElement("span");
    duration.className = "subagent-meta";
    duration.textContent = `${stats.estimatedRuntimeCount ? "~" : ""}${durationText({ durationMs: stats.runtimeMs })}`;
    summary.append(duration);
  }
  if (stats.tokens > 0) {
    const tokens = document.createElement("span");
    tokens.className = "subagent-meta";
    tokens.textContent = `${stats.estimatedTokenCount ? "~" : ""}${fmtInt(stats.tokens)} tok`;
    summary.append(tokens);
  }
  if (stats.pricedCostCount > 0) {
    const cost = document.createElement("span");
    cost.className = "subagent-meta";
    cost.textContent = fmtUsd(stats.costUsd);
    summary.append(cost);
  }
  if (stats.toolUses > 0) {
    const tools = document.createElement("span");
    tools.className = "subagent-meta";
    tools.textContent = `${fmtInt(stats.toolUses)} tools`;
    summary.append(tools);
  }
  const missing = [];
  if (stats.missingRuntimeCount) missing.push("time");
  if (stats.missingTokenCount) missing.push("token");
  if (missing.length) {
    const marker = document.createElement("span");
    marker.className = "subagent-missing";
    marker.textContent = `${missing.join(" + ")} data missing`;
    marker.title = "Values prefixed with ~ are estimated from completed subagent runs in this Ralph run.";
    summary.append(marker);
  }

  const time = fmtShort(entry.endRecord?.recordedAt ?? entry.startRecord?.recordedAt);
  if (time) {
    const ts = document.createElement("span");
    ts.className = "ts";
    ts.textContent = time;
    summary.append(ts);
  }

  const badge = document.createElement("span");
  badge.className = failed ? "pill pill-bad" : running ? "pill pill-running" : "pill pill-ok";
  badge.textContent = failed ? "error" : running ? "running" : "done";
  summary.append(badge);

  appendSubagentSection(body, "Task", startItem.prompt, `${key}:task`);
  completions.forEach((record, index) => {
    const result = record.event?.item?.result;
    appendSubagentSection(
      body,
      completions.length > 1 ? `Result ${index + 1}` : "Result",
      result,
      `${key}:result-${index + 1}`,
    );
  });
  loadTrajectory = appendCodexSubagentTrajectory(body, item, key);
  if (card.classList.contains("is-open")) {
    loadTrajectory?.();
  }
  return card;
}

function appendCodexSubagentTrajectory(container, item, key) {
  const threadId = cleanText(item.agent_thread_id ?? item.id);
  if (item.provider !== "codex" || !threadId) {
    return null;
  }

  const feed = document.createElement("div");
  feed.className = "subagent-trajectory-feed";
  container.append(feed);

  const render = (records) => {
    const entries = buildDisplayEntries(records, {
      subagentEstimateModel: buildSubagentEstimateModel(records),
    });
    const trajectoryKey = `${key}:trajectory`;
    const entryWindow = displayEntryWindow(entries, trajectoryKey);
    feed.textContent = "";
    if (!entries.length) {
      feed.textContent = "No displayable trajectory events.";
      return;
    }
    if (entryWindow.hidden > 0) {
      const more = document.createElement("button");
      more.type = "button";
      more.className = "turn-more subagent-more";
      more.textContent = `Show all ${entryWindow.total} cards (${entryWindow.hidden} earlier hidden)`;
      more.addEventListener("click", () => {
        const snapshot = captureScrollSnapshot();
        state.fullCardTurns.add(trajectoryKey);
        rerenderCurrentViewPreservingScroll();
        markLayoutScrollIntent(snapshot);
      });
      feed.append(more);
    }
    entryWindow.entries.forEach((entry, offset) => {
      const rendered = renderDisplayEntry(entry);
      if (!rendered) {
        return;
      }
      const entryIndex = entryWindow.indices?.[offset] ?? entryWindow.startIndex + offset;
      const scrollKey = scrollKeyForEntry(entry, entryIndex);
      if (scrollKey) {
        rendered.dataset.scrollKey = `${trajectoryKey}:${scrollKey}`;
      }
      feed.append(rendered);
    });
  };

  return async () => {
    if (state.staticMode) {
      feed.textContent = "Trajectory is available in the live visualization.";
      return;
    }
    const now = Date.now();
    const cached = state.subagentTrajectories.get(threadId);
    if (cached?.records) {
      render(cached.records);
      if (now - cached.loadedAt < SUBAGENT_TRAJECTORY_REFRESH_MS) {
        return;
      }
    } else {
      feed.textContent = "Loading trajectory…";
    }
    if (cached?.promise) {
      try {
        render(await cached.promise);
      } catch (error) {
        feed.textContent = `Trajectory unavailable: ${error?.message ?? error}`;
      }
      return;
    }

    const promise = fetchJson(
      `/api/codex-subagent/${encodeURIComponent(threadId)}?maxEvents=2000`,
    ).then((data) =>
      collapseMirroredCodexItems(data.events ?? []).filter(shouldShow));
    state.subagentTrajectories.set(threadId, {
      records: cached?.records ?? null,
      loadedAt: cached?.loadedAt ?? 0,
      promise,
    });
    try {
      const records = await promise;
      state.subagentTrajectories.set(threadId, {
        records,
        loadedAt: Date.now(),
        promise: null,
      });
      render(records);
    } catch (error) {
      state.subagentTrajectories.delete(threadId);
      feed.textContent = `Trajectory unavailable: ${error?.message ?? error}`;
    }
  };
}

function appendSubagentSection(container, label, value, key) {
  const text = cleanText(value);
  if (!text) return;

  const section = document.createElement("div");
  section.className = "subagent-section";
  const { header, body } = createAccordion(section, {
    key: `subagent-section:${key}`,
    headerClass: "subagent-section-header",
    bodyClass: "accordion-body subagent-section-body",
  });
  header.textContent = label;

  const markdown = document.createElement("div");
  markdown.className = "msg-body subagent-output";
  markdown.dataset.contentScrollKey = key;
  markdown.innerHTML = SAFE_MARKDOWN.renderMarkdown(text);
  markdown.querySelectorAll("pre code").forEach(highlightCodeBlock);
  appendCopyableBlock(body, markdown, text, `Copy subagent ${label.toLowerCase()}`, "Copy MD");

  container.append(section);
}

function subagentRecordKey(record) {
  const item = record?.event?.item ?? {};
  return [
    record?.threadId ?? "thread",
    displayTurnForRecord(record),
    item.id ?? item.task_id ?? record?.recordedAt ?? "agent",
  ].join(":");
}

function subagentEntryKey(entry) {
  const record = entry.startRecord ?? entry.endRecord ?? entry.updateRecord;
  return `subagent:${subagentRecordKey(record)}`;
}

function buildSubagentEstimateModel(records) {
  const starts = new Map();
  const durations = [];
  const tokens = [];
  const tokenRates = [];
  const ordered = (records ?? [])
    .filter(Boolean)
    .map((record) => ({ record, time: Date.parse(record.recordedAt ?? "") }))
    .filter((entry) => Number.isFinite(entry.time))
    .sort((left, right) => left.time - right.time);
  for (const { record, time } of ordered) {
    const item = record.event?.item;
    if (item?.type !== "subagent") continue;
    const id = subagentRecordKey(record);
    if (record.eventType === "item.started") {
      starts.set(id, time);
      continue;
    }
    if (record.eventType !== "item.completed") continue;
    const explicitDuration = Number(item.duration_ms);
    const durationMs = Number.isFinite(explicitDuration) && explicitDuration > 0
      ? explicitDuration
      : starts.has(id)
        ? Math.max(0, time - starts.get(id))
        : 0;
    const tokenCount = Math.max(0, Number(item.subagent_tokens) || 0);
    if (durationMs > 0) durations.push(durationMs);
    if (tokenCount > 0) tokens.push(tokenCount);
    if (durationMs > 0 && tokenCount > 0) {
      tokenRates.push(tokenCount / durationMs);
    }
  }
  return {
    durationMs: medianNumber(durations),
    tokens: medianNumber(tokens),
    tokensPerMs: medianNumber(tokenRates),
    durationSamples: durations.length,
    tokenSamples: tokens.length,
  };
}

function medianNumber(values) {
  const sorted = (values ?? [])
    .filter((value) => Number.isFinite(value) && value > 0)
    .sort((left, right) => left - right);
  if (!sorted.length) return 0;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function buildSubagentStats(records, estimateModel = null) {
  const starts = new Map();
  const completedAgents = new Set();
  const agentIds = new Set();
  const notifications = new Set();
  const intervals = [];
  let runtimeMs = 0;
  let tokens = 0;
  let toolUses = 0;
  let costUsd = 0;
  let pricedCostCount = 0;
  const models = new Set();
  let estimatedRuntimeCount = 0;
  let estimatedTokenCount = 0;
  let missingRuntimeCount = 0;
  let missingTokenCount = 0;

  const ordered = (records ?? [])
    .filter(Boolean)
    .map((record) => ({ record, time: Date.parse(record.recordedAt ?? "") }))
    .filter((entry) => Number.isFinite(entry.time))
    .sort((left, right) => left.time - right.time);
  for (const { record, time } of ordered) {
    const item = record.event?.item;
    if (item?.type !== "subagent") continue;
    const id = subagentRecordKey(record);
    agentIds.add(id);
    if (record.eventType === "item.started") {
      starts.set(id, time);
      continue;
    }
    if (record.eventType !== "item.completed") continue;
    const notificationKey = item.notification_id ?? `${id}:${record.recordedAt ?? ""}`;
    if (notifications.has(notificationKey)) continue;
    notifications.add(notificationKey);
    completedAgents.add(id);
    if (item.model) {
      models.add(item.model);
    }
    const explicitDuration = Number(item.duration_ms);
    let durationMs = Number.isFinite(explicitDuration) && explicitDuration >= 0
      ? explicitDuration
      : starts.has(id)
        ? Math.max(0, time - starts.get(id))
        : 0;
    if (!(durationMs > 0)) {
      missingRuntimeCount += 1;
      if (!Object.hasOwn(item, "child_last_activity_at") && estimateModel?.durationMs > 0) {
        durationMs = estimateModel.durationMs;
        estimatedRuntimeCount += 1;
      }
    }
    runtimeMs += durationMs;
    let tokenCount = Math.max(0, Number(item.subagent_tokens) || 0);
    if (!(tokenCount > 0)) {
      missingTokenCount += 1;
      if (durationMs > 0 && estimateModel?.tokensPerMs > 0) {
        tokenCount = Math.round(durationMs * estimateModel.tokensPerMs);
      } else if (estimateModel?.tokens > 0) {
        tokenCount = Math.round(estimateModel.tokens);
      }
      if (tokenCount > 0) estimatedTokenCount += 1;
    }
    tokens += tokenCount;
    const itemCost = apiCostEstimate(item.usage, item.model);
    if (Number.isFinite(itemCost)) {
      costUsd += itemCost;
      pricedCostCount += 1;
    }
    toolUses += Math.max(0, Number(item.tool_uses) || 0);
    if (durationMs > 0) {
      const end = Date.parse(item.child_last_activity_at ?? "");
      const intervalEnd = Number.isFinite(end) ? end : time;
      intervals.push({ start: intervalEnd - durationMs, end: intervalEnd });
    }
  }

  const activeIds = [...starts.keys()].filter((id) => !completedAgents.has(id));
  const now = Date.now();
  for (const id of activeIds) {
    const start = starts.get(id);
    const activeDuration = Math.max(0, now - start);
    runtimeMs += activeDuration;
    intervals.push({ start, end: now });
    if (activeDuration > 0 && estimateModel?.tokensPerMs > 0) {
      tokens += Math.round(activeDuration * estimateModel.tokensPerMs);
      estimatedTokenCount += 1;
    }
  }
  intervals.sort((left, right) => left.start - right.start);
  let wallMs = 0;
  let current = null;
  for (const interval of intervals) {
    if (!current || interval.start > current.end) {
      if (current) wallMs += current.end - current.start;
      current = { ...interval };
    } else {
      current.end = Math.max(current.end, interval.end);
    }
  }
  if (current) wallMs += current.end - current.start;
  return {
    count: agentIds.size,
    completed: completedAgents.size,
    active: activeIds.length,
    runtimeMs,
    wallMs,
    tokens,
    costUsd,
    pricedCostCount,
    models: [...models].sort(),
    toolUses,
    estimatedRuntimeCount,
    estimatedTokenCount,
    missingRuntimeCount,
    missingTokenCount,
  };
}

function subagentStatsText(stats) {
  if (!stats?.count) return '<span class="muted">none</span>';
  const parts = [
    `${stats.count} agent run${stats.count === 1 ? "" : "s"}`,
    `${stats.estimatedRuntimeCount ? "~" : ""}${durationText({ durationMs: stats.runtimeMs })} agent time`,
  ];
  if (stats.wallMs > 0 && stats.wallMs !== stats.runtimeMs) {
    parts.push(`${durationText({ durationMs: stats.wallMs })} wall`);
  }
  if (stats.active) {
    parts.push(`${stats.active} running`);
  }
  if (stats.tokens > 0) {
    parts.push(`${stats.estimatedTokenCount ? "~" : ""}${fmtInt(stats.tokens)} child tok`);
  }
  if (stats.pricedCostCount > 0) {
    parts.push(`${fmtUsd(stats.costUsd)} child cost`);
  }
  if (stats.missingRuntimeCount || stats.missingTokenCount) {
    const fields = [];
    if (stats.missingRuntimeCount) fields.push(`${stats.missingRuntimeCount} time`);
    if (stats.missingTokenCount) fields.push(`${stats.missingTokenCount} token`);
    parts.push(`${fields.join(" + ")} estimated`);
  }
  return parts.join(" / ");
}

function renderMcpToolCard(record) {
  const item = record.event?.item ?? {};
  const failed = item.status === "failed" || Boolean(item.error);
  const running = item.status === "in_progress";
  const label = item.server && item.server !== "claude-code" && item.server !== "harness"
    ? `${item.server}/${item.tool ?? "tool"}`
    : item.tool ?? "tool";
  const errorText = cleanText(item.error?.message ?? "");
  const resultText = cleanText(
    typeof item.result === "string" ? item.result : JSON.stringify(item.result ?? "", null, 2),
  );
  const output = errorText && errorText !== resultText
    ? [errorText, resultText].filter(Boolean).join("\n")
    : resultText || errorText;
  const time = fmtShort(record.recordedAt);

  const card = document.createElement("div");
  card.className = "ev ev-cmd" + (failed ? " ev-cmd-fail" : "");
  const { header: summary, body } = createAccordion(card, {
    key: mcpToolEntryKey(record),
  });

  const toolSpan = document.createElement("span");
  toolSpan.className = "pill";
  toolSpan.textContent = label;
  summary.append(toolSpan);

  const detail = mcpToolDetailText(item);
  if (detail) {
    const detailSpan = document.createElement("code");
    detailSpan.className = "cmd-inline";
    detailSpan.textContent = truncate(detail, 200);
    summary.append(document.createTextNode(" "), detailSpan);
  }

  if (output && !item.line_range) {
    const lineCount = output.split(/\r?\n/).length;
    const lc = document.createElement("span");
    lc.className = "cmd-lines";
    lc.textContent = `${lineCount} line${lineCount !== 1 ? "s" : ""}`;
    summary.append(lc);
  }

  if (time) {
    const ts = document.createElement("span");
    ts.className = "ts";
    ts.textContent = time;
    summary.append(ts);
  }

  const badge = document.createElement("span");
  badge.className = failed ? "pill pill-bad" : running ? "pill pill-running" : "pill pill-ok";
  badge.textContent = failed ? "error" : running ? "running" : "ok";
  summary.append(badge);

  if (item.server === "harness" && item.input != null) {
    appendExpandableText(body, JSON.stringify(item.input, null, 2),
      `input:${mcpToolEntryKey(record)}`, "cmd-output");
  }

  if (output) {
    appendExpandableText(body, output, `out:${mcpToolEntryKey(record)}`, "cmd-output");
  }

  return card;
}

function renderHarnessToolCard(entry) {
  const record = entry.endRecord ?? entry.startRecord;
  const item = record?.event?.item ?? {};
  let input = item.command ?? "";
  try {
    input = JSON.parse(input);
  } catch (_) {
    input = { value: input };
  }
  return renderMcpToolCard({ ...record, event: { ...record.event, item: {
    ...item,
    server: "harness",
    tool: item.tool_name ?? "tool",
    input,
    result: item.output ?? item.aggregated_output ?? "",
  } } });
}

function mcpToolDetailText(item) {
  const input = item?.input;
  if (!input || typeof input !== "object") return "";
  const value =
    input.file_path ??
    input.notebook_path ??
    input.path ??
    input.pattern ??
    input.query ??
    input.url ??
    input.command ??
    input.description ??
    input.prompt ??
    "";
  let detail = typeof value === "string" ? value : "";
  if (detail && item.server === "agy" && item.tool === "read_file") {
    const start = item.line_range?.start ?? input.StartLine ?? (input.EndLine != null ? 1 : null);
    const end = item.line_range?.end ?? input.EndLine;
    if (Number.isSafeInteger(start) && start > 0) {
      detail += `:${start}`;
      if (Number.isSafeInteger(end) && end > start) detail += `-${end}`;
    }
    return detail;
  }
  if (detail && input.offset != null) {
    detail += `:${input.offset}`;
    if (input.limit != null) detail += `-${Number(input.offset) + Number(input.limit)}`;
  }
  return detail;
}

function mcpToolEntryKey(record) {
  const item = record.event?.item ?? {};
  const threadId = record.threadId ?? "thread";
  const turn = record.turnNumber ?? "setup";
  if (item.id) {
    return `mcp:${threadId}:${turn}:${item.id}`;
  }
  return `mcp:${threadId}:${turn}:${record.recordedAt ?? ""}:${item.server ?? ""}:${item.tool ?? ""}`;
}

function renderWebSearchCard(record) {
  const query = cleanText(record.event?.item?.query);
  if (!query) return null;

  const card = document.createElement("div");
  card.className = "ev ev-cmd";

  const label = document.createElement("span");
  label.className = "pill";
  label.textContent = "web_search";

  const text = document.createElement("code");
  text.className = "cmd-inline";
  text.textContent = truncate(query, 200);

  card.append(label, document.createTextNode(" "), text);
  return card;
}

function renderSystemCard(record) {
  // Compact one-liner for system events
  const div = document.createElement("div");
  div.className = "ev ev-sys";

  let text = record.eventType;
  if (record.eventType === "turn.completed" && record.event?.usage) {
    const u = record.event.usage;
    text = `turn done \u2014 ${u.input_tokens + u.output_tokens} tok (${u.input_tokens} in, ${u.output_tokens} out)`;
  } else if (record.eventType === "finished" && record.event?.value?.usageMetadata) {
    const u = record.event.value.usageMetadata;
    const total = u.totalTokenCount ?? 0;
    text = `finished \u2014 ${total} tok (${u.promptTokenCount ?? 0} in, ${u.candidatesTokenCount ?? 0} out, ${u.thoughtsTokenCount ?? 0} thought)`;
  } else if (record.eventType === "model_info") {
    text = `model: ${record.event?.value ?? "unknown"}`;
  } else if (record.eventType === "turn.failed") {
    text = `turn failed: ${cleanText(record.event?.error?.message) || "unknown"}`;
    div.classList.add("ev-sys-err");
  } else if (record.eventType === "ralph.turn-restart") {
    text = `ralph restart: resumed turn ${record.turnNumber ?? "?"}`;
  } else if (record.eventType === "ralph.agent-recovery") {
    text = `agent recovery: ${cleanText(record.event?.reason) || "unexpected exit"} ` +
      `(attempt ${record.event?.attempt ?? "?"})`;
  } else if (record.eventType === "claude.compaction_started") {
    text = `Claude compacting after incomplete goal ` +
      `(attempt ${record.event?.attempt ?? "?"})`;
  } else if (record.eventType === "claude.compaction_completed") {
    text = `Claude compaction complete ` +
      `(boundary ${record.event?.boundary_observed ? "observed" : "missing"})`;
  } else if (record.eventType === "claude.compaction_failed") {
    text = `Claude compaction failed: ` +
      `${cleanText(record.event?.error?.message) || "unknown error"}`;
    div.classList.add("ev-sys-err");
  } else if (isLimitWaitEvent(record)) {
    const minutes = Math.ceil((record.event?.wait_ms ?? 0) / 60000);
    const label = record.eventType === "ralph.limit_wait" ? "provider wait" : "quota wait";
    text = `${label} — ${minutes}m (${cleanText(record.event?.message) || "usage limit"})`;
  } else if (record.eventType === "error") {
    text = `error: ${cleanText(record.event?.message) || "unknown"}`;
    div.classList.add("ev-sys-err");
  }

  const ts = fmtShort(record.recordedAt);
  div.innerHTML = `<span class="sys-label">${text}</span>${ts ? `<span class="ts">${ts}</span>` : ""}`;
  return div;
}

function renderPromptCard(record) {
  const prompt = cleanText(record.event?.prompt);
  if (!prompt) return null;

  const card = document.createElement("div");
  card.className = "ev ev-prompt";
  const { header, body: content } = createAccordion(card, {
    key: promptEntryKey(record),
  });

  const label = document.createElement("span");
  label.className = "prompt-label";
  label.textContent = "Turn prompt";

  const body = document.createElement("div");
  body.className = "prompt-body";
  body.textContent = prompt;

  header.append(label);
  content.append(body);
  return card;
}

function renderGoalCard(record) {
  const goal = record.event?.goal;
  const objective = cleanText(goal?.objective);
  if (!objective) return null;

  const parts = ["Goal objective"];
  if (record.event?.action) parts.push(record.event.action);
  if (goal?.status) parts.push(goal.status);

  const card = document.createElement("div");
  card.className = "ev ev-goal";
  const { header, body: content } = createAccordion(card, {
    key: goalEntryKey(record),
  });

  const label = document.createElement("span");
  label.className = "goal-label";
  label.textContent = parts.join(" / ");

  const body = document.createElement("div");
  body.className = "goal-body";
  body.textContent = objective;

  header.append(label);
  content.append(body);
  return card;
}

function promptEntryKey(record) {
  return recordScrollKey(record, "prompt");
}

function goalEntryKey(record) {
  return recordScrollKey(record, "goal");
}

function renderPhaseStatusCard(record) {
  const status = record.event?.phaseStatus;
  if (!status) return null;

  const card = document.createElement("div");
  card.className = "ev ev-phase";

  const label = document.createElement("span");
  label.className = status.allRequiredPassed ? "phase-label phase-label-pass" : "phase-label";
  const action = record.event?.action ? ` / ${record.event.action}` : "";
  label.textContent = `Phase ${phaseStatusText(status)}${action}`;
  card.append(label);

  const checks = Array.isArray(status.checks) ? status.checks : [];
  if (checks.length) {
    const list = document.createElement("div");
    list.className = "phase-checks";
    for (const check of checks) {
      const row = document.createElement("div");
      row.className = `phase-check${check.passed ? " phase-check-pass" : " phase-check-fail"}`;

      const name = document.createElement("span");
      name.className = "phase-check-name";
      name.textContent = check.name ?? "check";
      row.append(name);

      const result = document.createElement("span");
      result.className = "phase-check-result";
      result.textContent = check.passed ? "pass" : `fail ${check.exitCode ?? "?"}`;
      row.append(result);

      if (check.command) {
        const command = document.createElement("code");
        command.className = "phase-check-command";
        command.textContent = check.command;
        row.append(command);
      }

      if (!check.passed && check.outputPreview) {
        const preview = document.createElement("span");
        preview.className = "phase-check-preview";
        preview.textContent = check.outputPreview;
        row.append(preview);
      }

      list.append(row);
    }
    card.append(list);
  }

  return card;
}

function renderGeminiMessageCard(entry) {
  const text = cleanText(entry.text);
  if (!text) return null;

  const card = document.createElement("div");
  card.className = "ev ev-msg";
  appendCornerTimestamp(card, entry.record?.recordedAt);

  const body = document.createElement("div");
  body.className = "msg-body";
  body.textContent = text;

  card.append(body);
  return card;
}

function renderGeminiToolCallCard(entry) {
  const record = entry.record;
  const responseRecord = entry.responseRecord;
  const val = record.event?.value ?? {};
  const respVal = responseRecord?.event?.value ?? {};
  const toolName = val.name ?? "unknown";
  const args = val.args ?? {};
  const cmd = args.command ?? args.file_path ?? args.dir_path ?? "";
  const description = args.description ?? "";
  const output = cleanText(respVal.output);
  const time = fmtShort(responseRecord?.recordedAt ?? record.recordedAt);
  const durationMs = respVal.durationMs;

  const card = document.createElement("div");
  const isError = respVal.status === "error";
  card.className = "ev ev-cmd" + (isError ? " ev-cmd-fail" : "");
  const { header: summary, body } = createAccordion(card, {
    key: geminiToolEntryKey(entry),
  });

  const toolSpan = document.createElement("span");
  toolSpan.className = "pill";
  toolSpan.textContent = toolName;
  summary.append(toolSpan);

  if (cmd) {
    const cmdSpan = document.createElement("code");
    cmdSpan.className = "cmd-inline";
    cmdSpan.textContent = inlineSummary(cmd, 200);
    summary.append(document.createTextNode(" "), cmdSpan);
  } else if (description) {
    const descSpan = document.createElement("span");
    descSpan.className = "cmd-inline";
    descSpan.textContent = truncate(description, 200);
    summary.append(document.createTextNode(" "), descSpan);
  }

  if (output) {
    const lineCount = output.split(/\r?\n/).length;
    const lc = document.createElement("span");
    lc.className = "cmd-lines";
    lc.textContent = `${lineCount} line${lineCount !== 1 ? "s" : ""}`;
    summary.append(lc);
  }

  if (time) {
    const ts = document.createElement("span");
    ts.className = "ts";
    ts.textContent = time;
    summary.append(ts);
  }

  if (durationMs != null) {
    const dur = document.createElement("span");
    dur.className = "cmd-lines";
    dur.textContent = durationMs >= 1000 ? `${(durationMs / 1000).toFixed(1)}s` : `${durationMs}ms`;
    summary.append(dur);
  }

  if (responseRecord) {
    const badge = document.createElement("span");
    badge.className = isError ? "pill pill-bad" : "pill pill-ok";
    badge.textContent = isError ? "error" : "ok";
    summary.append(badge);
  }

  appendFullCommand(body, cmd || description);

  if (output) {
    appendExpandableText(body, output, `out:${geminiToolEntryKey(entry)}`, "cmd-output");
  } else if (!responseRecord) {
    // No response yet — show args as fallback
    const argText = JSON.stringify(args, null, 2);
    if (argText && argText !== "{}") {
      appendExpandableText(body, argText, `out:${geminiToolEntryKey(entry)}`, "cmd-output");
    }
  }

  return card;
}

function geminiToolEntryKey(entry) {
  const record = entry.record;
  const callId = record.event?.value?.callId;
  const traceId = record.event?.traceId;
  const threadId = record.threadId ?? "thread";
  const turn = record.turnNumber ?? "setup";
  return `gemini-tool:${threadId}:${turn}:${callId ?? traceId ?? record.recordedAt ?? ""}`;
}

function renderGeminiThoughtCard(record) {
  const val = record.event?.value ?? {};
  const subject = cleanText(val.subject);
  const description = cleanText(val.description);
  if (!subject && !description) return null;

  const card = document.createElement("div");
  card.className = "ev ev-thought";
  appendCornerTimestamp(card, record.recordedAt);

  if (subject) {
    const subj = document.createElement("strong");
    subj.className = "thought-subject";
    subj.textContent = subject;
    card.append(subj);
  }
  if (description) {
    const body = document.createElement("div");
    body.className = "thought-body";
    body.textContent = description;
    card.append(body);
  }

  return card;
}

function appendCornerTimestamp(card, recordedAt) {
  const time = fmtShort(recordedAt);
  if (!time) {
    return;
  }
  const timestamp = document.createElement("span");
  timestamp.className = "ts card-corner-time";
  timestamp.textContent = time;
  card.append(timestamp);
}

function renderDisplayEntry(entry) {
  if (entry.kind === "command") return renderCommandCard(entry);
  if (entry.kind === "tool") return renderHarnessToolCard(entry);
  if (entry.kind === "subagent") return renderSubagentCard(entry);
  if (entry.kind === "todo") return renderTodoCard(entry.record);
  if (entry.kind === "gemini-message") return renderGeminiMessageCard(entry);
  if (entry.kind === "gemini-tool-call") return renderGeminiToolCallCard(entry);
  if (entry.kind === "gemini-thought") return renderGeminiThoughtCard(entry.record);

  const record = entry.record;
  const item = record.event?.item;

  if (record.eventType === "ralph.goal")
    return renderGoalCard(record);
  if (record.eventType === "ralph.prompt")
    return renderPromptCard(record);
  if (record.eventType === "ralph.phase-status")
    return renderPhaseStatusCard(record);
  if (record.eventType === "item.completed" && item?.type === "agent_message")
    return renderMessageCard(record);
  if (record.eventType === "item.completed" && item?.type === "file_change")
    return renderFileChangeCard(record);
  if (
    (record.eventType === "item.started" ||
      record.eventType === "item.updated" ||
      record.eventType === "item.completed") &&
    item?.type === "todo_list"
  )
    return renderTodoCard(record);
  if (record.eventType === "item.completed" && item?.type === "reasoning")
    return renderReasoningCard(record);
  if (record.eventType === "item.completed" && item?.type === "mcp_tool_call")
    return renderMcpToolCard(record);
  if (record.eventType === "item.completed" && item?.type === "web_search")
    return renderWebSearchCard(record);

  // System / noise
  return renderSystemCard(record);
}

function scrollKeyForEntry(entry, index = null) {
  if (entry.kind === "command") return commandEntryKey(entry);
  if (entry.kind === "tool") return mcpToolEntryKey(entry.endRecord ?? entry.startRecord);
  if (entry.kind === "subagent") return subagentEntryKey(entry);
  if (entry.kind === "todo") return todoEntryKey(entry.record);
  if (entry.kind === "gemini-tool-call") return geminiToolEntryKey(entry);
  if (entry.kind === "gemini-message") return recordScrollKey(entry.record, "gemini-message", index);
  if (entry.kind === "gemini-thought") return recordScrollKey(entry.record, "gemini-thought", index);
  return recordScrollKey(entry.record, entry.kind ?? "event", index);
}

function recordScrollKey(record, prefix = "event", index = null) {
  if (!record) {
    return null;
  }
  const item = record.event?.item ?? {};
  const threadId = record.threadId ?? "thread";
  const turn = displayTurnForRecord(record);
  const stableParts = [
    item.id,
    item.type,
    record.event?.traceId,
    record.event?.action,
    record.recordedAt,
    index == null ? null : `entry-${index}`,
  ].filter(part => part != null && part !== "");
  const stableId = stableParts.join(":") || record.eventType || "";
  return `${prefix}:${threadId}:${turn}:${record.eventType ?? "event"}:${stableId}`;
}

function expandableEntryKey(entry) {
  if (entry.kind === "command") return commandEntryKey(entry);
  if (entry.kind === "tool") return mcpToolEntryKey(entry.endRecord ?? entry.startRecord);
  if (entry.kind === "subagent") return subagentEntryKey(entry);
  if (entry.kind === "gemini-tool-call") return geminiToolEntryKey(entry);
  if (entry.kind === "event" && entry.record?.eventType === "item.completed" && entry.record?.event?.item?.type === "file_change") {
    return fileChangeEntryKey(entry.record);
  }
  if (entry.kind === "event" && entry.record?.eventType === "item.completed" && entry.record?.event?.item?.type === "mcp_tool_call") {
    return mcpToolEntryKey(entry.record);
  }
  if (entry.kind === "event" && entry.record?.eventType === "ralph.prompt") {
    return promptEntryKey(entry.record);
  }
  if (entry.kind === "event" && entry.record?.eventType === "ralph.goal") {
    return goalEntryKey(entry.record);
  }
  return null;
}

function displayEntryWindow(entries, turnKey) {
  if (state.fullCardTurns.has(turnKey) || entries.length <= COMPACT_TURN_CARD_LIMIT) {
    return {
      entries,
      total: entries.length,
      hidden: 0,
      startIndex: 0,
      indices: entries.map((_, index) => index),
      latestCount: entries.length,
      openExtra: 0,
    };
  }
  const startIndex = entries.length - COMPACT_TURN_CARD_LIMIT;
  const visibleIndices = new Set();
  for (let index = startIndex; index < entries.length; index += 1) {
    visibleIndices.add(index);
  }
  entries.forEach((entry, index) => {
    if (isFileChangeEntry(entry)) {
      visibleIndices.add(index);
    }
    const key = expandableEntryKey(entry);
    if (key && state.openEntryKeys.has(key)) {
      visibleIndices.add(index);
    }
  });
  const indices = [...visibleIndices].sort((a, b) => a - b);
  const openExtra = indices.filter(index => index < startIndex).length;
  return {
    entries: indices.map(index => entries[index]),
    total: entries.length,
    hidden: entries.length - indices.length,
    startIndex,
    indices,
    latestCount: COMPACT_TURN_CARD_LIMIT,
    openExtra,
  };
}

function isFileChangeEntry(entry) {
  return (
    entry?.kind === "event" &&
    entry.record?.eventType === "item.completed" &&
    entry.record?.event?.item?.type === "file_change"
  );
}

function turnCardWindowText(windowInfo) {
  if (!windowInfo?.hidden) {
    return "";
  }
  if (windowInfo.openExtra) {
    return `latest ${windowInfo.latestCount}/${windowInfo.total} cards + ${windowInfo.openExtra} open`;
  }
  return `latest ${windowInfo.entries.length}/${windowInfo.total} cards`;
}

// --- Filtering ---

function shouldShow(record) {
  const hideNoise = hideNoiseToggle?.checked ?? true;
  if (hideNoise && NOISE_TYPES.has(record.eventType)) {
    // Keep item.started for work cards that merge with their completion.
    if (
      record.eventType === "item.started" &&
      (record.event?.item?.type === "command_execution" || record.event?.item?.type === "subagent" ||
        record.event?.item?.type === "tool_call")
    )
      return true;
    // Keep gemini content/tool_call_response — they get merged by buildDisplayEntries
    if (record.eventType === "content" || record.eventType === "tool_call_response") return true;
    return false;
  }
  return true;
}

function filterRecords(records) {
  const search = eventFilter.value.trim().toLowerCase();
  let filtered = records;
  if (search) {
    filtered = filtered.filter(r => r.eventType === "codex.command.completed" ||
      (r.eventType ?? "").toLowerCase().includes(search));
  }
  return filtered.filter(shouldShow);
}

// --- Turn grouping + timeline ---

function buildTurnMap(events) {
  const turns = new Map();
  for (const record of events) {
    const turn = displayTurnForRecord(record);
    const list = turns.get(turn) ?? [];
    list.push(record);
    turns.set(turn, list);
  }
  return turns;
}

function buildTurnDurationMap(records, options = {}) {
  const includeOpenCommandTail = options.includeOpenCommandTail !== false;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const map = new Map();
  const attempts = buildTurnAttemptWindows(records);
  const spansByTurnAttemptThread = new Map();
  const sessionTimingByTurnAttempt = new Map();
  const ralphLifecycleByTurnAttempt = new Map();
  const limitWaitsByTurnAttempt = new Map();
  const openCommandsByTurnAttemptThread = new Map();
  let latestEventTime = -Infinity;
  const latestAttemptThreadKeys = new Set();
  for (const record of records) {
    const turn = displayTurnForRecord(record);
    const time = Date.parse(record.recordedAt ?? "");
    if (!Number.isFinite(time)) {
      continue;
    }
    const durationSpanActivity = isDurationSpanActivity(record);
    if (durationSpanActivity) {
      const span = map.get(turn) ?? { first: time, last: time, durationMs: 0 };
      span.first = Math.min(span.first, time);
      span.last = Math.max(span.last, time);
      map.set(turn, span);
    } else if (!map.has(turn)) {
      map.set(turn, { first: null, last: null, durationMs: 0 });
    }

    const attemptIndex = findTurnAttemptIndex(attempts, turn, time);
    const turnAttemptKey = `${turn}\0${attemptIndex}`;
    if (isLimitWaitEvent(record)) {
      const waitMs = Number(record.event?.wait_ms ?? 0);
      if (Number.isFinite(waitMs) && waitMs > 0) {
        const waits = limitWaitsByTurnAttempt.get(turnAttemptKey) ?? [];
        waits.push({ startMs: time, durationMs: waitMs });
        limitWaitsByTurnAttempt.set(turnAttemptKey, waits);
      }
    } else if (isLimitWaitBypassEvent(record)) {
      clampLimitWaitsAt(limitWaitsByTurnAttempt.get(turnAttemptKey), time);
    }
    if (durationSpanActivity) {
      const attemptThreadKey = `${turnAttemptKey}\0${eventThreadId(record) ?? ""}`;
      if (time > latestEventTime) {
        latestEventTime = time;
        latestAttemptThreadKeys.clear();
        latestAttemptThreadKeys.add(attemptThreadKey);
      } else if (time === latestEventTime) {
        latestAttemptThreadKeys.add(attemptThreadKey);
      }
      const threadSpan = spansByTurnAttemptThread.get(attemptThreadKey) ?? {
        turn,
        attemptIndex,
        first: time,
        last: time,
        events: [],
      };
      threadSpan.first = Math.min(threadSpan.first, time);
      threadSpan.last = Math.max(threadSpan.last, time);
      threadSpan.events.push({ ...record, time });
      spansByTurnAttemptThread.set(attemptThreadKey, threadSpan);
      if (TURN_LIFECYCLE.isFailureEvent(record)) {
        openCommandsByTurnAttemptThread.set(attemptThreadKey, 0);
      } else if (isTimedWorkStartEvent(record)) {
        openCommandsByTurnAttemptThread.set(
          attemptThreadKey,
          (openCommandsByTurnAttemptThread.get(attemptThreadKey) ?? 0) + 1,
        );
      } else if (isTimedWorkEndEvent(record)) {
        openCommandsByTurnAttemptThread.set(
          attemptThreadKey,
          Math.max(0, (openCommandsByTurnAttemptThread.get(attemptThreadKey) ?? 0) - 1),
        );
      }
    }

    if (isCodexTimingActivity(record)) {
      const timing = sessionTimingByTurnAttempt.get(turnAttemptKey) ?? {
        turn,
        attemptIndex,
        durationMs: 0,
        hasTaskComplete: false,
        goalTimeUsedMs: 0,
        sessionFirstMs: null,
        sessionLastMs: null,
      };
      timing.sessionFirstMs = timing.sessionFirstMs == null ? time : Math.min(timing.sessionFirstMs, time);
      timing.sessionLastMs = timing.sessionLastMs == null ? time : Math.max(timing.sessionLastMs, time);
      if (record.eventType === "codex.task_complete") {
        const durationMs = Number(record.event?.durationMs ?? 0);
        if (Number.isFinite(durationMs) && durationMs > 0) {
          timing.durationMs += durationMs;
          timing.hasTaskComplete = true;
        }
      } else if (record.eventType === "codex.thread_goal_updated") {
        const timeUsedSeconds = Number(record.event?.timeUsedSeconds ?? 0);
        if (Number.isFinite(timeUsedSeconds) && timeUsedSeconds > 0) {
          timing.goalTimeUsedMs = Math.max(timing.goalTimeUsedMs, timeUsedSeconds * 1000);
        }
      }
      sessionTimingByTurnAttempt.set(turnAttemptKey, timing);
    }

    if (record.eventType === "ralph.phase-status") {
      const lifecycle = ralphLifecycleByTurnAttempt.get(turnAttemptKey) ?? {
        turn,
        attemptIndex,
        startMs: null,
        checkedMs: null,
      };
      if (record.event?.action === "turn-start") {
        lifecycle.startMs = lifecycle.startMs == null ? time : Math.max(lifecycle.startMs, time);
        if (lifecycle.checkedMs != null && lifecycle.checkedMs < lifecycle.startMs) {
          lifecycle.checkedMs = null;
        }
      } else if (record.event?.action === "checked") {
        lifecycle.checkedMs = lifecycle.checkedMs == null ? time : Math.max(lifecycle.checkedMs, time);
      }
      ralphLifecycleByTurnAttempt.set(turnAttemptKey, lifecycle);
    }
  }
  if (includeOpenCommandTail) {
    for (const [attemptThreadKey, openCommands] of openCommandsByTurnAttemptThread.entries()) {
      if (openCommands <= 0 || !latestAttemptThreadKeys.has(attemptThreadKey)) {
        continue;
      }
      const threadSpan = spansByTurnAttemptThread.get(attemptThreadKey);
      if (threadSpan) {
        threadSpan.last = Math.max(threadSpan.last, nowMs);
      }
      const [turn, attemptIndex] = attemptThreadKey.split("\0");
      const timing = sessionTimingByTurnAttempt.get(`${turn}\0${attemptIndex}`);
      if (timing && timing.sessionLastMs != null) {
        timing.sessionLastMs = Math.max(timing.sessionLastMs, nowMs);
      }
    }
  }
  const attemptDurations = new Map();
  for (const [attemptThreadKey, threadSpan] of spansByTurnAttemptThread.entries()) {
    const key = `${threadSpan.turn}\0${threadSpan.attemptIndex}`;
    const durationMs = activeEventDurationMs(threadSpan.events, {
      includeOpenCommandTail: includeOpenCommandTail && latestAttemptThreadKeys.has(attemptThreadKey),
      nowMs,
    });
    attemptDurations.set(key, (attemptDurations.get(key) ?? 0) + durationMs);
  }
  for (const [key, lifecycle] of ralphLifecycleByTurnAttempt.entries()) {
    if (sessionTimingByTurnAttempt.has(key)) {
      continue;
    }
    if (
      Number.isFinite(lifecycle.startMs) &&
      Number.isFinite(lifecycle.checkedMs) &&
      lifecycle.checkedMs >= lifecycle.startMs
    ) {
      attemptDurations.set(
        key,
        subtractLimitWaitOverlap(
          lifecycle.checkedMs - lifecycle.startMs,
          lifecycle.startMs,
          lifecycle.checkedMs,
          limitWaitsByTurnAttempt.get(key),
        ),
      );
    }
  }
  for (const [key, timing] of sessionTimingByTurnAttempt.entries()) {
    let durationMs = 0;
    if (timing.durationMs > 0) {
      durationMs = Math.max(durationMs, timing.durationMs);
    }
    if (timing.goalTimeUsedMs > 0) {
      durationMs = Math.max(
        durationMs,
        subtractLimitWaitOverlap(
          timing.goalTimeUsedMs,
          timing.sessionFirstMs,
          timing.sessionLastMs,
          limitWaitsByTurnAttempt.get(key),
        ),
      );
    }
    if (timing.sessionFirstMs != null && timing.sessionLastMs != null) {
      durationMs = Math.max(
        durationMs,
        subtractLimitWaitOverlap(
          Math.max(0, timing.sessionLastMs - timing.sessionFirstMs),
          timing.sessionFirstMs,
          timing.sessionLastMs,
          limitWaitsByTurnAttempt.get(key),
        ),
      );
    }
    if (durationMs > 0) {
      attemptDurations.set(
        key,
        timing.hasTaskComplete ? durationMs : Math.max(attemptDurations.get(key) ?? 0, durationMs),
      );
    }
  }
  const totalByTurn = new Map();
  for (const [key, durationMs] of attemptDurations.entries()) {
    const turn = Number(key.split("\0", 1)[0]);
    if (Number.isFinite(turn)) {
      totalByTurn.set(turn, (totalByTurn.get(turn) ?? 0) + durationMs);
    }
  }
  for (const [turn, durationMs] of totalByTurn.entries()) {
    const span = map.get(turn);
    if (span) {
      span.durationMs = durationMs;
    }
  }
  return map;
}

function subtractLimitWaitOverlap(durationMs, spanStartMs, spanEndMs, waits) {
  if (!Number.isFinite(durationMs) || durationMs <= 0 || !Array.isArray(waits) || !waits.length) {
    return Math.max(0, durationMs || 0);
  }
  if (!Number.isFinite(spanStartMs) || !Number.isFinite(spanEndMs) || spanEndMs <= spanStartMs) {
    return Math.max(0, durationMs);
  }
  const intervals = [];
  for (const wait of waits) {
    const waitStartMs = Number(wait?.startMs);
    const waitDurationMs = Number(wait?.durationMs);
    if (!Number.isFinite(waitStartMs) || !Number.isFinite(waitDurationMs) || waitDurationMs <= 0) {
      continue;
    }
    const start = Math.max(spanStartMs, waitStartMs);
    const end = Math.min(spanEndMs, waitStartMs + waitDurationMs);
    if (end > start) {
      intervals.push([start, end]);
    }
  }
  if (!intervals.length) {
    return Math.max(0, durationMs);
  }
  intervals.sort((a, b) => a[0] - b[0]);
  let waitedMs = 0;
  let [curStart, curEnd] = intervals[0];
  for (let i = 1; i < intervals.length; i += 1) {
    const [start, end] = intervals[i];
    if (start <= curEnd) {
      curEnd = Math.max(curEnd, end);
    } else {
      waitedMs += curEnd - curStart;
      curStart = start;
      curEnd = end;
    }
  }
  waitedMs += curEnd - curStart;
  return Math.max(0, durationMs - waitedMs);
}

function clampLimitWaitsAt(waits, timeMs) {
  if (!Array.isArray(waits) || !Number.isFinite(timeMs)) {
    return;
  }
  for (const wait of waits) {
    if (wait && Number.isFinite(wait.startMs) && Number.isFinite(wait.durationMs) &&
        wait.startMs <= timeMs && wait.startMs + wait.durationMs > timeMs) {
      wait.durationMs = Math.max(0, timeMs - wait.startMs);
    }
  }
}

function buildTurnAttemptWindows(records) {
  const attempts = new Map();
  const starts = records
    .filter((record) => isTurnAttemptBoundaryRecord(record) &&
      Number.isInteger(displayTurnForRecord(record)))
    .map((record) => ({
      turn: displayTurnForRecord(record),
      startMs: Date.parse(record.recordedAt ?? ""),
    }))
    .filter((entry) => Number.isFinite(entry.startMs))
    .sort((left, right) => left.startMs - right.startMs);

  for (const start of starts) {
    const list = attempts.get(start.turn) ?? [];
    const previous = list[list.length - 1];
    if (previous && previous.endMs == null) {
      previous.endMs = start.startMs;
    }
    list.push({
      index: list.length,
      startMs: start.startMs,
      endMs: null,
    });
    attempts.set(start.turn, list);
  }
  return attempts;
}

function isTurnAttemptBoundaryRecord(record) {
  return record?.eventType === "ralph.turn-restart" ||
    (record?.eventType === "ralph.phase-status" && record.event?.action === "turn-start");
}

function findTurnAttemptIndex(attempts, turn, time) {
  const list = attempts.get(turn);
  if (!list?.length) {
    return 0;
  }
  let selected = list[0];
  for (const attempt of list) {
    if (time >= attempt.startMs && (attempt.endMs == null || time < attempt.endMs)) {
      return attempt.index;
    }
    if (time >= attempt.startMs) {
      selected = attempt;
    }
  }
  return selected.index;
}

function isCodexTimingActivity(record) {
  if (isUsageBaselineRecord(record)) {
    return false;
  }
  return record.eventType === "codex.session.token_count" ||
    record.eventType === "codex.task_complete" ||
    record.eventType === "codex.thread_goal_updated";
}

function isDurationSpanActivity(record) {
  if (isUsageBaselineRecord(record)) {
    return false;
  }
  return true;
}

function isLimitWaitEvent(record) {
  return record?.eventType === "claude.limit_wait" || record?.eventType === "ralph.limit_wait";
}

function isLimitWaitBypassEvent(record) {
  return record?.eventType === "ralph.limit_wait_bypassed";
}

function durationText(span) {
  if (!span) return "";
  const milliseconds = Number.isFinite(span.durationMs)
    ? span.durationMs
    : span.first != null && span.last != null
      ? span.last - span.first
      : 0;
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  if (minutes < 60) return `${minutes}m ${remainingSeconds}s`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return `${hours}h ${remainingMinutes}m`;
}

function activeEventDurationMs(records, options = {}) {
  const includeOpenCommandTail = options.includeOpenCommandTail !== false;
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const events = records
    .map((record) => ({ record, time: Date.parse(record.recordedAt ?? "") }))
    .filter((entry) => Number.isFinite(entry.time))
    .sort((a, b) => a.time - b.time);
  let durationMs = 0;
  let openCommands = 0;

  for (let i = 0; i < events.length; i += 1) {
    const record = events[i].record;
    if (TURN_LIFECYCLE.isFailureEvent(record)) {
      openCommands = 0;
    } else if (isTimedWorkStartEvent(record)) {
      openCommands += 1;
    } else if (isTimedWorkEndEvent(record)) {
      openCommands = Math.max(0, openCommands - 1);
    }

    const next = events[i + 1];
    if (!next) {
      continue;
    }
    const gap = Math.max(0, next.time - events[i].time);
    if (openCommands > 0 || gap <= ACTIVE_EVENT_GAP_MS) {
      durationMs += gap;
    }
  }
  const last = events.at(-1);
  if (includeOpenCommandTail && openCommands > 0 && last) {
    durationMs += Math.max(0, nowMs - last.time);
  }

  return durationMs;
}

function isCommandStartEvent(record) {
  return record.eventType === "item.started" &&
    record.event?.item?.type === "command_execution";
}

function isCommandEndEvent(record) {
  return record.eventType === "item.completed" &&
    record.event?.item?.type === "command_execution";
}

function isTimedWorkStartEvent(record) {
  return isCommandStartEvent(record) ||
    (record.eventType === "item.started" && record.event?.item?.type === "subagent");
}

function isTimedWorkEndEvent(record) {
  return isCommandEndEvent(record) ||
    (record.eventType === "item.completed" && record.event?.item?.type === "subagent");
}

function fmtInt(n) {
  return Math.round(Number(n) || 0).toLocaleString();
}

function fmtUsd(value) {
  if (!Number.isFinite(value)) return "n/a";
  if (value > 0 && value < 0.01) return `$${value.toFixed(4)}`;
  if (value < 1) return `$${value.toFixed(3)}`;
  return `$${value.toFixed(2)}`;
}

function inferPriceModel(run = null) {
  const text = run
    ? `${run.id ?? ""} ${run.label ?? ""}`.toLowerCase()
    : `${state.selectedRun ?? ""} ${runSelect.selectedOptions?.[0]?.textContent ?? ""}`.toLowerCase();
  return [...API_PRICE_RATES.keys()]
    .sort((a, b) => b.length - a.length)
    .find((model) => text.includes(model)) ??
    API_PRICE_MODEL_ALIASES.find(([pattern]) => pattern.test(text))?.[1] ??
    null;
}

function normalizeUsage(usage) {
  if (MODEL_PRICING?.normalizeUsage) {
    return MODEL_PRICING.normalizeUsage(usage);
  }
  if (!usage || typeof usage !== "object") return null;
  const input = usage.input_tokens ?? usage.promptTokenCount ?? 0;
  const cached = usage.cached_input_tokens ?? usage.cachedContentTokenCount ?? 0;
  const output =
    usage.output_tokens ??
    ((usage.candidatesTokenCount ?? 0) + (usage.thoughtsTokenCount ?? 0));
  const reasoning =
    usage.reasoning_output_tokens ??
    usage.thinking_output_tokens ??
    usage.thoughtsTokenCount ??
    0;
  const total = usage.total_tokens ?? usage.totalTokenCount ?? input + output;
  const costUsd = Number(usage.cost_usd ?? usage.total_cost_usd) || 0;
  return {
    input_tokens: Math.max(0, input),
    cached_input_tokens: Math.max(0, cached),
    output_tokens: Math.max(0, output),
    reasoning_output_tokens: Math.max(0, reasoning),
    total_tokens: Math.max(0, total),
    cost_usd: Math.max(0, costUsd),
  };
}

function emptyUsage() {
  return {
    input_tokens: 0,
    cached_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: 0,
    cost_usd: 0,
  };
}

function hasTokenUsage(usage) {
  return Boolean(
    usage &&
      (usage.input_tokens ||
        usage.cached_input_tokens ||
        usage.output_tokens ||
        usage.reasoning_output_tokens ||
        usage.total_tokens),
  );
}

function addUsage(left, right) {
  if (MODEL_PRICING?.addUsage) {
    return MODEL_PRICING.addUsage(left, right);
  }
  const a = normalizeUsage(left) ?? emptyUsage();
  const b = normalizeUsage(right) ?? emptyUsage();
  return {
    input_tokens: a.input_tokens + b.input_tokens,
    cached_input_tokens: a.cached_input_tokens + b.cached_input_tokens,
    output_tokens: a.output_tokens + b.output_tokens,
    reasoning_output_tokens: a.reasoning_output_tokens + b.reasoning_output_tokens,
    total_tokens: a.total_tokens + b.total_tokens,
    cost_usd: (a.cost_usd ?? 0) + (b.cost_usd ?? 0),
  };
}

function subtractUsage(current, previous) {
  const a = normalizeUsage(current) ?? emptyUsage();
  const b = normalizeUsage(previous) ?? emptyUsage();
  return {
    input_tokens: Math.max(0, a.input_tokens - b.input_tokens),
    cached_input_tokens: Math.max(0, a.cached_input_tokens - b.cached_input_tokens),
    output_tokens: Math.max(0, a.output_tokens - b.output_tokens),
    reasoning_output_tokens: Math.max(0, a.reasoning_output_tokens - b.reasoning_output_tokens),
    total_tokens: Math.max(0, a.total_tokens - b.total_tokens),
    cost_usd: Math.max(0, (a.cost_usd ?? 0) - (b.cost_usd ?? 0)),
  };
}

function usageDelta(current, previous) {
  if (!previous || usageCounterReset(current, previous)) {
    return normalizeUsage(current);
  }
  return subtractUsage(current, previous);
}

function usageCounterReset(current, previous) {
  const a = normalizeUsage(current);
  const b = normalizeUsage(previous);
  if (!a || !b) {
    return false;
  }
  // Only treat a genuine session restart (the cumulative counter collapsing
  // back toward a fresh start) as a reset. Some providers correct a live
  // estimate *downward* at turn end — e.g. Claude's result event reconciles the
  // summed per-step cache reads, so input_tokens dips while the running total
  // stays high. Counting that small dip as a reset makes usageDelta() re-add the
  // entire cumulative counter as one turn's delta, inflating run totals
  // quadratically (hundreds of millions / billions of "uncached" tokens).
  return a.total_tokens * 2 < b.total_tokens;
}

function usageWithCompletedCost(liveUsage, completedUsage) {
  const live = normalizeUsage(liveUsage);
  const completed = normalizeUsage(completedUsage);
  if (!hasTokenUsage(live)) {
    return completed;
  }
  if (completed?.cost_usd > 0 && sameTokenUsage(live, completed)) {
    return { ...live, cost_usd: completed.cost_usd };
  }
  return live;
}

function sameTokenUsage(left, right) {
  const a = normalizeUsage(left);
  const b = normalizeUsage(right);
  return Boolean(
    a &&
      b &&
      a.input_tokens === b.input_tokens &&
      a.cached_input_tokens === b.cached_input_tokens &&
      a.output_tokens === b.output_tokens &&
      a.reasoning_output_tokens === b.reasoning_output_tokens &&
      a.total_tokens === b.total_tokens,
  );
}

function normalizeShapeUsage(shapeUsage) {
  const usage = normalizeUsage(shapeUsage?.usage);
  if (!usage) {
    return null;
  }
  return {
    ...shapeUsage,
    runCount: Number.isFinite(shapeUsage?.runCount) ? shapeUsage.runCount : 0,
    threadCount: Number.isFinite(shapeUsage?.threadCount) ? shapeUsage.threadCount : 0,
    durationMs: Number.isFinite(shapeUsage?.durationMs) ? shapeUsage.durationMs : 0,
    totalDurationMs: shapeUsageTotalAgentDurationMs(shapeUsage),
    usage,
  };
}

function shapeUsageTotalAgentDurationMs(shapeUsage) {
  const active = Number.isFinite(shapeUsage?.durationMs) ? Math.max(0, shapeUsage.durationMs) : 0;
  return Number.isFinite(shapeUsage?.totalDurationMs)
    ? Math.max(active, shapeUsage.totalDurationMs) : null;
}

function tokenCountRecords(records) {
  return records
    .filter((record) => record.eventType === "codex.session.token_count" && record.event?.usage)
    .sort((a, b) => String(a.recordedAt ?? "").localeCompare(String(b.recordedAt ?? "")));
}

function tokenCountThreadKey(record) {
  const threadId = eventThreadId(record) ?? "";
  if (record.event?.counter_id) return `${threadId}\u0000${record.event.counter_id}`;
  return record.event?.counter_scope === "turn"
    ? `${threadId}\u0000${displayTurnForRecord(record) ?? ""}`
    : threadId;
}

function eventThreadId(record) {
  return record?.threadId ??
    record?.event?.thread_id ??
    record?.event?.threadId ??
    record?.event?.goal?.threadId ??
    null;
}

function isUsageBaselineRecord(record) {
  return record?.eventType === "codex.session.token_count" &&
    (record?.event?.baseline === true || record?._usageBaseline === true);
}

function latestCumulativeUsage(records, rootModel = null) {
  // buildUsageMap merges token_count-derived turns with turn.completed
  // fallback turns, so summing it covers mixed-provenance runs.
  let total = emptyUsage();
  for (const usage of buildUsageMap(records, rootModel).values()) {
    total = addUsage(total, usage);
  }
  return hasTokenUsage(total) ? total : null;
}

function apiCostEstimate(usage, model) {
  if (MODEL_PRICING?.estimateCost) {
    return MODEL_PRICING.estimateCost(usage, model);
  }
  const normalized = normalizeUsage(usage);
  if (!normalized) return null;
  const rates = model ? API_PRICE_RATES.get(model) : null;
  const estimate = rates
    ? (Math.max(0, normalized.input_tokens - Math.min(normalized.cached_input_tokens, normalized.input_tokens)) * rates.input +
        Math.min(normalized.cached_input_tokens, normalized.input_tokens) * rates.cachedInput +
        normalized.output_tokens * rates.output) /
      1_000_000
    : null;
  // Prefer provider-reported cost when present. Claude turn results can report
  // substantially lower actual cost than a rough rate-card estimate from the
  // live token counters.
  const actual = normalized.cost_usd > 0 ? normalized.cost_usd : null;
  if (actual != null) {
    return actual;
  }
  return estimate;
}

function costEstimateText(usage, model, options = {}) {
  const estimate = apiCostEstimate(usage, model);
  if (estimate == null) {
    return model ? `${model}: n/a` : "n/a";
  }
  const prefix = options.includeModel && model ? `${model} ` : "";
  return `${prefix}${fmtUsd(estimate)}`;
}

function shortModelName(model) {
  const match = String(model ?? "").match(/^gpt-([\d.]+)-(astra|sol|terra|luna)$/i);
  if (match) {
    const family = match[2][0].toUpperCase() + match[2].slice(1).toLowerCase();
    return `${family} ${match[1]}`;
  }
  return String(model ?? "model");
}

function modelUsageBreakdown(usage, fallbackModel = null) {
  const entries = MODEL_PRICING?.costBreakdown?.(usage, fallbackModel) ?? [];
  return entries
    .filter((entry) => Number.isFinite(entry?.cost_usd))
    .sort((left, right) => {
      if (left.model === fallbackModel) return -1;
      if (right.model === fallbackModel) return 1;
      return String(left.model).localeCompare(String(right.model));
    });
}

function modelUsageBreakdownText(usage, fallbackModel = null, options = {}) {
  const entries = modelUsageBreakdown(usage, fallbackModel);
  if (entries.length < 2) return "";
  return entries.map((entry) => {
    const label = shortModelName(entry.model);
    const cost = fmtUsd(entry.cost_usd);
    if (!options.detailed) return `${label} ${cost}`;
    const cached = Math.min(entry.cached_input_tokens, entry.input_tokens);
    const uncached = Math.max(0, entry.input_tokens - cached);
    return `${label} ${cost} (${fmtInt(uncached)} in, ${fmtInt(cached)} cached, ${fmtInt(entry.output_tokens)} out)`;
  }).join(options.detailed ? " / " : " + ");
}

function usageSummaryText(usage, model, options = {}) {
  const normalized = normalizeUsage(usage);
  if (!normalized) return "";
  const cached = Math.min(normalized.cached_input_tokens, normalized.input_tokens);
  const uncachedInput = Math.max(0, normalized.input_tokens - cached);
  const primaryTokens = uncachedInput + normalized.output_tokens;
  const duration = Number.isFinite(options.durationMs) && options.durationMs > 0
    ? durationText({ durationMs: options.durationMs })
    : "";
  const explicitCost = Number(options.costUsd);
  let cost = Number.isFinite(explicitCost)
    ? `${options.includeModel && model ? `${model} ` : ""}${fmtUsd(explicitCost)}`
    : costEstimateText(normalized, model, { includeModel: options.includeModel });
  const breakdown = options.includeModelBreakdown
    ? modelUsageBreakdownText(normalized, model)
    : "";
  if (breakdown && cost !== "n/a") {
    cost = `${fmtUsd(Number.isFinite(explicitCost) ? explicitCost : apiCostEstimate(normalized, model))} (${breakdown})`;
  }
  const parts = [];
  if (duration) {
    parts.push(Number.isFinite(options.totalDurationMs) ? `${duration} active` : duration);
  }
  if (Number.isFinite(options.totalDurationMs)) {
    parts.push(`${durationText({ durationMs: options.totalDurationMs })} total agent time`);
  }
  parts.push(`${fmtInt(primaryTokens)} uncached tok`);
  if (cost !== "n/a") {
    parts.push(cost);
  }

  const details = [
    `${fmtInt(uncachedInput)} in`,
    `${fmtInt(normalized.output_tokens)} out`,
  ];
  if (cached) {
    details.push(`${fmtInt(cached)} cached`);
  }
  details.push(`${fmtInt(normalized.total_tokens)} total`);
  if (normalized.reasoning_output_tokens) {
    details.push(`${fmtInt(normalized.reasoning_output_tokens)} thinking`);
  }
  if (options.suffix) {
    details.push(options.suffix);
  }

  if (options.compact) {
    return `${parts.join(" / ")} (${details.join(", ")})`;
  }
  return `${parts.join(" / ")} <span class="muted">(${escapeHtml(details.join(", "))})</span>`;
}

function fullUsageText(usage, options = {}) {
  const normalized = normalizeUsage(usage);
  if (!normalized) return "";
  const cached = Math.min(normalized.cached_input_tokens, normalized.input_tokens);
  const uncached = Math.max(0, normalized.input_tokens - cached);
  const parts = [
    `${fmtInt(uncached + normalized.output_tokens)} uncached tok`,
    `${fmtInt(uncached)} in`,
  ];
  if (cached) {
    parts.push(`${fmtInt(cached)} cached`);
  }
  parts.push(`${fmtInt(normalized.output_tokens)} out`);
  if (normalized.reasoning_output_tokens) {
    parts.push(`${fmtInt(normalized.reasoning_output_tokens)} thinking`);
  }
  if (options.includeCost) {
    const cost = costEstimateText(normalized, options.model);
    if (cost !== "n/a") parts.push(cost);
  }
  return parts.join(" / ");
}

function buildUsageMap(records, rootModel = null) {
  const map = new Map();
  const tokenRecords = tokenCountRecords(records);
  const threadModels = usageThreadModels(records, rootModel);
  const coveredThreadTurns = new Set();
  // Turns covered by token_count records; other turns (e.g. recorded before a
  // provider emitted live token counts) fall back to turn.completed usage.
  const tokenTurns = new Set();
  if (tokenRecords.length) {
    const previousByThread = new Map();
    for (const record of tokenRecords) {
      const current = normalizeUsage(record.event.usage);
      const threadId = tokenCountThreadKey(record);
      if (isUsageBaselineRecord(record)) {
        previousByThread.set(threadId, current);
        continue;
      }
      const previous = previousByThread.get(threadId) ?? null;
      const delta = attributeUsageToModel(
        usageDelta(current, previous),
        threadModels.get(threadId) ?? rootModel,
      );
      previousByThread.set(threadId, current);
      if (!hasTokenUsage(delta)) continue;
      const turn = displayTurnForRecord(record);
      map.set(turn, addUsage(map.get(turn), delta));
      tokenTurns.add(turn);
      coveredThreadTurns.add(`${turn}\u0000${threadId}`);
    }
  }

  for (const r of records) {
    // Terminal records can report usage even if the provider attempt failed.
    if ((r.eventType === "turn.completed" || r.eventType === "turn.failed") && r.event?.usage) {
      const turn = displayTurnForRecord(r);
      const threadId = eventThreadId(r) ?? "";
      const usage = attributeUsageToModel(
        r.event.usage,
        threadModels.get(threadId) ?? rootModel,
      );
      if (tokenTurns.has(turn)) {
        map.set(turn, usageWithCompletedCost(map.get(turn), usage));
        continue;
      }
      map.set(turn, addUsage(map.get(turn), usage));
    }
    // Gemini: finished events have usageMetadata — accumulate per turn
    if (r.eventType === "finished" && r.event?.value?.usageMetadata) {
      const turn = displayTurnForRecord(r);
      if (tokenTurns.has(turn)) continue;
      const gm = r.event.value.usageMetadata;
      const prev = map.get(turn);
      const usage = attributeUsageToModel(gm, rootModel);
      if (prev && prev._gemini) {
        // Accumulate across multiple finished events in same turn
        map.set(turn, { ...addUsage(prev, usage), _gemini: true });
      } else if (!prev) {
        map.set(turn, {
          _gemini: true,
          ...usage,
        });
      }
    }
  }

  // Native Codex child token counters live in the child rollout, not the Ralph
  // event log. The synthesized completion carries the same cumulative usage and
  // its actual model. Include it unless detailed trajectory loading already
  // supplied token_count records for that child and turn.
  const completedChildren = new Set();
  for (const record of records) {
    const item = record.event?.item;
    if (
      record.eventType !== "item.completed" ||
      item?.type !== "subagent" ||
      !item.usage
    ) {
      continue;
    }
    const turn = displayTurnForRecord(record);
    const threadId = String(item.agent_thread_id ?? item.id ?? "");
    const childKey = `${turn}\u0000${threadId}`;
    if (!threadId || completedChildren.has(childKey) || coveredThreadTurns.has(childKey)) {
      continue;
    }
    completedChildren.add(childKey);
    map.set(
      turn,
      addUsage(map.get(turn), attributeUsageToModel(item.usage, item.model)),
    );
  }
  return map;
}

function usageThreadModels(records, rootModel = null) {
  const models = new Map();
  for (const record of records ?? []) {
    const item = record.event?.item;
    if (item?.type === "subagent") {
      const threadId = String(item.agent_thread_id ?? item.id ?? "");
      if (threadId && item.model) models.set(threadId, item.model);
      const parentThreadId = String(item.parent_thread_id ?? record.threadId ?? "");
      if (parentThreadId && rootModel && !models.has(parentThreadId)) {
        models.set(parentThreadId, rootModel);
      }
      continue;
    }
    const threadId = eventThreadId(record);
    if (threadId && rootModel && !models.has(threadId)) {
      models.set(threadId, rootModel);
    }
  }
  return models;
}

function attributeUsageToModel(usage, model) {
  if (MODEL_PRICING?.attributeUsage) {
    return MODEL_PRICING.attributeUsage(usage, model);
  }
  return normalizeUsage(usage);
}

function buildTestStatusMap(records) {
  const map = new Map();
  const ralphStatusTurns = new Set();
  const stageTotalAnchors = buildStageTotalAnchors(records);
  for (const r of records) {
    if (r.eventType === "ralph.test-status" && r.event?.testStatus) {
      const turn = displayTurnForRecord(r);
      map.set(turn, anchorTestStatusTotals(r.event.testStatus, stageTotalAnchors));
      ralphStatusTurns.add(turn);
    } else if (r.eventType === "ralph.phase-status" && r.event?.phaseStatus?.testStatus) {
      const turn = displayTurnForRecord(r);
      map.set(turn, anchorTestStatusTotals(r.event.phaseStatus.testStatus, stageTotalAnchors));
      ralphStatusTurns.add(turn);
    }
  }
  for (const r of records) {
    const item = r.event?.item;
    if (r.eventType !== "item.completed" || item?.type !== "command_execution") {
      continue;
    }
    const derived = deriveTestStatusFromCommand(r);
    if (!derived) {
      continue;
    }
    const turn = displayTurnForRecord(r);
    if (ralphStatusTurns.has(turn)) {
      continue;
    }
    map.set(turn, mergeTestStatus(map.get(turn), anchorTestStatusTotals(derived, stageTotalAnchors)));
  }
  return map;
}

function buildPhaseStatusMap(records) {
  const map = new Map();
  const started = new Map();
  const successfulTests = new Map();
  for (const r of records) {
    const candidate = phaseStatusCandidateFromRecord(r);
    if (candidate) {
      const turn = displayTurnForRecord(r);
      // The ladder can run several more checks under this number without
      // another provider turn. Preserve the phase the worker actually ran.
      if (candidate.action === "turn-start") started.set(turn, candidate.status);
      const owner = started.get(turn);
      if (candidate.action === "repair-required" ||
          (owner && (candidate.status.stage !== owner.stage || candidate.status.phase !== owner.phase))) {
        continue;
      }
      const previous = map.get(turn);
      if (!previous || phaseStatusCandidateIsNewer(candidate, previous)) {
        map.set(turn, candidate);
      }
    }
    if (r.eventType === "ralph.test-status") {
      const target = successfulTestStatusTarget(r.event?.testStatus);
      if (target) {
        const turn = displayTurnForRecord(r);
        if (!successfulTests.has(turn)) {
          successfulTests.set(turn, new Set());
        }
        successfulTests.get(turn).add(phaseTargetKey(target));
      }
    }
  }
  synthesizeAdvancedPhaseCompletions(map, successfulTests);
  return new Map([...map.entries()].map(([turn, candidate]) => [turn, candidate.status]));
}

function latestPhaseStatus(records) {
  let selectedTurn = null;
  let selectedStatus = null;
  let selectedTime = 0;
  let selectedPriority = 0;
  for (const r of records) {
    const candidate = phaseStatusCandidateFromRecord(r);
    if (!candidate) {
      continue;
    }
    if (
      !selectedStatus ||
      candidate.time > selectedTime ||
      (candidate.time === selectedTime && candidate.priority >= selectedPriority)
    ) {
      selectedTurn = displayTurnForRecord(r);
      selectedStatus = candidate.status;
      selectedTime = candidate.time;
      selectedPriority = candidate.priority;
    }
  }
  return selectedStatus == null ? null : { turn: selectedTurn, status: selectedStatus };
}

function phaseStatusCandidateFromRecord(record) {
  const time = sortableRecordTime(record);
  if (record.eventType === "ralph.phase-status" && record.event?.phaseStatus) {
    return {
      priority: 2,
      status: record.event.phaseStatus,
      action: record.event.action ?? null,
      time,
    };
  }
  if (record.eventType === "ralph.prompt") {
    const inferred = inferPhaseStatusFromPrompt(record.event?.prompt);
    return inferred ? { priority: 1, status: inferred, action: null, time } : null;
  }
  return null;
}

function phaseStatusCandidateIsNewer(candidate, previous) {
  return (
    candidate.priority > previous.priority ||
    (candidate.priority === previous.priority && candidate.time >= previous.time)
  );
}

function sortableRecordTime(record) {
  const time = Date.parse(record?.recordedAt ?? "");
  return Number.isFinite(time) ? time : 0;
}

function synthesizeAdvancedPhaseCompletions(map, successfulTests) {
  for (const [turn, candidate] of map) {
    if (
      candidate.status?.allRequiredPassed ||
      candidate.action === "checked" ||
      !phaseAdvancedAfterTurn(turn, candidate.status, map)
    ) {
      continue;
    }
    const target = phaseStatusTarget(candidate.status);
    if (!target || !successfulTests.get(turn)?.has(phaseTargetKey(target))) {
      continue;
    }
    candidate.status = completedPhaseStatus(candidate.status);
  }
}

function phaseAdvancedAfterTurn(turn, status, map) {
  if (!Number.isInteger(turn)) {
    return false;
  }
  const nextTurn = [...map.keys()]
    .filter((candidateTurn) => Number.isInteger(candidateTurn) && candidateTurn > turn)
    .sort((a, b) => a - b)
    .at(0);
  if (nextTurn == null) {
    return false;
  }

  const currentTarget = phaseStatusTarget(status);
  const nextStatus = map.get(nextTurn)?.status;
  const nextTarget = phaseStatusTarget(nextStatus);
  if (!currentTarget || !nextTarget) {
    return false;
  }

  const currentStageNumber = stageNumber(currentTarget.stage);
  const nextStageNumber = stageNumber(nextTarget.stage);
  if (currentStageNumber != null && nextStageNumber != null && nextStageNumber > currentStageNumber) {
    return true;
  }

  return (
    nextTarget.stage === currentTarget.stage &&
    nextTarget.subset === currentTarget.subset &&
    cleanText(nextStatus?.phase) !== cleanText(status?.phase)
  );
}

function successfulTestStatusTarget(status) {
  if (!status?.allTestsPassed || status.exitCode !== 0) {
    return null;
  }
  const stage = normalizeStageName(status.targetStage ?? status.passingThrough);
  if (!stage) {
    return null;
  }
  return { stage, subset: normalizeOptionalText(status.targetSubset) };
}

function phaseStatusTarget(status) {
  const stage = normalizeStageName(
    status?.stage ??
    status?.testStatus?.targetStage ??
    status?.primaryCheck?.targetStage,
  );
  if (!stage) {
    return null;
  }
  return {
    stage,
    subset: normalizeOptionalText(
      status?.subset ??
      status?.testStatus?.targetSubset ??
      status?.primaryCheck?.targetSubset,
    ),
  };
}

function phaseTargetKey(target) {
  return `${target.stage}\0${target.subset}`;
}

function completedPhaseStatus(status) {
  const checks = (status.checks ?? []).map((check) => ({
    ...check,
    passed: true,
    exitCode: check.exitCode === 0 ? check.exitCode : 0,
  }));
  return {
    ...status,
    checks: checks.length > 0 ? checks : [{ name: "tests", required: true, passed: true, exitCode: 0 }],
    allRequiredPassed: true,
    failedRequiredChecks: [],
    inferredCompletion: true,
  };
}

function inferPhaseStatusFromPrompt(prompt) {
  const text = cleanText(prompt);
  if (!text) {
    return null;
  }
  const phase =
    text.match(/^- Current phase:\s*`([^`]+)`/m)?.[1] ??
    text.match(/^You are in the ([A-Za-z0-9._-]+) phase\b/m)?.[1] ??
    null;
  const stage =
    text.match(/^- Current stage:\s*`(pa\d+)`/m)?.[1] ??
    text.match(/^You are in the [A-Za-z0-9._-]+ phase for `(pa\d+)`/m)?.[1] ??
    null;
  const checkLine = text.match(/^Phase checks \(([^)]+)\):\s*(.+)$/m);
  const checkPhase = checkLine?.[1] ?? null;
  const checks = parsePhaseCheckLine(checkLine?.[2] ?? "");

  if (!phase && !checkPhase && !stage && checks.length === 0) {
    return null;
  }

  const failedRequiredChecks = checks.filter((check) => check.required && !check.passed);
  return {
    phase: phase ?? checkPhase ?? "unknown",
    stage,
    checks,
    allRequiredPassed: checks.length > 0 ? failedRequiredChecks.length === 0 : false,
    failedRequiredChecks,
    inferred: true,
  };
}

function parsePhaseCheckLine(line) {
  return String(line ?? "")
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const match = part.match(/^([A-Za-z0-9._-]+)\s+(pass|fail)\s+\((-?\d+)\)$/i);
      if (!match) {
        return null;
      }
      const passed = match[2].toLowerCase() === "pass";
      return {
        name: match[1],
        kind: null,
        required: true,
        primary: false,
        exitCode: Number.parseInt(match[3], 10),
        passed,
      };
    })
    .filter(Boolean);
}

function mergeTestStatus(existing, derived) {
  if (!existing) return derived;
  if ((existing.testsTotal ?? 0) === 0 && (derived.testsTotal ?? 0) > 0) {
    return { ...existing, ...derived };
  }
  if (derived.allTestsPassed && !existing.allTestsPassed) {
    return { ...existing, ...derived };
  }
  if ((derived.testsTotal ?? 0) >= (existing.testsTotal ?? 0)) {
    return { ...existing, ...derived };
  }
  return existing;
}

function buildStageTotalAnchors(records) {
  const anchors = new Map();
  const prefixTotals = new Map();
  for (const record of records) {
    for (const status of testStatusesFromRecord(record)) {
      const prefix = TEST_STATUS_SUMMARY?.passingPrefixTotal(status);
      if (prefix && prefix.total > (prefixTotals.get(prefix.stage) ?? 0)) {
        prefixTotals.set(prefix.stage, prefix.total);
      }
    }
  }
  for (const record of records) {
    for (const status of testStatusesFromRecord(record)) {
      addStageTotalAnchorsFromStatus(anchors, status, prefixTotals);
    }
  }
  // Historical inferred totals can include excluded fixture populations. A
  // later verified report describes the actual suite, even when it is smaller.
  for (const record of records) {
    for (const status of testStatusesFromRecord(record)) {
      if (!isFullStageTestStatus(status) || parseAgentTestCommand(status.command ?? "")?.hasSubset) continue;
      for (const stage of status?.stages ?? []) {
        if (stage?.totalFromReport === true && finitePositiveNumber(stage.total)) {
          anchors.set(stage.name, stage.total);
        }
      }
    }
  }
  return anchors;
}

function testStatusesFromRecord(record) {
  const statuses = [];
  if (record.event?.testStatus) {
    statuses.push(record.event.testStatus);
  }
  if (record.event?.phaseStatus?.testStatus) {
    statuses.push(record.event.phaseStatus.testStatus);
  }
  for (const check of record.event?.phaseStatus?.checks ?? []) {
    if (check?.testStatus) {
      statuses.push(check.testStatus);
    }
  }
  return statuses;
}

function addStageTotalAnchorsFromStatus(anchors, status, prefixTotals) {
  if (!isFullStageTestStatus(status)) {
    return;
  }
  const stages = Array.isArray(status?.stages) ? status.stages : [];
  for (const stage of stages) {
    if (stage?.status === "pass" && finitePositiveNumber(stage.total) && stage.passed === stage.total) {
      updateStageTotalAnchor(anchors, stage.name, stage.total);
    }
  }
  addInferredStageTotalAnchor(anchors, status, prefixTotals);
}

function addInferredStageTotalAnchor(anchors, status, prefixTotals) {
  const inferred = TEST_STATUS_SUMMARY?.inferStageTotal(status, prefixTotals);
  if (inferred) {
    updateStageTotalAnchor(anchors, inferred.stage, inferred.total);
  }
}

function updateStageTotalAnchor(anchors, stage, total) {
  const normalized = normalizeStageName(stage);
  if (!normalized || !Number.isFinite(total) || total <= 0) {
    return;
  }
  const previous = anchors.get(normalized) ?? 0;
  if (total > previous) {
    anchors.set(normalized, total);
  }
}

function anchorTestStatusTotals(status, anchors) {
  if (!status || !isFullStageTestStatus(status) || !(anchors instanceof Map) || anchors.size === 0) {
    return status;
  }
  const stages = Array.isArray(status.stages) ? status.stages : [];
  // Counted single-stage reports already describe the complete run. A larger
  // historical hint must not turn 213/219 into 213-419/425.
  if (status.reportSummaryHasCounts === true && stages.length === 1 &&
      finitePositiveNumber(status.testsTotal) && stages[0].total === status.testsTotal) {
    return status;
  }
  let changed = false;
  const anchoredStages = stages.map((stage) => {
    if (stage?.totalFromReport === true) return stage;
    const anchor = anchors.get(stage?.name);
    if (!anchor || anchor <= (stage?.total ?? 0)) {
      return stage;
    }
    changed = true;
    const anchored = stage?.status === "pass"
      ? { passed: anchor, passedUpperBound: anchor, total: anchor }
      : TEST_PROGRESS_EVIDENCE?.anchorPartialStageEvidence(stage, anchor);
    if (!anchored) {
      return stage;
    }
    return {
      ...stage,
      total: anchored.total,
      passed: anchored.passed,
      passedUpperBound: anchored.passedUpperBound,
      unknown: Math.max(0, anchored.passedUpperBound - anchored.passed),
    };
  });
  if (!changed) {
    return status;
  }
  const stageTotal = anchoredStages.reduce((sum, stage) => sum + (stage.total ?? 0), 0);
  const stagePassed = anchoredStages.reduce((sum, stage) => sum + (stage.passed ?? 0), 0);
  const stagePassedUpperBound = anchoredStages.reduce(
    (sum, stage) => sum + (stage.passedUpperBound ?? stage.passed ?? 0),
    0,
  );
  return {
    ...status,
    testsPassed: Math.max(status.testsPassed ?? 0, stagePassed),
    testsPassedUpperBound: Math.max(
      status.testsPassedUpperBound ?? status.testsPassed ?? 0,
      stagePassedUpperBound,
    ),
    testsTotal: Math.max(status.testsTotal ?? 0, stageTotal),
    stages: anchoredStages,
  };
}

function isFullStageTestStatus(status) {
  return !cleanText(status?.targetSubset);
}

function testStatusHasSubset(status) {
  return Boolean(cleanText(status?.targetSubset));
}

function normalizeStageName(stage) {
  return typeof stage === "string" && /^pa\d+$/.test(stage) ? stage : null;
}

function deriveTestStatusFromCommand(record, commandOverride = null, commandInfoOverride = null) {
  const item = record.event?.item ?? {};
  const command = unwrapCommand(commandOverride ?? item.command ?? "");
  const output = commandOutputText(item.aggregated_output).trim();
  const commandInfo = commandInfoOverride ?? parseAgentTestCommand(command);
  if (!output || !commandInfo) {
    return null;
  }

  const stageSections = parseStageSections(output);
  if (commandInfo.kind === "selected" && stageSections.length > 0) {
    const outputStages = [...new Set(stageSections.map((stage) => stage.name))];
    const selectedStages = commandInfo.stages ?? [commandInfo.stage];
    if (
      outputStages.length !== selectedStages.length ||
      outputStages.some((stage, index) => stage !== selectedStages[index])
    ) {
      return null;
    }
  }

  const summary = commandInfo.kind === "selected"
    ? parseLastTestReportSummary(output)
    : parseTestReportSummary(output);
  if (!summary) {
    return null;
  }
  const allTestsPassed = summary.allTestsPassed ||
    (item.exit_code === 0 && summary.hasCounts && summary.testsPassed === summary.testsTotal);

  const stageNames = stageSections.map(stage => stage.name);
  const firstFailureLine = findFirstFailureLine(output) ?? null;
  const failingStage = inferFailureStage(firstFailureLine, stageSections);
  const failingIndex = failingStage ? stageNames.indexOf(failingStage) : -1;
  const stageCount = stageNames.length;
  const canInferPassingThrough = isContiguousStagePrefix(stageNames);
  const sharedFailureStages = TEST_STATUS_SUMMARY?.testReportFailureLinesByStage(output) ?? [];
  const stages = stageSections.map((stage, index) => {
    const sharedStage = sharedFailureStages[index];
    const failureLines = sharedStage?.name === stage.name
      ? sharedStage.failureLines
      : extractStageFailureLines(stage.body);
    const failed = failureLines.length;
    return {
      name: stage.name,
      status: allTestsPassed ? "pass" : failed > 0 ? "fail" : index < failingIndex ? "pass" : "unknown",
      passed: 0,
      total: 0,
      failed,
      timeouts: failureLines.filter(line => classifyFailureLine(line) === "timeout").length,
      timeoutExpectations: failureLines.filter(line => classifyFailureLine(line) === "timeout_expected").length,
      targets: [],
    };
  });
  if (stages.length === 1 && summary.hasCounts) {
    Object.assign(stages[0], {
      status: allTestsPassed ? "pass" : "fail",
      passed: summary.testsPassed,
      passedUpperBound: summary.testsPassed,
      total: summary.testsTotal,
      totalFromReport: true,
      failed: Math.max(stages[0].failed ?? 0, summary.testsTotal - summary.testsPassed),
      unknown: 0,
    });
  }
  const timeoutFailures = stages.reduce((sum, stage) => sum + (stage.timeouts ?? 0), 0);
  const timeoutExpectationFailures = stages.reduce(
    (sum, stage) => sum + (stage.timeoutExpectations ?? 0),
    0,
  );
  const stagesPassed = stages.filter(stage => stage.status === "pass").length;
  const passingThrough = canInferPassingThrough && allTestsPassed
    ? stageNames.at(-1) ?? null
    : canInferPassingThrough && failingIndex > 0
      ? stageNames[failingIndex - 1]
      : null;

  return {
    recordedAt: record.recordedAt,
    command,
    exitCode: item.exit_code ?? null,
    allTestsPassed,
    testsPassed: summary.testsPassed,
    testsTotal: summary.testsTotal,
    hasReportSummary: true,
    reportSummaryHasCounts: summary.hasCounts,
    stageCount,
    stagesPassed,
    failingStage,
    passingThrough,
    firstFailureLine,
    firstFailureKind: classifyFailureLine(firstFailureLine),
    timeoutFailures,
    timeoutExpectationFailures,
    stages,
  };
}

function parseStageSections(output) {
  const headers = [...output.matchAll(/^===== (pa\d+) =====$/gm)].map(match => ({
    name: match[1],
    index: match.index ?? 0,
  }));
  return headers.map((header, index) => ({
    name: header.name,
    body: output.slice(header.index, index + 1 < headers.length ? headers[index + 1].index : output.length),
  }));
}

function countStageFailureLines(body) {
  return extractStageFailureLines(body).length;
}

function extractStageFailureLines(body) {
  return body.split(/\r?\n/).filter(isTestFailureLine);
}

function findFirstFailureLine(output) {
  return output.split(/\r?\n/).find(isFailureLine);
}

function isFailureLine(line) {
  return /ERROR:|:\s*FAIL:|(?:compile|compilation|build) failed|TEST FAIL|FAIL after|command failed with exit status|Expected EXIT_|expected EXIT_|got EXIT_|got 124|does not match|timed out|did not time out as expected|exit status mismatch/i.test(line);
}

function isTestFailureLine(line) {
  return /^(?:(?:pa\d+\/|pa\d+\/\.\.\/).+|(?:tests|course|cppgm\.tests)\/.+): /.test(line) &&
    isFailureLine(line);
}

function inferFailureStage(line, stageSections) {
  const explicit = line?.match(/^(pa\d+)\//)?.[1];
  if (explicit) {
    return explicit;
  }
  if (!line) {
    return null;
  }
  return stageSections.find(stage => stage.body.includes(line))?.name ?? null;
}

function classifyFailureLine(line) {
  const text = String(line ?? "");
  if (!text) {
    return null;
  }
  if (
    /\bdid not time out as expected\b/i.test(text) ||
    (/\bexpected\s+(?:EXIT_TIMEOUT(?:\s*\(124\))?|124)\b/i.test(text) &&
      !/\bgot\s+(?:EXIT_TIMEOUT(?:\s*\(124\))?|124)\b/i.test(text))
  ) {
    return "timeout_expected";
  }
  if (/\btimed out\b/i.test(text) || /\bgot\s+(?:EXIT_TIMEOUT(?:\s*\(124\))?|124)\b/i.test(text)) {
    return "timeout";
  }
  return null;
}

function parseTestReportSummary(output) {
  return parseTestReportSummaries(output)[0] ?? null;
}

function parseLastTestReportSummary(output) {
  return parseTestReportSummaries(output).at(-1) ?? null;
}

function parseTestReportSummaries(output) {
  const summaries = [];
  const allPassed = output.match(
    /^===== ALL TESTS PASSED SUCCESSFULLY!(?: \((\d+)\s*\/\s*(\d+)\))? =====$/m,
  );
  if (allPassed) {
    const testsPassed = parseOptionalInt(allPassed[1]);
    const testsTotal = parseOptionalInt(allPassed[2]);
    summaries.push({
      allTestsPassed: true,
      testsPassed: testsPassed ?? testsTotal ?? 0,
      testsTotal: testsTotal ?? testsPassed ?? 0,
      hasCounts: testsPassed != null && testsTotal != null,
    });
  }

  const summaryRegex = /^===== TEST SUMMARY: (\d+)\s*\/\s*(\d+) TESTS PASSED =====$|^(\d+)\s*\/\s*(\d+)\s+TESTS PASSED$/gm;
  let summary;
  while ((summary = summaryRegex.exec(String(output ?? ""))) !== null) {
    summaries.push({
      allTestsPassed: false,
      testsPassed: Number.parseInt(summary[1] ?? summary[3], 10),
      testsTotal: Number.parseInt(summary[2] ?? summary[4], 10),
      hasCounts: true,
    });
  }
  return summaries;
}

function parseOptionalInt(value) {
  if (value == null) return null;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function isContiguousStagePrefix(stageNames) {
  if (!Array.isArray(stageNames) || stageNames.length === 0) {
    return false;
  }
  return stageNames.every((stageName, index) => stageNumber(stageName) === index + 1);
}

function stageNumber(stageName) {
  const match = String(stageName ?? "").match(/^pa(\d+)$/);
  return match ? Number.parseInt(match[1], 10) : null;
}

function buildAgentTestProgressState(records) {
  const stageTotalAnchors = buildStageTotalAnchors(records);
  const tracker = {
    stageTotals: new Map(stageTotalAnchors),
    stageBest: new Map(),
    stageCurrent: new Map(),
    stageBaseline: new Map(),
    turnTargets: buildAgentProgressTargets(records, stageTotalAnchors),
    latest: null,
  };
  const byTurn = new Map();
  const testStatusesByTurn = new Map();
  const testCommands = TEST_COMMAND_PROVENANCE.createTracker();
  const commandsByAsyncCell = new Map();
  const commandsBySessionStoreKey = new Map();
  const commandStartsById = new Map();

  for (const record of records) {
    // A stage whose primary check is not a built-in make target is tracked through it.
    TEST_COMMAND_PROVENANCE.registerPhaseStatus(record);
    seedAgentTestProgressTracker(tracker, record);
    const seededObservation =
      deriveCachedAgentTestProgress(record) ??
      deriveRalphTestProgress(record, tracker);
    if (seededObservation) {
      const progress = applyAgentTestProgressObservation(tracker, seededObservation);
      if (progress) {
        byTurn.set(progress.turn, progress);
      }
    }

    const item = record.event?.item;
    if (record.eventType === "item.started" && item?.type === "command_execution" && item.id) {
      commandStartsById.set(item.id, item);
      continue;
    }
    if (record.eventType !== "item.completed" || item?.type !== "command_execution") {
      continue;
    }

    const startItem = item.id ? commandStartsById.get(item.id) ?? null : null;
    if (item.id) {
      commandStartsById.delete(item.id);
    }
    const waitCellId = waitCommandCellId(item.command);
    const sessionLoadKey = commandSessionLoadKey(startItem ?? item);
    const parentCommand = (waitCellId
      ? commandsByAsyncCell.get(asyncRecordMapKey(record, waitCellId))
      : null) ??
      (sessionLoadKey
        ? commandsBySessionStoreKey.get(asyncRecordMapKey(record, sessionLoadKey))
        : null) ??
      null;
    const commandForProgress = parentCommand ?? unwrapCommand(item.command ?? startItem?.command ?? "");
    for (const outputId of asyncItemIds(item)) {
      commandsByAsyncCell.set(asyncRecordMapKey(record, outputId), commandForProgress);
    }
    const sessionStoreKey = commandSessionStoreKey(startItem ?? item);
    if (sessionStoreKey) {
      commandsBySessionStoreKey.set(
        asyncRecordMapKey(record, sessionStoreKey),
        commandForProgress,
      );
    }

    const sources = testCommands.sources(commandForProgress, `${record.threadId ?? ""}:${record.turnNumber}`);
    for (const evidence of TEST_COMMAND_PROVENANCE.outputEvidence(sources, commandOutputText(item.aggregated_output))) {
      const commandInfo = evidence.info;
      const evidenceRecord = { ...record, event: { ...record.event,
        item: { ...item, aggregated_output: evidence.output } } };

      const derivedTestStatus = deriveTestStatusFromCommand(evidenceRecord, evidence.command, commandInfo);
      if (derivedTestStatus) {
        const turn = displayTurnForRecord(record);
        const statuses = testStatusesByTurn.get(turn) ?? [];
        statuses.push(derivedTestStatus);
        testStatusesByTurn.set(turn, statuses);
      }

      const observation = deriveAgentTestProgress(evidenceRecord, commandInfo, tracker);
      if (!observation) {
        continue;
      }

      const progress = applyAgentTestProgressObservation(tracker, observation);
      if (!progress) {
        continue;
      }
      byTurn.set(progress.turn, progress);
    }
  }

  // Generic primaries report one terminal outcome. Show their required phase
  // test targets as the progress units, without prerequisite test totals.
  let latest = tracker.latest;
  for (const [turn, progress] of buildConfiguredCheckProgress(records)) {
    byTurn.set(turn, progress);
    if (!latest || turn >= latest.turn) latest = progress;
  }
  for (const [turn, progress] of buildReferenceBootstrapProgress(records)) {
    byTurn.set(turn, progress);
    if (!latest || turn >= latest.turn) latest = progress;
  }
  for (const record of records) {
    if (record.eventType !== "ralph.source-progress") continue;
    const source = record.event?.sourceProgress;
    const turn = displayTurnForRecord(record);
    const progress = byTurn.get(turn);
    if (source?.stage !== "pa33" || progress?.stage !== source.stage ||
        !Number.isInteger(source.current?.passed) || source.current.passed < 0 ||
        !Number.isInteger(source.current?.total) || source.current.total <= 0 ||
        source.current.passed > source.current.total) continue;
    const combine = (tests, review) => tests && review ? { ...tests,
      passed: tests.passed + review.passed,
      passedUpperBound: (tests.passedUpperBound ?? tests.passed) + review.passed,
      total: tests.total + review.total } : null;
    let tests = progress.testProgress ?? progress.current;
    if (source.tests?.total > 0 &&
        Date.parse(source.tests.recordedAt) >= Date.parse(tests.recordedAt ?? progress.recordedAt ?? "")) {
      tests = source.tests;
    }
    const testStart = progress.sourceResponsibilities ? progress.testStart : progress.start;
    const current = combine(tests, source.current);
    const start = combine(testStart, source.start);
    if (start) start.total = current.total;
    const previousBest = progress.sourceResponsibilities ? progress.best : start;
    const combined = { ...progress, current, start,
      best: previousBest?.total === current.total && previousBest.passed > current.passed ? previousBest : current,
      recordedAt: record.recordedAt, unit: "items",
      sourceResponsibilities: source.current, testProgress: tests, testStart,
      status: current.passed === current.total ? "pass" : "running" };
    byTurn.set(turn, combined);
    if (latest?.turn === turn) latest = combined;
  }
  return { byTurn, latest, testStatusesByTurn };
}

function referenceBootstrapAction(command) {
  if (!String(command ?? "").includes("reference_bootstrap.py")) return null;
  const segments = TEST_COMMAND_PROVENANCE.shellSegments(unwrapCommand(command ?? ""));
  if (segments.length !== 1) return null;
  const words = segments[0].tokens;
  let at = 0;
  while (/^[A-Za-z_]\w*=/.test(words[at] ?? "")) at++;
  if (/^python(?:3(?:\.\d+)?)?$/.test(words[at]?.split("/").at(-1) ?? "")) at++;
  if (words[at]?.split("/").at(-1) !== "reference_bootstrap.py") return null;
  return ["progress", "final"].includes(words[at + 1]) ? words[at + 1] : null;
}

function buildReferenceBootstrapProgress(records) {
  const byTurn = new Map();
  let inventory = null;
  let bootstrapStage = "pa34";
  let proof = {};
  let proofFailed = false;
  const starts = new Map();
  for (const record of records) {
    const turn = displayTurnForRecord(record);
    const phase = record.eventType === "ralph.phase-status" ? record.event?.phaseStatus : null;
    const item = record.event?.item;
    const itemKey = `${record.threadId ?? ""}:${item?.id ?? ""}`;
    if (record.eventType === "item.started" && item?.type === "command_execution" && item.id) {
      starts.set(itemKey, item.command);
    }
    let action = null;
    let status = null;
    let output = "";
    let check = null;
    if (["pa34", "pa35"].includes(phase?.stage)) {
      check = phase.primaryCheck ?? phase.checks?.find(candidate => candidate.primary);
      action = referenceBootstrapAction(check?.command);
      status = check?.testStatus ?? phase.testStatus;
    } else if (record.eventType === "ralph.test-status") {
      status = record.event?.testStatus;
      action = referenceBootstrapAction(status?.command);
    } else if (record.eventType === "item.completed" && item?.type === "command_execution") {
      action = referenceBootstrapAction(item.command ?? starts.get(itemKey));
      starts.delete(itemKey);
      output = commandOutputText(item.aggregated_output);
    }
    if (!action) continue;
    bootstrapStage = phase?.stage ?? status?.targetStage ?? bootstrapStage;
    const targets = (status?.stages ?? []).flatMap(stage => stage.targets ?? []);
    if (action === "progress") {
      const total = status?.testsTotal;
      if (!(total > 0)) continue;
      inventory = { total, passed: Math.min(total, status.testsPassed ?? 0) };
      // A new build result does not certify a proof made with an older compiler.
      proof = {};
      proofFailed = false;
    } else {
      proof = {};
      const exitCode = check?.exitCode ?? status?.exitCode ?? item?.exit_code;
      proofFailed = Number.isInteger(exitCode) && exitCode !== 0 && !check?.skipped;
      for (const key of ["fixed-point", "rebuilt-suites"]) {
        const target = targets.find(target => target.name === `reference-bootstrap/${key}`);
        const match = [...output.matchAll(/^reference-bootstrap\/(fixed-point|rebuilt-suites): (PASS|FAIL) \([01]\/1\)$/gm)]
          .find(match => match[1] === key);
        if (target) proof[key] = target.status === "pass";
        if (match) proof[key] = match[2] === "PASS";
      }
      const verified = ["fixed-point", "rebuilt-suites"].every(key => proof[key] === true);
      if (check?.passed === true || (status?.allTestsPassed === true && status.exitCode === 0) ||
          (exitCode === 0 && verified)) {
        proof = { "fixed-point": true, "rebuilt-suites": true };
        if (inventory) inventory.passed = inventory.total;
      } else if (proofFailed && verified) {
        proof = {};
      }
    }
    if (!inventory) continue;
    const total = inventory.total + 2;
    const passed = inventory.passed + Object.values(proof).filter(Boolean).length;
    const current = { passed, total, recordedAt: record.recordedAt };
    const previous = byTurn.get(turn);
    const proofPassed = Object.values(proof).filter(Boolean).length;
    proofFailed ||= Object.values(proof).some(value => value === false);
    byTurn.set(turn, { stage: bootstrapStage, turn, recordedAt: record.recordedAt,
      commandTarget: "reference build and bootstrap proof", unit: "build items",
      status: passed === total ? "pass" : proofFailed || inventory.passed < inventory.total ? "fail" : "running",
      progressNote: proofPassed === 2 ? "bootstrap proof passed"
        : proofFailed ? "bootstrap proof failed" : "bootstrap proof pending",
      start: previous?.start ?? current, current,
      best: previous?.best?.passed > passed ? previous.best : current });
  }
  return byTurn;
}

function buildConfiguredCheckProgress(records) {
  const byTurn = new Map();
  const stageResults = new Map();
  for (const record of records) {
    const turn = displayTurnForRecord(record);
    const previous = byTurn.get(turn);
    const phase = record.eventType === "ralph.phase-status" ? record.event?.phaseStatus : null;
    const primary = phase?.primaryCheck ?? phase?.checks?.find(check => check.primary);
    let stage = previous?.stage;
    let results;
    if (phase) {
      if (primary?.kind !== "generic") { byTurn.delete(turn); continue; }
      stage = phase.stage ?? primary.targetStage;
      const required = (phase.checks ?? []).filter(check => check.required !== false && check.name);
      const ladder = required.find(check => /\btest-through-pa\d+\b/.test(check.command ?? ""));
      results = { ...(stageResults.get(stage) ?? {}) };
      if (ladder) {
        const count = Number(ladder.command.match(/\btest-through-pa(\d+)\b/)[1]);
        for (let i = 1; i <= count; i++) {
          const key = `pa${i}`;
          if (ladder.passed) results[key] = true;
          else if (typeof ladder.testStages?.[key] === "boolean") results[key] = ladder.testStages[key];
          else if (!(key in results)) results[key] = false;
        }
        for (const check of required.filter(check => check !== ladder &&
          (check.primary || check.name === primary.name || /\bcompare-\S+-inception\b/.test(check.command ?? "")))) {
          const key = /compare-pptoken-inception/.test(check.command) ? "pptoken" : "inception";
          if (check.passed || (!check.skipped && Number.isInteger(check.exitCode))) results[key] = check.passed === true;
          else if (!(key in results)) results[key] = false;
        }
      } else {
        results = Object.fromEntries(required.filter(check => check.name !== "fileAudit")
          .map(check => [check.name, check.passed === true]));
      }
    } else {
      const observation = record.eventType === "ralph.agent-progress" ? record.event?.progress : null;
      if (!previous || !observation?.unitResults || observation.stage !== previous.stage) continue;
      results = { ...previous.unitResults };
      for (const [key, passed] of Object.entries(observation.unitResults)) {
        if (key in results && typeof passed === "boolean") results[key] = passed;
      }
    }
    const total = Object.keys(results).length;
    if (!total) continue;
    stageResults.set(stage, results);
    const current = { passed: Object.values(results).filter(Boolean).length, total,
      recordedAt: record.recordedAt };
    byTurn.set(turn, { stage, turn, recordedAt: record.recordedAt, unit: "checks", unitResults: results,
      commandTarget: "stage tests", status: current.passed === total ? "pass" : "running",
      start: previous?.start ?? current, current,
      best: previous?.best?.passed > current.passed ? previous.best : current });
  }
  return byTurn;
}

function applyProgressBestCache(progressState, run = null) {
  if (!progressState) {
    return progressState;
  }
  const runKey = progressBestRunKey(run);
  if (!runKey) {
    return progressState;
  }

  let changed = false;
  let cacheChanged = false;
  const byTurn = new Map();
  for (const [turn, progress] of progressState.byTurn ?? []) {
    const { progress: updated, cacheChanged: updatedCache } = mergeProgressBestCache(runKey, progress);
    byTurn.set(turn, updated);
    cacheChanged = cacheChanged || updatedCache;
    if (updated !== progress) {
      changed = true;
    }
  }

  let latest = progressState.latest;
  if (latest) {
    const { progress: updated, cacheChanged: updatedCache } = mergeProgressBestCache(runKey, latest);
    cacheChanged = cacheChanged || updatedCache;
    if (updated !== latest) {
      latest = updated;
      changed = true;
    }
  }

  if (cacheChanged) {
    saveProgressBestCache();
  }

  return changed ? { ...progressState, byTurn, latest } : progressState;
}

function mergeProgressBestCache(runKey, progress) {
  const cacheKey = progressBestCacheKey(runKey, progress);
  if (!cacheKey) {
    return { progress, cacheChanged: false };
  }

  const candidate = progressBestCandidate(progress);
  let cached = state.progressBestCache.get(cacheKey) ?? null;
  let cacheChanged = false;
  if (isBetterProgressBest(candidate, cached)) {
    cached = {
      ...candidate,
      updatedAt: new Date().toISOString(),
    };
    state.progressBestCache.set(cacheKey, cached);
    cacheChanged = true;
  }

  if (!cached || !isBetterProgressBest(cached, progress.best)) {
    return { progress, cacheChanged };
  }
  return { progress: {
    ...progress,
    best: {
      passed: cached.passed,
      total: cached.total,
      recordedAt: cached.recordedAt ?? cached.updatedAt ?? progress.recordedAt ?? null,
    },
  }, cacheChanged };
}

function progressBestRunKey(run) {
  return cleanText(run?.id ?? state.selectedRun);
}

function progressBestCacheKey(runKey, progress) {
  if (!runKey || !progress || !Number.isInteger(progress.turn) || !progress.stage) {
    return null;
  }
  // Rollbacks reuse turn numbers. Only reuse a browser high-water mark when
  // it belongs to the same turn-start baseline, not a discarded execution.
  const startedAt = cleanText(progress.start?.recordedAt);
  if (!startedAt) {
    return null;
  }
  const total = finitePositiveNumber(progress.current?.total) ?? finitePositiveNumber(progress.best?.total);
  if (!total) {
    return null;
  }
  return `${runKey}\0${progress.turn}\0${startedAt}\0${progress.stage}\0${total}`;
}

function progressBestCandidate(progress) {
  const best = progress?.best ?? progress?.current ?? null;
  const current = progress?.current ?? null;
  const bestPassed = Number.isFinite(best?.passed) ? best.passed : -1;
  const currentPassed = Number.isFinite(current?.passed) ? current.passed : -1;
  const source = currentPassed > bestPassed ? current : best;
  const total = finitePositiveNumber(source?.total) ?? finitePositiveNumber(best?.total) ?? finitePositiveNumber(current?.total);
  if (!source || !total) {
    return null;
  }
  return {
    passed: Math.max(0, source.passed ?? 0),
    total,
    recordedAt: source.recordedAt ?? progress?.recordedAt ?? null,
  };
}

function isBetterProgressBest(candidate, previous) {
  if (!candidate) {
    return false;
  }
  if (!previous) {
    return true;
  }
  if ((candidate.total ?? 0) !== (previous.total ?? 0)) {
    return false;
  }
  if ((candidate.passed ?? 0) !== (previous.passed ?? 0)) {
    return (candidate.passed ?? 0) > (previous.passed ?? 0);
  }
  const candidateTime = Date.parse(candidate.recordedAt ?? candidate.updatedAt ?? "");
  const previousTime = Date.parse(previous.recordedAt ?? previous.updatedAt ?? "");
  return Number.isFinite(candidateTime) &&
    (!Number.isFinite(previousTime) || candidateTime > previousTime);
}

function loadProgressBestCache() {
  try {
    const raw = window.localStorage.getItem(PROGRESS_BEST_STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    const entries = Array.isArray(parsed?.entries) ? parsed.entries : [];
    return new Map(entries.filter(([key, value]) => typeof key === "string" && value));
  } catch (_) {
    return new Map();
  }
}

function saveProgressBestCache() {
  pruneProgressBestCache();
  try {
    window.localStorage.setItem(PROGRESS_BEST_STORAGE_KEY, JSON.stringify({
      version: 1,
      entries: [...state.progressBestCache.entries()],
    }));
  } catch (_) {}
}

function pruneProgressBestCache() {
  if (state.progressBestCache.size <= PROGRESS_BEST_CACHE_LIMIT) {
    return;
  }
  const entries = [...state.progressBestCache.entries()].sort((a, b) => {
    const aTime = Date.parse(a[1]?.updatedAt ?? a[1]?.recordedAt ?? "");
    const bTime = Date.parse(b[1]?.updatedAt ?? b[1]?.recordedAt ?? "");
    return (Number.isFinite(bTime) ? bTime : 0) - (Number.isFinite(aTime) ? aTime : 0);
  });
  state.progressBestCache = new Map(entries.slice(0, PROGRESS_BEST_CACHE_LIMIT));
}

function buildAgentProgressTargets(records, stageTotalAnchors = new Map()) {
  const targets = new Map();
  const turnsWithPhaseTargets = new Set();
  for (const record of records) {
    const target = progressPhaseTargetFromRecord(record, stageTotalAnchors);
    if (!target) {
      continue;
    }
    const turn = displayTurnForRecord(record);
    turnsWithPhaseTargets.add(turn);
    targets.set(progressTargetKey(turn, target.stage), target);
  }

  for (const record of records) {
    if (record.eventType === "ralph.phase-status" || turnsWithPhaseTargets.has(displayTurnForRecord(record))) {
      continue;
    }
    const target = progressTargetFromRecord(record, stageTotalAnchors);
    if (target) {
      targets.set(progressTargetKey(displayTurnForRecord(record), target.stage), target);
    }
  }
  return targets;
}

function deriveRalphTestProgress(record, tracker) {
  const testStatus = anchorTestStatusTotals(ralphTestStatusFromRecord(record), tracker.stageTotals);
  if (!testStatus) {
    return null;
  }
  const turn = displayTurnForRecord(record);
  const target = progressTargetFromTestStatus(testStatus, record.event?.phaseStatus?.stage, tracker.stageTotals);
  if (!target) {
    return null;
  }
  const configured = tracker.turnTargets.get(progressTargetKey(turn, target.stage));
  if (!configured) {
    return null;
  }
  const progress = progressFromTestStatus(testStatus, configured.stage, tracker);
  if (!progress) {
    return null;
  }
  if (record.eventType === "ralph.phase-status" && record.event?.action === "turn-start") {
    return {
      stage: configured.stage,
      stageNumber: stageNumber(configured.stage),
      commandKind: "ralph",
      commandTarget: "phase start",
      turn,
      recordedAt: record.recordedAt,
      status: "running",
      passed: Math.max(0, Math.min(progress.passed, configured.total)),
      passedUpperBound: Math.max(
        0,
        Math.min(progress.passedUpperBound ?? progress.passed, configured.total),
      ),
      total: configured.total,
      isTurnStartBaseline: true,
    };
  }
  return {
    stage: configured.stage,
    stageNumber: stageNumber(configured.stage),
    commandKind: "ralph",
    commandTarget: "ralph required status",
    turn,
    recordedAt: testStatus.recordedAt ?? record.recordedAt,
    status: progress.status,
    passed: Math.max(0, Math.min(progress.passed, configured.total)),
    passedUpperBound: Math.max(
      0,
      Math.min(progress.passedUpperBound ?? progress.passed, configured.total),
    ),
    total: configured.total,
  };
}

function deriveCachedAgentTestProgress(record) {
  if (record.eventType !== "ralph.agent-progress") {
    return null;
  }
  const raw = record.event?.progress;
  const stage = normalizeStageName(raw?.stage);
  const total = finitePositiveNumber(raw?.total);
  if (!stage || !total) {
    return null;
  }
  return {
    stage,
    stageNumber: stageNumber(stage),
    commandKind: cleanText(raw?.commandKind) || "session-cache",
    commandTarget: cleanText(raw?.commandTarget) || "cached test summary",
    hasSubset: raw?.hasSubset === true,
    partialStage: raw?.partialStage === true,
    turn: displayTurnForRecord(record),
    recordedAt: raw?.recordedAt ?? record.recordedAt,
    status: raw?.status === "pass" ? "pass" : raw?.status === "running" ? "running" : "fail",
    passed: Math.max(0, Math.min(raw?.passed ?? 0, total)),
    passedUpperBound: Math.max(
      Math.max(0, Math.min(raw?.passed ?? 0, total)),
      Math.min(raw?.passedUpperBound ?? raw?.passed ?? 0, total),
    ),
    total,
  };
}

function progressTargetFromRecord(record, stageTotalAnchors) {
  const testStatus = anchorTestStatusTotals(ralphTestStatusFromRecord(record), stageTotalAnchors);
  if (!testStatus) {
    return null;
  }
  return progressTargetFromTestStatus(testStatus, record.event?.phaseStatus?.stage, stageTotalAnchors);
}

function progressPhaseTargetFromRecord(record, stageTotalAnchors) {
  if (record.eventType === "ralph.phase-status") {
    return progressTargetFromRecord(record, stageTotalAnchors);
  }
  const phaseTarget = phaseStatusTarget(phaseStatusCandidateFromRecord(record)?.status);
  const total = phaseTarget ? stageTotalAnchors.get(phaseTarget.stage) : null;
  return phaseTarget && total > 0
    ? { stage: phaseTarget.stage, total, recordedAt: record.recordedAt ?? null }
    : null;
}

function ralphTestStatusFromRecord(record) {
  if (record.eventType === "ralph.test-status") {
    return record.event?.testStatus ?? null;
  }
  if (record.eventType === "ralph.phase-status") {
    return record.event?.phaseStatus?.testStatus ?? null;
  }
  return null;
}

function cumulativeTestStatus(testStatus) {
  const command = parseAgentTestCommand(testStatus?.command ?? "");
  return command?.kind === "through" ||
    (command?.kind === "selected" && command.stages.length > 1) ||
    (testStatus?.stageCount ?? 0) > 1;
}

function cumulativeTestStatusCoversStage(testStatus, stage) {
  const command = parseAgentTestCommand(testStatus?.command ?? "");
  if (command?.kind === "through") {
    return stageNumber(stage) <= command.stageNumber;
  }
  return command?.stages?.includes(stage) ?? false;
}

function progressTargetFromTestStatus(testStatus, phaseStage = null, stageTotals = new Map()) {
  const stages = Array.isArray(testStatus?.stages) ? testStatus.stages : [];
  const normalizedPhaseStage = normalizeStageName(phaseStage);
  const phaseStageMatchesStatus =
    normalizedPhaseStage &&
    (stages.length === 0 || stages.some((candidate) => candidate?.name === normalizedPhaseStage));
  const stage =
    (phaseStageMatchesStatus ? normalizedPhaseStage : null) ??
    normalizeStageName(testStatus?.targetStage) ??
    normalizeStageName(testStatus?.failingStage) ??
    (stages.length === 1
      ? normalizeStageName(stages[0]?.name)
      : null);
  if (!stage) {
    return null;
  }
  const stageStatus = stages.find((candidate) => candidate?.name === stage);
  // A cumulative summary describes the whole prefix, not the named assignment.
  // Without its own row, only a separately verified assignment total is usable.
  if (!stageStatus && cumulativeTestStatus(testStatus)) {
    const total = !testStatusHasSubset(testStatus) && cumulativeTestStatusCoversStage(testStatus, stage)
      ? finitePositiveNumber(stageTotals.get(stage)) : null;
    return total ? { stage, total, recordedAt: testStatus.recordedAt ?? null } : null;
  }
  const total = testStatusHasSubset(testStatus) && normalizeStageName(testStatus?.targetStage) === stage
    ? finitePositiveNumber(testStatus?.testsTotal) ?? finitePositiveNumber(stageStatus?.total)
    : finitePositiveNumber(stageStatus?.total) ?? finitePositiveNumber(testStatus?.testsTotal);
  if (!total) {
    return null;
  }
  return {
    stage,
    total,
    recordedAt: testStatus.recordedAt ?? null,
  };
}

function progressFromTestStatus(testStatus, stage, tracker) {
  if (
    testStatusHasSubset(testStatus) &&
    normalizeStageName(testStatus?.targetStage) === stage &&
    finitePositiveNumber(testStatus?.testsTotal)
  ) {
    return {
      passed: Math.max(0, testStatus?.testsPassed ?? 0),
      passedUpperBound: Math.max(
        0,
        testStatus?.testsPassedUpperBound ?? testStatus?.testsPassed ?? 0,
      ),
      status: testStatus?.allTestsPassed ? "pass" : "fail",
    };
  }
  const stageStatus = Array.isArray(testStatus?.stages)
    ? testStatus.stages.find((candidate) => candidate?.name === stage)
    : null;
  if (stageStatus) {
    const passed = stagePassedCount(stageStatus);
    return {
      passed: passed ?? inferredStagePassedFromThroughStatus(testStatus, stage, tracker) ?? 0,
      passedUpperBound: stageStatus?.passedUpperBound ?? passed ??
        inferredStagePassedFromThroughStatus(testStatus, stage, tracker) ?? 0,
      status: stageStatus.status === "pass" || testStatus.allTestsPassed ? "pass" : "fail",
    };
  }
  if (cumulativeTestStatus(testStatus)) {
    const total = tracker.stageTotals.get(stage);
    // All-pass proves every included assignment passed. A failing aggregate
    // cannot locate those failures, so keep the last assignment observation.
    return testStatus.allTestsPassed && total > 0 && cumulativeTestStatusCoversStage(testStatus, stage)
      ? { passed: total, passedUpperBound: total, status: "pass" } : null;
  }
  return {
    passed: inferredStagePassedFromThroughStatus(testStatus, stage, tracker) ??
      Math.max(0, testStatus?.testsPassed ?? 0),
    passedUpperBound: testStatus?.testsPassedUpperBound ??
      inferredStagePassedFromThroughStatus(testStatus, stage, tracker) ??
      Math.max(0, testStatus?.testsPassed ?? 0),
    status: testStatus?.allTestsPassed ? "pass" : "fail",
  };
}

function inferredStagePassedFromThroughStatus(testStatus, stage, tracker) {
  if ((testStatus?.stageCount ?? 0) <= 1) {
    return null;
  }
  const number = stageNumber(stage);
  if (!testStatusPriorStagesPass(testStatus, number)) {
    return null;
  }
  const priorTotal = number ? knownPriorStageTotal(tracker, number) : null;
  if (priorTotal == null || !Number.isFinite(testStatus?.testsPassed)) {
    return null;
  }
  return Math.max(0, testStatus.testsPassed - priorTotal);
}

function testStatusPriorStagesPass(testStatus, stageNumberValue) {
  if (!Number.isInteger(stageNumberValue) || stageNumberValue <= 1) {
    return true;
  }
  const stages = Array.isArray(testStatus?.stages) ? testStatus.stages : [];
  if (stages.length === 0) {
    return false;
  }
  for (const stage of stages) {
    const number = stageNumber(stage?.name);
    if (!Number.isInteger(number) || number >= stageNumberValue) {
      continue;
    }
    if (stage.status !== "pass") {
      return false;
    }
  }
  return true;
}

function progressTargetKey(turn, stage) {
  return `${turn}:${stage}`;
}

function seedAgentTestProgressTracker(tracker, record) {
  if (record.eventType !== "ralph.test-status") {
    return;
  }
  const testStatus = record.event?.testStatus;
  if (!isFullStageTestStatus(testStatus)) {
    return;
  }
  const stages = testStatus?.stages;
  if (!Array.isArray(stages)) {
    return;
  }
  if (!hasTrustworthyStageTotals(testStatus)) {
    return;
  }
  for (const stage of stages) {
    if (stage?.totalFromReport === true && finitePositiveNumber(stage.total) &&
        !parseAgentTestCommand(testStatus.command ?? "")?.hasSubset) {
      tracker.stageTotals.set(stage.name, stage.total);
    } else {
      updateKnownStageTotal(tracker, stage?.name, stage?.total);
    }
  }
}

function hasTrustworthyStageTotals(testStatus) {
  const stages = testStatus?.stages;
  if (!Array.isArray(stages) || stages.length === 0) {
    return false;
  }
  const positiveStages = stages.filter((stage) => Number.isFinite(stage?.total) && stage.total > 0);
  if (positiveStages.length === 0) {
    return false;
  }
  if (stages.length > 1 && positiveStages.length < stages.length) {
    return false;
  }
  const positiveTotal = positiveStages.reduce((sum, stage) => sum + stage.total, 0);
  const testsTotal = testStatus?.testsTotal;
  return !Number.isFinite(testsTotal) || testsTotal <= 0 || positiveTotal <= testsTotal;
}

function parseAgentTestCommand(command) {
  return TEST_COMMAND_PROVENANCE.directCommand(unwrapCommand(command));
}

function shellOperatorScanText(text) {
  const value = String(text ?? "");
  let result = "";
  let quote = null;
  let escaped = false;
  for (const char of value) {
    if (quote) {
      if (quote === '"' && escaped) {
        escaped = false;
      } else if (quote === '"' && char === "\\") {
        escaped = true;
      } else if (char === quote) {
        quote = null;
      }
      result += " ";
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      result += " ";
      continue;
    }
    result += char;
  }
  return result;
}


function deriveAgentTestProgress(record, commandInfo, tracker) {
  const item = record.event?.item ?? {};
  const output = commandOutputText(item.aggregated_output).trim();
  if (!output) {
    return null;
  }

  const stageProgress = parseStageProgressFromAgentOutput(output, commandInfo.stage, {
    failFastFailures: commandInfo.failFast === true,
  });
  const direct = stageProgress.get(commandInfo.stage);
  if (
    direct?.total > 0 &&
    !(["selected", "single", "stage"].includes(commandInfo.kind) && direct.partialStage)
  ) {
    return buildAgentTestProgressObservation(record, commandInfo, direct);
  }

  if (["selected", "single", "stage"].includes(commandInfo.kind)) {
    if (direct?.partialStage) {
      const summaryProgress = inferSelectedReportSummaryProgress(
        output,
        commandInfo,
        tracker,
        item.exit_code,
      );
      if (summaryProgress) {
        return buildAgentTestProgressObservation(
          record,
          {
            ...commandInfo,
            stage: summaryProgress.stage,
            stageNumber: stageNumber(summaryProgress.stage),
          },
          summaryProgress,
        );
      }
    }
    const selectedProgress = (commandInfo.stages ?? [])
      .map((stage) => stageProgress.get(stage))
      .filter((progress) => progress?.total > 0);
    const selected =
      selectedProgress.find((progress) => progress.status === "fail") ??
      selectedProgress.at(-1);
    if (selected) {
      return buildAgentTestProgressObservation(
        record,
        {
          ...commandInfo,
          stage: selected.stage,
          stageNumber: stageNumber(selected.stage),
        },
        selected,
      );
    }

    const summaryProgress = inferSelectedReportSummaryProgress(
      output,
      commandInfo,
      tracker,
      item.exit_code,
    );
    if (summaryProgress) {
      return buildAgentTestProgressObservation(
        record,
        {
          ...commandInfo,
          stage: summaryProgress.stage,
          stageNumber: stageNumber(summaryProgress.stage),
        },
        summaryProgress,
      );
    }
  }

  if (commandInfo.kind !== "through") {
    return null;
  }

  const summary = parseTestReportSummary(output);
  if (!summary) {
    return null;
  }
  const stageSections = parseStageSections(output);
  if (stageSections.length > 0 && !throughOutputPriorStagesPass(output, commandInfo.stageNumber)) {
    return null;
  }
  const priorTotal = knownPriorStageTotal(tracker, commandInfo.stageNumber);
  if (priorTotal == null) {
    return null;
  }

  const passed = Math.max(0, summary.testsPassed - priorTotal);
  const anchoredTotal = tracker.stageTotals.get(commandInfo.stage) ?? 0;
  const total = Math.max(passed, summary.testsTotal - priorTotal, anchoredTotal);
  if (total <= 0) {
    return null;
  }

  return buildAgentTestProgressObservation(record, commandInfo, {
    stage: commandInfo.stage,
    passed,
    total,
    status: summary.allTestsPassed || (item.exit_code === 0 && passed === total) ? "pass" : "fail",
  });
}

function throughOutputPriorStagesPass(output, targetStageNumber) {
  if (!Number.isInteger(targetStageNumber) || targetStageNumber <= 1) {
    return true;
  }
  const priorSections = parseStageSections(output)
    .filter((section) => {
      const number = stageNumber(section.name);
      return Number.isInteger(number) && number < targetStageNumber;
    });
  if (priorSections.length < targetStageNumber - 1) {
    return false;
  }
  const progressByStage = parseStageProgressFromAgentOutput(output, null);
  return priorSections.every((section) => {
    const progress = progressByStage.get(section.name);
    return progress?.status === "pass" && countStageFailureLines(section.body) === 0;
  });
}

function buildAgentTestProgressObservation(record, commandInfo, progress) {
  return {
    stage: commandInfo.stage,
    stageNumber: commandInfo.stageNumber,
    commandKind: commandInfo.kind,
    commandTarget: commandInfo.target,
    hasSubset: commandInfo.hasSubset === true,
    partialStage: progress.partialStage === true,
    turn: displayTurnForRecord(record),
    recordedAt: record.recordedAt,
    status: progress.status,
    passed: Math.max(0, progress.passed ?? 0),
    passedUpperBound: Math.max(
      Math.max(0, progress.passed ?? 0),
      progress.passedUpperBound ?? progress.passed ?? 0,
    ),
    total: Math.max(0, progress.total ?? 0),
  };
}

function inferSelectedReportSummaryProgress(output, commandInfo, tracker, exitCode) {
  const summary = parseLastTestReportSummary(output);
  if (!summary) {
    return null;
  }

  const stages = normalizeSelectedReportStages(output, commandInfo);
  if (stages.length === 0) {
    return null;
  }

  if (stages.length === 1) {
    const outputStages = [...new Set(parseStageSections(output).map((section) => section.name))];
    if (outputStages.length > 0 && (outputStages.length !== 1 || outputStages[0] !== stages[0])) {
      return null;
    }
    const anchoredTotal = commandInfo.hasSubset ? 0 : tracker.stageTotals.get(stages[0]) ?? 0;
    const total = summary.hasCounts ? summary.testsTotal : anchoredTotal;
    return {
      stage: stages[0],
      passed: Math.min(summary.testsPassed, total),
      total,
      status: summaryProgressStatus(summary, exitCode),
    };
  }

  const inferred = inferMultiStageSelectedProgress(output, stages, summary, tracker);
  if (inferred.length > 0) {
    return inferred.find((progress) => progress.status === "fail") ?? inferred.at(-1);
  }

  return {
    stage: commandInfo.stage,
    passed: summary.testsPassed,
    total: summary.testsTotal,
    status: summaryProgressStatus(summary, exitCode),
  };
}

function normalizeSelectedReportStages(output, commandInfo) {
  const configured = Array.isArray(commandInfo.stages) ? commandInfo.stages.filter(Boolean) : [];
  if (configured.length > 0) {
    return configured;
  }
  if ((commandInfo.kind === "single" || commandInfo.kind === "stage") && commandInfo.stage) {
    return [commandInfo.stage];
  }
  return parseStageSections(output).map((section) => section.name);
}

function inferMultiStageSelectedProgress(output, stages, summary, tracker) {
  const failuresByStage = new Map(
    parseStageSections(output).map((section) => [section.name, countStageFailureLines(section.body)]),
  );
  if (!summary.allTestsPassed && failuresByStage.size === 0) {
    return [];
  }
  const inferred = [];
  let knownTotal = 0;
  const unknownStages = [];

  for (const stage of stages) {
    const total = tracker.stageTotals.get(stage);
    if (Number.isFinite(total) && total > 0) {
      knownTotal += total;
      inferred.push(buildKnownStageSummaryProgress(stage, total, failuresByStage, summary));
    } else {
      unknownStages.push(stage);
    }
  }

  if (unknownStages.length === 1) {
    const total = Math.max(0, summary.testsTotal - knownTotal);
    if (total > 0) {
      inferred.push(buildKnownStageSummaryProgress(unknownStages[0], total, failuresByStage, summary));
    }
  }

  return inferred.filter((progress) => progress.total > 0);
}

function buildKnownStageSummaryProgress(stage, total, failuresByStage, summary) {
  const failed = Math.max(0, failuresByStage.get(stage) ?? 0);
  return {
    stage,
    passed: summary.allTestsPassed ? total : Math.max(0, total - failed),
    total,
    status: summary.allTestsPassed || failed === 0 ? "pass" : "fail",
  };
}

function summaryProgressStatus(summary, exitCode) {
  return summary.allTestsPassed || (exitCode === 0 && summary.testsPassed === summary.testsTotal)
    ? "pass"
    : "fail";
}

function applyAgentTestProgressObservation(tracker, observation) {
  const focusedEvidence = observation.hasSubset === true
    ? {
        passed: Math.max(0, observation.passed ?? 0),
        passedUpperBound: Math.max(
          Math.max(0, observation.passed ?? 0),
          observation.passedUpperBound ?? observation.passed ?? 0,
        ),
        total: Math.max(0, observation.total ?? 0),
        status: observation.status,
        target: observation.commandTarget,
        recordedAt: observation.recordedAt,
      }
    : null;
  const targetKey = progressTargetKey(observation.turn, observation.stage);
  let target = tracker.turnTargets.get(targetKey);
  if (!target && turnHasConfiguredProgressTarget(tracker, observation.turn)) {
    return null;
  }
  const anchoredStageTotal = target?.total ?? tracker.stageTotals.get(observation.stage) ?? 0;
  if (
    (observation.partialStage || observation.hasSubset) &&
    anchoredStageTotal > observation.total
  ) {
    const anchored = TEST_PROGRESS_EVIDENCE?.anchorPartialStageEvidence(
      observation,
      anchoredStageTotal,
    );
    if (anchored) {
      observation = { ...observation, ...anchored };
    }
  }
  if (target && observation.total !== target.total) {
    const baselineTotal = target.configuredTotal ?? target.total;
    const expandedTotal = TEST_PROGRESS_EVIDENCE?.expandedProgressTargetTotal({
      targetTotal: target.total,
      baselineTotal,
      observedTotal: observation.total,
      priorStageTotal: knownPriorStageTotal(tracker, observation.stageNumber) ?? 0,
      hasSubset: observation.hasSubset,
    });
    if (!expandedTotal) {
      return null;
    }
    target = { ...target, total: expandedTotal, configuredTotal: baselineTotal };
    tracker.turnTargets.set(targetKey, target);
    updateKnownStageTotal(tracker, observation.stage, expandedTotal);
  } else if (!target && anchoredStageTotal > 0 && observation.total !== anchoredStageTotal) {
    const expandedTotal = TEST_PROGRESS_EVIDENCE?.expandedProgressTargetTotal({
      targetTotal: anchoredStageTotal,
      baselineTotal: anchoredStageTotal,
      observedTotal: observation.total,
      priorStageTotal: knownPriorStageTotal(tracker, observation.stageNumber) ?? 0,
      hasSubset: observation.hasSubset,
    });
    if (!expandedTotal) {
      return null;
    }
  }
  if (!target && !observation.hasSubset) {
    updateKnownStageTotal(tracker, observation.stage, observation.total);
  }

  const knownTotal =
    target?.total ??
    (observation.hasSubset
      ? observation.total
      : Math.max(observation.total, tracker.stageTotals.get(observation.stage) ?? 0));
  const observedCurrent = {
    passed: Math.min(observation.passed, knownTotal || observation.passed),
    passedUpperBound: Math.max(
      Math.min(observation.passed, knownTotal || observation.passed),
      Math.min(
        observation.passedUpperBound ?? observation.passed,
        knownTotal || observation.passedUpperBound || observation.passed,
      ),
    ),
    total: knownTotal,
  };
  const bestKey = target
    ? progressTargetKey(observation.turn, observation.stage)
    : observation.stage;
  if (observation.isTurnStartBaseline && !tracker.stageBaseline.has(bestKey)) {
    tracker.stageBaseline.set(bestKey, { ...observedCurrent, recordedAt: observation.recordedAt });
  }
  const previousCurrent = tracker.stageCurrent.get(bestKey);
  const candidateCurrent =
    observation.isTurnStartBaseline && previousCurrent
      ? {
          passed: previousCurrent.passed,
          passedUpperBound: previousCurrent.passedUpperBound ?? previousCurrent.passed,
          total: Math.max(previousCurrent.total ?? 0, knownTotal),
        }
      : observation.hasSubset && !previousCurrent
        ? { passed: 0, passedUpperBound: knownTotal, total: knownTotal }
        : observedCurrent;
  const current = TEST_PROGRESS_EVIDENCE?.selectCurrentStageEvidence(
    previousCurrent,
    candidateCurrent,
    observation,
  ) ?? candidateCurrent;
  if (!observation.hasSubset) tracker.stageCurrent.set(bestKey, current);
  const previousBest = tracker.stageBest.get(bestKey);
  const best =
    previousBest && observation.hasSubset
      ? previousBest
      : !previousBest || current.passed >= previousBest.passed
      ? { ...current, recordedAt: observation.recordedAt }
      : previousBest;
  const normalizedBest = {
    ...best,
    total: Math.max(best.total ?? 0, knownTotal),
  };

  if (!observation.hasSubset) tracker.stageBest.set(bestKey, normalizedBest);
  const progress = {
    ...observation,
    current,
    best: normalizedBest,
    start: tracker.stageBaseline.get(bestKey) ?? null,
    latestFocused: focusedEvidence,
    ...(focusedEvidence && !previousCurrent ? { fullStageUnmeasured: true } : {}),
  };
  if (shouldReplaceLatestAgentTestProgress(tracker.latest, progress)) {
    tracker.latest = progress;
  }
  return progress;
}

function shouldReplaceLatestAgentTestProgress(previous, candidate) {
  if (!previous) {
    return true;
  }
  const previousTurn = Number.isInteger(previous.turn) ? previous.turn : -1;
  const candidateTurn = Number.isInteger(candidate.turn) ? candidate.turn : -1;
  if (candidateTurn !== previousTurn) {
    return candidateTurn > previousTurn;
  }
  const previousTime = Date.parse(previous.recordedAt ?? "");
  const candidateTime = Date.parse(candidate.recordedAt ?? "");
  if (Number.isFinite(previousTime) && Number.isFinite(candidateTime)) {
    return candidateTime >= previousTime;
  }
  return true;
}

function turnHasConfiguredProgressTarget(tracker, turn) {
  if (!Number.isInteger(turn)) {
    return false;
  }
  const prefix = `${turn}:`;
  for (const key of tracker.turnTargets.keys()) {
    if (key.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

function updateKnownStageTotal(tracker, stage, total) {
  if (!stage || !Number.isFinite(total) || total <= 0) {
    return;
  }
  const previous = tracker.stageTotals.get(stage) ?? 0;
  if (total > previous) {
    tracker.stageTotals.set(stage, total);
  }
}

function knownPriorStageTotal(tracker, stageNumber) {
  let total = 0;
  for (let number = 1; number < stageNumber; number += 1) {
    const stageTotal = tracker.stageTotals.get(`pa${number}`);
    if (!Number.isFinite(stageTotal) || stageTotal <= 0) {
      return null;
    }
    total += stageTotal;
  }
  return total;
}

function parseStageProgressFromAgentOutput(output, fallbackStage, options = {}) {
  const stages = new Map();
  let sectionStage = fallbackStage;

  for (const line of output.split(/\r?\n/)) {
    const header = line.match(/^===== (pa\d+) =====$/);
    if (header) {
      sectionStage = header[1];
      continue;
    }

    let match = line.match(/^(.+?): running (\d+) tests$/);
    if (match) {
      setStageTargetProgress(stages, {
        target: match[1],
        sectionStage,
        fallbackStage,
        passed: 0,
        total: Number.parseInt(match[2], 10),
        status: "running",
        mode: "running",
      });
      continue;
    }

    match = line.match(/^(.+?): PASS \((\d+)\/(\d+)\)$/);
    if (match) {
      setStageTargetProgress(stages, {
        target: match[1],
        sectionStage,
        fallbackStage,
        passed: Number.parseInt(match[2], 10),
        total: Number.parseInt(match[3], 10),
        status: "pass",
        mode: "exact",
      });
      continue;
    }

    match = line.match(/^(.+?): FAIL \((\d+)\/(\d+)\)$/);
    if (match) {
      setStageTargetProgress(stages, {
        target: match[1],
        sectionStage,
        fallbackStage,
        passed: Number.parseInt(match[2], 10),
        total: Number.parseInt(match[3], 10),
        status: "fail",
        mode: options.failFastFailures ? "fail-fast" : "exact",
      });
      continue;
    }

    match = line.match(/^(.+?): FAIL after (\d+)\/(\d+) passed$/);
    if (match) {
      setStageTargetProgress(stages, {
        target: match[1],
        sectionStage,
        fallbackStage,
        passed: Number.parseInt(match[2], 10),
        total: Number.parseInt(match[3], 10),
        status: "fail",
        mode: "fail-fast",
      });
    }
  }

  const progress = new Map();
  for (const [stage, state] of stages.entries()) {
    const entries = [...state.targets.entries()];
    const aggregateEntries = entries.filter(([target]) =>
      isStageAggregateProgressTarget(target, stage));
    const nonAggregateEntries = entries.filter(([target]) =>
      !isStageAggregateProgressTarget(target, stage));
    const targets = (aggregateEntries.length ? aggregateEntries : nonAggregateEntries)
      .map(([, target]) => target);
    const aggregate = TEST_PROGRESS_EVIDENCE.aggregateTargetEvidence(targets);
    progress.set(stage, {
      stage,
      ...aggregate,
      partialStage: aggregateEntries.length === 0,
    });
  }
  return progress;
}

function isStageAggregateProgressTarget(target, stage) {
  const normalized = cleanText(target).replace(/\s+/g, " ");
  return normalized === `${stage} tests` || normalized === `${stage}/tests`;
}

function setStageTargetProgress(stages, options) {
  const stage = inferProgressStage(options.target, options.sectionStage, options.fallbackStage);
  if (!stage) {
    return;
  }
  if (!stages.has(stage)) {
    stages.set(stage, { targets: new Map() });
  }
  stages.get(stage).targets.set(options.target, TEST_PROGRESS_EVIDENCE.targetEvidence({
    passed: options.passed,
    total: options.total,
    status: options.status,
    mode: options.mode,
  }));
}

function inferProgressStage(target, sectionStage, fallbackStage) {
  return target.match(/\b(pa\d+)\b/)?.[1] ?? sectionStage ?? fallbackStage ?? null;
}

function latestPhaseStatusHtml(status) {
  if (!status) {
    return '<span class="muted">n/a</span>';
  }
  const checkHtml = (status.checks ?? []).map(checkPillHtml).join(" ");
  const headline = [status.phase, phaseTargetText(status)].filter(Boolean).join(" / ");
  return [
    headline
      ? `<span class="summary-phase${status.allRequiredPassed ? " summary-phase-pass" : ""}">${escapeHtml(headline)}</span>`
      : "",
    checkHtml,
  ].filter(Boolean).join(" ");
}

function phaseStatusText(status) {
  if (!status) {
    return "";
  }
  const parts = [];
  if (status.phase) parts.push(status.phase);
  const target = phaseTargetText(status);
  if (target) parts.push(target);
  if (status.allRequiredPassed) {
    parts.push("checks pass");
  } else {
    parts.push(phaseChecksText(status) || "checks incomplete");
  }
  return parts.join(" / ");
}

function phaseTargetText(status) {
  const stage =
    status?.stage ??
    status?.testStatus?.targetStage ??
    status?.primaryCheck?.targetStage ??
    status?.checks?.find?.((check) => check?.targetStage)?.targetStage ??
    "";
  const slice = phaseSliceText(status);
  if (stage && slice) {
    return `${stage} ${slice}`;
  }
  return stage || slice;
}

function phaseSliceText(status) {
  const index = positiveInteger(
    status?.sliceIndex ??
      status?.target?.sliceIndex ??
      status?.slice?.index ??
      status?.testStatus?.sliceIndex,
  );
  const count = positiveInteger(
    status?.sliceCount ??
      status?.observedSliceCount ??
      status?.target?.sliceCount ??
      status?.slice?.count ??
      status?.testStatus?.sliceCount,
  );
  if (index && count) {
    return `slice ${index}/${count}`;
  }
  if (index) {
    return `slice ${index}/?`;
  }
  const subset = cleanText(status?.subset ?? status?.testStatus?.targetSubset);
  const compact = compactSubsetText(subset);
  return compact ? `slice ${compact}` : "";
}

function positiveInteger(value) {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : null;
}

function compactSubsetText(subset) {
  const patterns = cleanText(subset).split(/\s+/).filter(Boolean);
  if (!patterns.length) {
    return "";
  }
  const first = patterns[0]
    .replace(/^pa\d+\//, "")
    .replace(/^tests\//, "");
  return patterns.length === 1 ? first : `${first} +${patterns.length - 1}`;
}

function phaseChecksText(status) {
  const checks = (status?.checks ?? []).filter((check) => check?.name);
  if (!checks.length) {
    return "";
  }
  return checks
    .map((check) => `${check.name} ${check.passed ? "pass" : "fail"}`)
    .join(", ");
}

function checkPillHtml(check) {
  if (!check?.name) {
    return "";
  }
  const className = check.passed
    ? "pill pill-ok"
    : check.required
      ? "pill pill-bad"
      : "pill";
  const text = `${check.name} ${check.passed ? "pass" : `fail ${check.exitCode ?? "?"}`}`;
  return `<span class="${className}">${escapeHtml(text)}</span>`;
}

function latestProgressSummaryHtml(progress) {
  if (!progress) {
    return '<span class="muted">n/a</span>';
  }
  const turnText = Number.isInteger(progress.turn) ? `turn ${progress.turn}` : "setup";
  return [
    `<span class="summary-progress">${escapeHtml(turnText)} ${escapeHtml(progress.stage)} ${stageProgressLabel(progress)} ${progressRatioText(progress.current)}; best ${progressRatioText(progress.best)}</span>`,
    focusedProgressText(progress),
    `<span class="muted">${escapeHtml(progress.commandTarget)}</span>`,
  ].filter(Boolean).join(" ");
}

function dockProgressText(progress) {
  if (!progress) {
    return "";
  }
  const turnText = Number.isInteger(progress.turn) ? `turn ${progress.turn}` : "setup";
  if (progress.unit === "checks") return `${turnText} ${progress.stage} ${progressRatioText(progress.current)} tests`;
  const runningText = progress.status === "running" ? " running" : "";
  const focused = focusedProgressText(progress, { plain: true });
  return `${turnText} ${progress.stage} ${stageProgressLabel(progress)} ${progressRatioText(progress.current)}; best ${progressRatioText(progress.best)}${focused ? `; ${focused}` : ""}${runningText}`;
}

function dockPhaseProgressText(phase, progress) {
  const parts = [];
  if (phase?.phase) parts.push(phase.phase);
  const target = phaseTargetText(phase) || progress?.stage || "";
  if (target) parts.push(target);
  if (progress?.current) {
    parts.push(`${stageProgressLabel(progress)} ${progressRatioText(progress.current)}${progress.unit === "checks" ? " tests" : ""}`);
    if (progress.start) parts.push(`start ${progressRatioText(progress.start)}`);
    if (progress.best && progress.best.passed > progress.current.passed) {
      parts.push(`best ${progressRatioText(progress.best)}`);
    }
    const focused = focusedProgressText(progress, { plain: true });
    if (focused) parts.push(focused);
    if (progress.status === "running") parts.push("running");
  } else if (phase?.allRequiredPassed) {
    parts.push("pass");
  }
  return parts.join(" / ");
}

function turnPhaseProgressText(phase, progress) {
  const parts = [];
  if (phase?.phase) parts.push(phase.phase);
  const target = phaseTargetText(phase) || progress?.stage || "";
  if (target) parts.push(target);
  if (progress?.current) {
    parts.push(`${stageProgressLabel(progress)} ${progressRatioText(progress.current)}${progress.unit === "checks" ? " tests" : ""}`);
    if (progress.best && progress.best.passed > progress.current.passed) {
      parts.push(`best ${progressRatioText(progress.best)}`);
    }
    const focused = focusedProgressText(progress, { plain: true });
    if (focused) parts.push(focused);
    if (progress.status === "running") parts.push("running");
  }
  return parts.join(" / ");
}

function turnPriorFailureSummary(phase, testStatus, commandStatuses, progress) {
  const activeStage = phaseTargetText(phase).match(/^pa\d+/)?.[0] ??
    progress?.stage ??
    normalizeStageName(testStatus?.targetStage);
  if (!activeStage || !TEST_STATUS_SUMMARY) {
    return { total: 0, stages: [] };
  }
  const evidence = [];
  const addStatus = (status) => {
    if (status) evidence.push({ status, recordedAt: status.recordedAt });
  };
  addStatus(phase?.testStatus);
  addStatus(phase?.primaryCheck?.testStatus);
  for (const check of phase?.checks ?? []) addStatus(check?.testStatus);
  addStatus(testStatus);
  for (const status of commandStatuses ?? []) addStatus(status);
  return TEST_STATUS_SUMMARY.summarizePriorStageFailures(evidence, activeStage);
}

function priorFailureTitle(summary) {
  return (summary?.stages ?? [])
    .map((stage) => `${stage.name}: ${stage.failed}`)
    .join(", ");
}

function progressRatioText(value) {
  if (!value) {
    return "0/?";
  }
  const total = value.total > 0 ? value.total : "?";
  const lower = value.passed ?? 0;
  const upper = Number.isFinite(value.passedUpperBound)
    ? Math.max(lower, value.passedUpperBound)
    : lower;
  return `${upper > lower ? `${lower}-${upper}` : lower}/${total}`;
}

function focusedProgressText(progress, options = {}) {
  const focused = progress?.latestFocused;
  if (!(focused?.total > 0)) {
    return "";
  }
  const text = `focused ${progressRatioText(focused)} ${focused.status ?? "unknown"}`;
  return options.plain
    ? text
    : `<span class="muted">${escapeHtml(text)}</span>`;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function testStatusText(ts, options = {}) {
  if (!ts) return "";
  const currentFull = inferCurrentFullRunStatus(ts, options.progress);
  const parts = currentFull
    ? [
        `full beginning ${testStatusPassingRange(ts)}/${ts.testsTotal} tests`,
        `full ${stageProgressLabel(options.progress)} ${testStatusPassingRange(currentFull)}/${currentFull.testsTotal} est`,
      ]
    : [`full ${testStatusPassingRange(ts)}/${ts.testsTotal} tests`];
  if (ts.stageCount > 0) parts.push(`${ts.stagesPassed}/${ts.stageCount} stages`);
  if (ts.failingStage) parts.push(ts.failingStage);
  else if (ts.allTestsPassed) parts.push("all pass");
  const timeoutText = timeoutStatusText(ts);
  if (timeoutText) parts.push(timeoutText);
  return parts.join(", ");
}

function inferCurrentFullRunStatus(ts, progress) {
  const current = progress?.current;
  if (!ts || !current || !progress.stage) {
    return null;
  }

  const statusTime = Date.parse(ts.recordedAt ?? "");
  const progressTime = Date.parse(progress.recordedAt ?? "");
  if (Number.isFinite(statusTime) && Number.isFinite(progressTime) && progressTime <= statusTime) {
    return null;
  }

  const stage = Array.isArray(ts.stages)
    ? ts.stages.find((candidate) => candidate?.name === progress.stage)
    : null;
  if (!stage) {
    return null;
  }

  const stagePassed = stagePassedCount(stage);
  const stageTotal = finitePositiveNumber(stage.total);
  const currentTotal = finitePositiveNumber(current.total);
  if (stagePassed == null || stageTotal == null || currentTotal == null) {
    return null;
  }
  if (currentTotal < stageTotal) {
    return null;
  }

  const testsTotal = Math.max(0, ts.testsTotal - stageTotal + currentTotal);
  const testsPassed = Math.min(
    testsTotal,
    Math.max(0, ts.testsPassed - stagePassed + (current.passed ?? 0)),
  );
  const currentUpper = Number.isFinite(current.passedUpperBound)
    ? Math.max(current.passed ?? 0, current.passedUpperBound)
    : current.passed ?? 0;
  const testsPassedUpperBound = Math.min(
    testsTotal,
    Math.max(0, ts.testsPassed - stagePassed + currentUpper),
  );
  return { testsPassed, testsPassedUpperBound, testsTotal };
}

function testStatusPassingRange(status) {
  const lower = status?.testsPassed ?? 0;
  const upper = Number.isFinite(status?.testsPassedUpperBound)
    ? Math.max(lower, status.testsPassedUpperBound)
    : lower;
  return upper > lower ? `${lower}-${upper}` : String(lower);
}

function stagePassedCount(stage) {
  if (Number.isFinite(stage?.passed) && stage.passed >= 0) {
    return stage.passed;
  }
  if (Number.isFinite(stage?.total) && Number.isFinite(stage?.failed)) {
    return Math.max(0, stage.total - stage.failed);
  }
  return null;
}

function finitePositiveNumber(value) {
  return Number.isFinite(value) && value > 0 ? value : null;
}

function timeoutStatusText(ts) {
  const timeoutFailures = ts.timeoutFailures ?? 0;
  const timeoutExpectationFailures = ts.timeoutExpectationFailures ?? 0;
  const parts = [];
  if (timeoutFailures > 0) {
    parts.push(`${timeoutFailures} timeout${timeoutFailures === 1 ? "" : "s"}`);
  }
  if (timeoutExpectationFailures > 0) {
    parts.push(
      `${timeoutExpectationFailures} timeout expectation mismatch${timeoutExpectationFailures === 1 ? "" : "es"}`,
    );
  }
  return parts.join(", ");
}

function latestTestStatus(records) {
  const testMap = buildTestStatusMap(records);
  let selectedTurn = null;
  let selectedStatus = null;
  for (const [turn, status] of testMap.entries()) {
    // Keep the overall header anchored to the widest report; narrow in-turn
    // commands are still reflected through the current-stage progress estimate.
    if (
      !selectedStatus ||
      compareOverallTestStatus(status, selectedStatus, turn, selectedTurn) > 0
    ) {
      selectedTurn = turn;
      selectedStatus = status;
    }
  }
  return selectedStatus == null ? null : { turn: selectedTurn, status: selectedStatus };
}

function compareOverallTestStatus(a, b, aTurn, bTurn) {
  const stageDelta = statusStageCount(a) - statusStageCount(b);
  if (stageDelta !== 0) {
    return stageDelta;
  }
  const totalDelta = statusTestTotal(a) - statusTestTotal(b);
  if (totalDelta !== 0) {
    return totalDelta;
  }
  const timeDelta = statusRecordedAtValue(a) - statusRecordedAtValue(b);
  if (timeDelta !== 0) {
    return timeDelta;
  }
  return turnSortValue(aTurn) - turnSortValue(bTurn);
}

function statusStageCount(status) {
  if (Number.isFinite(status?.stageCount) && status.stageCount >= 0) {
    return status.stageCount;
  }
  return Array.isArray(status?.stages) ? status.stages.length : 0;
}

function statusTestTotal(status) {
  return Number.isFinite(status?.testsTotal) && status.testsTotal >= 0
    ? status.testsTotal
    : 0;
}

function statusRecordedAtValue(status) {
  const value = Date.parse(status?.recordedAt ?? "");
  return Number.isFinite(value) ? value : 0;
}

function turnSortValue(turn) {
  if (Number.isInteger(turn)) {
    return turn;
  }
  if (turn === "setup") {
    return -1;
  }
  const parsed = Number.parseInt(turn, 10);
  return Number.isFinite(parsed) ? parsed : -1;
}

function selectedRunMeta() {
  return state.runs.find((run) => run.id === state.selectedRun) ?? null;
}

function turnSummaryText(items) {
  let cmds = 0, msgs = 0, files = 0, thoughts = 0;
  const subagents = new Set();
  for (const r of items) {
    const t = r.event?.item?.type;
    const et = r.eventType;
    // Codex events
    if (t === "command_execution") cmds++;
    else if (t === "agent_message") msgs++;
    else if (t === "file_change") files++;
    else if (t === "subagent") subagents.add(subagentRecordKey(r));
    // Gemini events
    else if (et === "tool_call_request") cmds++;
    else if (et === "thought") thoughts++;
  }
  // Count unique gemini content traces as messages
  const contentTraces = new Set();
  for (const r of items) {
    if (r.eventType === "content" && typeof r.event?.value === "string") {
      contentTraces.add(r.event.traceId ?? "_default");
    }
  }
  msgs += contentTraces.size;

  const parts = [];
  if (cmds) parts.push(`${cmds} cmd`);
  if (msgs) parts.push(`${msgs} msg`);
  if (files) parts.push(`${files} file`);
  if (subagents.size) parts.push(`${subagents.size} agent`);
  if (thoughts) parts.push(`${thoughts} thought`);
  return parts.join(", ") || `${items.length} events`;
}

function compactTurnUsageText(usage) {
  const normalized = normalizeUsage(usage);
  if (!normalized) return "";
  const cached = Math.min(normalized.cached_input_tokens, normalized.input_tokens);
  const uncached = Math.max(0, normalized.input_tokens - cached);
  const parts = [`${fmtInt(uncached + normalized.output_tokens)} uncached tok`];
  const cost = costEstimateText(normalized, inferPriceModel());
  if (cost !== "n/a") parts.push(cost);
  return parts.join(" / ");
}

function turnUsageComponentText(usage) {
  const normalized = normalizeUsage(usage);
  if (!normalized) return "";
  const cached = Math.min(normalized.cached_input_tokens, normalized.input_tokens);
  const uncached = Math.max(0, normalized.input_tokens - cached);
  const parts = [
    `${fmtInt(uncached)} input`,
    `${fmtInt(cached)} cached`,
    `${fmtInt(normalized.output_tokens)} output`,
    `${fmtInt(normalized.reasoning_output_tokens)} reasoning`,
  ];
  const breakdown = modelUsageBreakdownText(normalized, null, { detailed: true });
  if (breakdown) parts.push(breakdown);
  return parts.join(" / ");
}

function renderTimeline(records) {
  scrollDebug("render-timeline-before", {
    recordCount: records.length,
    childCount: timelineEl.children.length,
  });
  const options = renderTimeline.pendingOptions ?? {};
  renderTimeline.pendingOptions = {};
  rememberOpenEntryKeys();
  const usageMap = buildUsageMap(records, inferPriceModel());
  const testMap = buildTestStatusMap(records);
  const phaseMap = buildPhaseStatusMap(records);
  const durationMap = buildTurnDurationMap(records);
  const progressState = applyProgressBestCache(
    buildAgentTestProgressState(records),
    state.currentRun,
  );
  const progressMap = progressState.byTurn;
  const filtered = filterRecords(records);
  const subagentEstimateModel = buildSubagentEstimateModel(records);
  eventCountEl.textContent = `${filtered.length} / ${records.length}`;

  const turnMap = buildTurnMap(filtered);
  for (const turn of usageMap.keys()) {
    if (!turnMap.has(turn)) {
      turnMap.set(turn, []);
    }
  }
  for (const turn of testMap.keys()) {
    if (!turnMap.has(turn)) {
      turnMap.set(turn, []);
    }
  }
  for (const turn of phaseMap.keys()) {
    if (!turnMap.has(turn)) {
      turnMap.set(turn, []);
    }
  }
  for (const turn of progressMap.keys()) {
    if (!turnMap.has(turn)) {
      turnMap.set(turn, []);
    }
  }
  const sortedTurns = [...turnMap.keys()].sort((a, b) => {
    if (a === "setup") return -1;
    if (b === "setup") return 1;
    return a - b;
  });

  const lastTurn = sortedTurns[sortedTurns.length - 1];
  const urlTurns = getUrlParams().turns;
  if (options.openLatestTurn && lastTurn != null && !urlTurns.includes(String(lastTurn))) {
    urlTurns.push(String(lastTurn));
    setUrlParam("turns", urlTurns.join(","));
  }
  const hasUrlTurns = urlTurns.length > 0;
  const fragment = document.createDocumentFragment();

  for (const turn of sortedTurns) {
    const items = turnMap.get(turn) ?? [];
    const turnEl = document.createElement("div");
    turnEl.className = "turn";
    turnEl.dataset.turn = String(turn);

    // Open turns from URL, or default to last turn
    const initialOpen = hasUrlTurns ? urlTurns.includes(String(turn)) : turn === lastTurn;
    const { header: summary, body: feed } = createAccordion(turnEl, {
      initialOpen,
      headerClass: "turn-header accordion-header",
      bodyClass: "turn-feed accordion-body",
      scrollKey: turnScrollKey(turn),
      onToggle: syncOpenTurnsToUrl,
      headerTag: "div",
    });

    const label = turn === "setup" ? "Setup" : `Turn ${turn}`;
    const usage = Number.isInteger(turn)
      ? bestTurnUsage(state.shapeUsage, turn, usageMap.get(turn))
      : usageMap.get(turn);
    const phase = phaseMap.get(turn);
    const progress = progressMap.get(turn);
    const testStatus = testMap.get(turn);
    const subagents = buildSubagentStats(items, subagentEstimateModel);
    const activeTurnStartMs = activeCurrentRunTurnStartMs(selectedRunMeta(), turn, items);
    const duration = durationText(bestTurnDurationSpan(state.shapeUsage, turn, durationMap, {
      activeCurrentTurn: isActiveCurrentRunTurn(selectedRunMeta(), turn, state.events),
      activeStartMs: activeTurnStartMs,
      limitWaits: activeCurrentTurnLimitWaits(items, turn, activeTurnStartMs),
    }));
    const infoText = items.length ? turnSummaryText(items) : "pre-turn check";
    const displayEntries = buildDisplayEntries(items, { subagentEstimateModel });
    const subagentEntries = displayEntries.filter((entry) => entry.kind === "subagent");
    const parentEntries = displayEntries.filter((entry) => entry.kind !== "subagent");
    const entryWindow = displayEntryWindow(parentEntries, turn);
    const cardWindowText = turnCardWindowText(entryWindow);
    const usageExpanded = state.expandedUsageTurns.has(turn);
    const usageHtml = usage
      ? ` <button type="button" class="turn-usage" aria-expanded="${usageExpanded}" title="Show token breakdown"><span>${escapeHtml(compactTurnUsageText(usage))}</span><span class="turn-usage-detail">${escapeHtml(turnUsageComponentText(usage))}</span></button>`
      : "";
    const durationHtml = duration ? ` <span class="turn-duration">${duration}</span>` : "";
    const subagentHtml = subagents.count
      ? ` <span class="turn-subagents">${escapeHtml(subagentStatsText(subagents))}</span>`
      : "";
    const cardWindowHtml = cardWindowText ? ` <span class="turn-window">${escapeHtml(cardWindowText)}</span>` : "";
    const phaseProgressText = turnPhaseProgressText(phase, progress);
    const phaseProgressHtml = phaseProgressText
      ? ` <span class="turn-phase-progress">${escapeHtml(phaseProgressText)}</span>`
      : "";
    const priorFailures = turnPriorFailureSummary(
      phase,
      testStatus,
      progressState.testStatusesByTurn?.get(turn),
      progress,
    );
    const priorFailureHtml = priorFailures.total > 0
      ? ` <span class="turn-prior-failures" title="${escapeHtml(priorFailureTitle(priorFailures))}">${fmtInt(priorFailures.total)} prior failure${priorFailures.total === 1 ? "" : "s"}</span>`
      : "";
    summary.innerHTML = `<strong>${label}</strong> <span class="turn-info">${infoText}</span>${durationHtml}${subagentHtml}${cardWindowHtml}${phaseProgressHtml}${priorFailureHtml}${usageHtml}`;

    const usagePill = summary.querySelector(".turn-usage");
    const toggleUsage = (event) => {
      event.stopPropagation();
      const expanded = !state.expandedUsageTurns.has(turn);
      if (expanded) state.expandedUsageTurns.add(turn);
      else state.expandedUsageTurns.delete(turn);
      usagePill.setAttribute("aria-expanded", String(expanded));
    };
    usagePill?.addEventListener("click", toggleUsage);

    if (entryWindow.hidden > 0) {
      const more = document.createElement("button");
      more.type = "button";
      more.className = "turn-more";
      more.textContent = `Show all ${entryWindow.total} cards (${entryWindow.hidden} earlier hidden)`;
      const expandTurn = turn;
      more.addEventListener("click", () => {
        const snapshot = captureScrollSnapshot();
        state.fullCardTurns.add(expandTurn);
        rerenderCurrentViewPreservingScroll();
        markLayoutScrollIntent(snapshot);
      });
      feed.append(more);
    }

    entryWindow.entries.forEach((entry, offset) => {
      const el = renderDisplayEntry(entry);
      if (el) {
        if (!el.dataset.scrollKey && !el.querySelector("[data-scroll-key]")) {
          const entryIndex = entryWindow.indices?.[offset] ?? entryWindow.startIndex + offset;
          const key = scrollKeyForEntry(entry, entryIndex);
          if (key) {
            el.dataset.scrollKey = key;
          }
        }
        feed.append(el);
      }
    });
    if (subagentEntries.length) {
      const section = document.createElement("section");
      section.className = "turn-subagent-list";
      const heading = document.createElement("strong");
      heading.className = "turn-subagent-list-heading";
      heading.textContent = `Subagents (${subagentEntries.length})`;
      section.append(heading);
      subagentEntries.forEach((entry, index) => {
        const el = renderDisplayEntry(entry);
        if (!el) {
          return;
        }
        if (!el.dataset.scrollKey && !el.querySelector("[data-scroll-key]")) {
          const key = scrollKeyForEntry(entry, index);
          if (key) {
            el.dataset.scrollKey = key;
          }
        }
        section.append(el);
      });
      feed.append(section);
    }
    fragment.append(turnEl);
  }
  const contentScrollPositions = captureContentScrollPositions();
  disposeComparisonCharts(timelineEl);
  disposeProgressDockChart(timelineEl);
  timelineEl.replaceChildren(fragment);
  restoreContentScrollPositions(contentScrollPositions);
  scrollDebug("render-timeline-after", {
    recordCount: records.length,
    childCount: timelineEl.children.length,
    sortedTurns,
  });
}

// Internal scroll positions of long-output blocks (e.g. .cmd-output) keyed by
// their stable content key, so re-rendering on auto-refresh doesn't reset a
// card the user has scrolled within.
function captureContentScrollPositions() {
  const positions = new Map();
  for (const el of timelineEl.querySelectorAll("[data-content-scroll-key]")) {
    if (el.scrollTop || el.scrollLeft) {
      positions.set(el.dataset.contentScrollKey, { top: el.scrollTop, left: el.scrollLeft });
    }
  }
  return positions;
}

function restoreContentScrollPositions(positions) {
  if (!positions.size) {
    return;
  }
  for (const el of timelineEl.querySelectorAll("[data-content-scroll-key]")) {
    const saved = positions.get(el.dataset.contentScrollKey);
    if (saved) {
      el.scrollTop = saved.top;
      el.scrollLeft = saved.left;
    }
  }
}

function turnScrollKey(turn) {
  return `turn:${turn}`;
}

function rememberOpenEntryKeys() {
  for (const entry of timelineEl.querySelectorAll(".accordion[data-entry-key]")) {
    const key = entry.dataset.entryKey;
    if (!key) {
      continue;
    }
    if (entry.classList.contains("is-open")) {
      state.openEntryKeys.add(key);
    } else {
      state.openEntryKeys.delete(key);
    }
  }
}

// --- URL state ---

function getUrlParams() {
  const p = new URLSearchParams(window.location.search);
  return {
    run: p.get("run"),
    view: p.get("view"),
    page: p.get("page"),
    doc: p.get("doc"),
    turns: p.get("turns")?.split(",").filter(Boolean) ?? [],
  };
}

function setUrlParam(key, value) {
  const p = new URLSearchParams(window.location.search);
  if (value == null || value === "") p.delete(key);
  else p.set(key, value);
  const qs = p.toString();
  scrollDebug("url-replace-before", { key, value, qs });
  history.replaceState(null, "", qs ? `?${qs}` : window.location.pathname);
  scrollDebug("url-replace-after", { key, value, qs });
}

function syncOpenTurnsToUrl() {
  const open = [];
  for (const el of timelineEl.querySelectorAll(".turn.is-open")) {
    const t = el.dataset.turn;
    if (t) open.push(t);
  }
  setUrlParam("turns", open.length ? open.join(",") : null);
  scheduleOpenTurnDetailReload();
}

function scheduleOpenTurnDetailReload() {
  if (codexDetail?.value !== "open" || !state.selectedRun) {
    return;
  }
  if (state.openTurnReloadTimer) {
    window.clearTimeout(state.openTurnReloadTimer);
  }
  const scrollSnapshot = captureScrollSnapshot();
  state.openTurnReloadTimer = window.setTimeout(() => {
    state.openTurnReloadTimer = null;
    loadRun(state.selectedRun, { scrollSnapshot }).catch((error) => {
      console.error("turn detail reload failed", error);
    });
  }, 150);
}

// --- Data loading ---

async function fetchJson(url) {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`Load failed: ${response.status}`);
  }
  return response.json();
}

async function fetchText(url) {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`Load failed: ${response.status}`);
  }
  return response.text();
}

function staticDataPath(relativePath) {
  const base = `${STATIC_DATA_ROOT}/${String(relativePath ?? "").replace(/^\/+/, "")}`;
  const separator = base.includes("?") ? "&" : "?";
  return `${base}${separator}_=${Date.now()}`;
}

function staticModeForced() {
  return new URLSearchParams(window.location.search).get("static") === "1";
}

function staticExportHost() {
  const host = window.location.hostname;
  return window.location.protocol === "file:" ||
    host === "storage.googleapis.com" ||
    host === "storage.cloud.google.com" ||
    host.endsWith(".storage.googleapis.com");
}

async function loadRunCatalog() {
  if (!state.staticMode && !staticModeForced() && !staticExportHost()) {
    try {
      const [stateData, data] = await Promise.all([
        fetchJson("/api/state"),
        fetchJson("/api/runs"),
      ]);
      handleAppVersion(stateData.appVersion);
      state.staticMode = false;
      document.body.classList.toggle("is-static-viz", false);
      return {
        currentThread: stateData.currentThread ?? null,
        runs: data.runs ?? [],
      };
    } catch (error) {
      console.warn("live Ralph API unavailable; trying static export data", error);
    }
  }

  const manifest = await fetchJson(staticDataPath("runs.json"));
  state.staticMode = true;
  state.staticManifest = manifest;
  state.staticRunSummaries.clear();
  state.staticRunDocs.clear();
  state.staticComparison = null;
  document.body.classList.toggle("is-static-viz", true);
  if (combinedViewToggle) {
    combinedViewToggle.checked = false;
  }
  if (autoRefreshToggle) {
    autoRefreshToggle.checked = false;
  }
  stopAutoRefresh();
  return {
    currentThread: manifest.currentRun ?? null,
    runs: manifest.runs ?? [],
  };
}

function handleAppVersion(appVersion) {
  if (!appVersion) {
    return;
  }
  if (state.appVersion && state.appVersion !== appVersion) {
    window.location.reload();
    throw new Error("Ralph viz app updated; reloading page");
  }
  state.appVersion = appVersion;
}

async function loadStaticRunSummary(run) {
  if (!run?.dataPath) {
    throw new Error("Static run is missing dataPath");
  }
  if (state.staticRunSummaries.has(run.id)) {
    return state.staticRunSummaries.get(run.id);
  }
  const summary = await fetchJson(staticDataPath(run.dataPath));
  // Older exports keep additive root/subagent time only in comparison data.
  // Use the same full-run totals as the graph, independent of loaded cards.
  if (summary.shapeUsage && !Number.isFinite(summary.shapeUsage.totalDurationMs)) {
    const comparison = await loadStaticComparison().catch(() => null);
    const total = comparison?.runs?.find(candidate => candidate.dataPath === run.dataPath ||
      candidate.spec === run.label || candidate.spec === run.id)?.total;
    if (Number.isFinite(total?.totalDurationMs)) {
      summary.shapeUsage.totalDurationMs = total.totalDurationMs;
      summary.shapeUsage.durationMs = total.activeDurationMs ?? total.durationMs ?? summary.shapeUsage.durationMs;
    }
  }
  state.staticRunSummaries.set(run.id, summary);
  return summary;
}

async function loadStaticRunData(id, detailParams) {
  const run = state.runs.find((candidate) => candidate.id === id);
  if (!run) {
    throw new Error(`Run not found: ${id}`);
  }
  const summary = await loadStaticRunSummary(run);
  const turnEntries = selectStaticTurnEntries(summary.turns ?? [], detailParams);
  const turnPayloads = await Promise.all(turnEntries.map((turn) => fetchJson(staticDataPath(turn.path))));
  const events = turnPayloads.flatMap((payload) => payload.events ?? []);
  return {
    events,
    shapeUsage: summary.shapeUsage ?? null,
    codexDetail: staticCodexDetail(detailParams, turnEntries),
    staticSummary: summary,
  };
}

function selectStaticTurnEntries(turns, detailParams) {
  const sorted = [...turns].sort((a, b) => compareTurnKeys(a.turn, b.turn));
  const mode = detailParams.get("codex") ?? "tail";
  if (mode === "all" || mode === "none") {
    return sorted;
  }
  if (mode === "turns") {
    const wanted = new Set((detailParams.get("turns") ?? "").split(",").filter(Boolean));
    return sorted.filter((turn) => wanted.has(String(turn.turn)));
  }
  const tailTurns = Math.max(1, Number.parseInt(detailParams.get("tailTurns") ?? "2", 10) || 2);
  const numeric = sorted.filter((turn) => turn.turn !== "setup").slice(-tailTurns);
  return numeric.length ? numeric : sorted.slice(-tailTurns);
}

function compareTurnKeys(a, b) {
  if (a === "setup") return b === "setup" ? 0 : -1;
  if (b === "setup") return 1;
  return Number.parseInt(a, 10) - Number.parseInt(b, 10);
}

function staticCodexDetail(detailParams, turns) {
  const mode = detailParams.get("codex") ?? "tail";
  if (mode === "tail") {
    return { mode, tailTurns: Number.parseInt(detailParams.get("tailTurns") ?? "2", 10) || 2, static: true };
  }
  if (mode === "turns") {
    return { mode, turns: turns.map((turn) => turn.turn), static: true };
  }
  return { mode, static: true };
}

function codexDetailQueryParams() {
  const params = new URLSearchParams();
  const value = codexDetail?.value ?? "tail:2";
  params.set("usage", "fast");
  if (value === "none") {
    params.set("codex", "none");
  } else if (value === "all") {
    params.set("codex", "all");
    params.set("usage", "full");
  } else if (value === "open") {
    const turns = getUrlParams().turns;
    if (turns.length) {
      params.set("codex", "turns");
      params.set("turns", turns.join(","));
    } else {
      params.set("codex", "tail");
      params.set("tailTurns", "2");
    }
  } else {
    const match = value.match(/^tail:(\d+)$/);
    params.set("codex", "tail");
    params.set("tailTurns", match?.[1] ?? "2");
  }
  return params;
}

function combinedRunQueryParams() {
  const params = new URLSearchParams();
  params.set("codex", "tail");
  params.set("tailTurns", "2");
  params.set("maxEventsPerTurn", "50");
  params.set("usage", "fast");
  return params;
}

function requestedCombinedViewFromUrl() {
  const view = getUrlParams().view;
  return view !== "run" && view !== "single";
}

function initializeViewControls() {
  if (viewerMode) {
    const page = getUrlParams().page;
    viewerMode.value = ["compare", "runs"].includes(page) ? page : "runs";
  }
  if (combinedViewToggle) {
    combinedViewToggle.checked = requestedCombinedViewFromUrl();
  }
}

function currentViewerMode() {
  return viewerMode?.value ?? "runs";
}

function isRunsPage() {
  return currentViewerMode() === "runs";
}

function isCombinedView() {
  return !state.staticMode &&
    isRunsPage() &&
    (combinedViewToggle?.checked ?? requestedCombinedViewFromUrl());
}

async function loadRuns(options = {}) {
  const requestId = options.requestId ?? ++state.loadRequestId;
  const data = await loadRunCatalog();
  if (requestId !== state.loadRequestId) return;
  state.currentRun = data.currentThread ?? null;
  state.runs = data.runs ?? [];

  runSelect.innerHTML = "";
  if (!state.runs.length) {
    setViewTitles(isCombinedView() ? "Active Runs" : "Summary", isCombinedView() ? "Recent Cards" : "Turns");
    const opt = document.createElement("option");
    opt.textContent = "No runs found";
    runSelect.append(opt);
    summaryEl.innerHTML = "";
    disposeProgressDockChart(timelineEl);
    timelineEl.innerHTML = "";
    eventCountEl.textContent = "";
    state.shapeUsage = null;
    if (progressDock) {
      setProgressDockHtml('<span class="muted">No runs found</span>');
      updateProgressDockSpace();
    }
    return;
  }

  for (const run of state.runs) {
    const opt = document.createElement("option");
    opt.value = run.id;
    const size = formatBytes(run.size);
    const updated = fmtShort(run.mtime);
    const details = [size, updated ? `updated ${updated}` : ""].filter(Boolean).join(", ");
    opt.textContent = details ? `${run.label} (${details})` : run.label;
    runSelect.append(opt);
  }

  const urlRun = options.ignoreUrl ? null : getUrlParams().run;
  const selectedRun = options.preserveSelection ? state.selectedRun : null;
  const preferred = options.preferredRun && state.runs.some(r => r.id === options.preferredRun) ? options.preferredRun
    : selectedRun && state.runs.some(r => r.id === selectedRun) ? selectedRun
    : urlRun && state.runs.some(r => r.id === urlRun) ? urlRun
    : state.runs[0].id;
  runSelect.value = preferred;

  if (currentViewerMode() === "compare") {
    await renderComparisonView();
    return;
  }

  if (isCombinedView()) {
    await loadCombinedRuns({
      scrollSnapshot: options.scrollSnapshot,
      requestId,
    });
    return;
  }
  await loadRun(preferred, {
    stickToBottom: options.stickToBottom,
    scrollSnapshot: options.scrollSnapshot,
    requestId,
  });
}

function rustgmV1ComparisonRuns(runs) {
  return ["v1sol", "v1neon", "v1opus"]
    .map(name => runs.find(run => run.id.split("/")[0].startsWith(`${name}-`)))
    .filter(Boolean);
}

async function loadCombinedRuns(options = {}) {
  const requestId = options.requestId ?? ++state.loadRequestId;
  setCombinedModeActive(true);
  hideRunDocsPanel();
  setViewTitles("Active Runs", "Recent Cards");
  setSelectedRun(runSelect.value || state.selectedRun);
  const activeRuns = state.staticMode ? staticCombinedRuns() : state.runs.filter(isActiveRunMeta);
  const cohort = rustgmV1ComparisonRuns(state.runs);
  scheduleCombinedComparisonPanel(cohort.length ? cohort : activeRuns, { localOnly: cohort.length > 0 });
  const query = combinedRunQueryParams().toString();
  const loaded = await Promise.all(activeRuns.map(async (run) => {
    try {
      const data = state.staticMode
        ? await loadStaticRunData(run.id, combinedRunQueryParams())
        : await fetchJson(`/api/run/${encodeURIComponent(run.id)}?${query}`);
      const events = collapseMirroredCodexItems(data.events ?? []);
      const shapeUsage = normalizeShapeUsage(data.shapeUsage);
      const loadedRun = { ...run,
        ...(data.sourceProgressHistory ? { sourceProgressHistory: data.sourceProgressHistory } : {}) };
      return {
        run: loadedRun,
        events,
        shapeUsage,
        summary: buildSummary(events, shapeUsage, loadedRun),
        error: null,
      };
    } catch (error) {
      return {
        run,
        events: [],
        shapeUsage: null,
        summary: null,
        error,
      };
    }
  }));
  if (requestId !== state.loadRequestId) return;

  state.combinedRuns = loaded;
  state.events = [];
  state.shapeUsage = null;
  state.codexDetail = { mode: "tail", tailTurns: 2 };
  state.raw = [];

  let scrollSnapshot = options.scrollSnapshot ?? null;
  if (scrollSnapshot && scrollSnapshot.userScrollVersion !== state.userScrollVersion) {
    const staleScrollSnapshot = scrollSnapshot;
    scrollSnapshot = captureScrollSnapshot();
    scrollDebug("combined-load-refresh-stale-scroll-snapshot", {
      staleScrollSnapshot,
      scrollSnapshot,
      currentUserScrollVersion: state.userScrollVersion,
    });
  }
  renderCombinedRuns(loaded);
  restoreScrollAfterRender(scrollSnapshot, { immediate: true });
}

function setSelectedRun(id) {
  if (state.selectedRun !== id) {
    state.fullCardTurns.clear();
    state.expandedUsageTurns.clear();
    state.dockUsageExpanded = false;
  }
  state.selectedRun = id;
}

async function loadRun(id, options = {}) {
  if (!id) return;
  const requestId = options.requestId ?? ++state.loadRequestId;
  setCombinedModeActive(false);
  hideRunDocsPanel();
  setViewTitles("Summary", "Turns");
  scrollDebug("load-run-start", { id, hasScrollSnapshot: Boolean(options.scrollSnapshot) });
  setSelectedRun(id);
  setUrlParam("run", id);
  const detailParams = codexDetailQueryParams();
  const detailQuery = detailParams.toString();
  const data = state.staticMode
    ? await loadStaticRunData(id, detailParams)
    : await fetchJson(`/api/run/${encodeURIComponent(id)}${detailQuery ? `?${detailQuery}` : ""}`);
  if (requestId !== state.loadRequestId) return;

  const rawEvents = data.events ?? [];
  state.events = collapseMirroredCodexItems(rawEvents);
  const runMeta = state.runs.find(run => run.id === id);
  if (runMeta) runMeta.sourceProgressHistory = data.sourceProgressHistory ?? [];
  state.combinedRuns = [];
  state.shapeUsage = normalizeShapeUsage(data.shapeUsage);
  state.codexDetail = data.codexDetail ?? null;
  state.raw = rawEvents.slice();
  let scrollSnapshot = options.scrollSnapshot
    ?? (options.stickToBottom ? captureScrollSnapshot({ forceStickToBottom: true }) : null);
  if (scrollSnapshot && scrollSnapshot.userScrollVersion !== state.userScrollVersion) {
    const staleScrollSnapshot = scrollSnapshot;
    scrollSnapshot = captureScrollSnapshot();
    scrollDebug("load-run-refresh-stale-scroll-snapshot", {
      staleScrollSnapshot,
      scrollSnapshot,
      currentUserScrollVersion: state.userScrollVersion,
    });
  }
  renderSummary(state.events);
  scheduleRunComparisonPanel(state.runs.find((run) => run.id === id) ?? null, data.staticSummary ?? null);
  await renderRunDocsPanel(state.runs.find((run) => run.id === id) ?? null, data.staticSummary ?? null);
  if (requestId !== state.loadRequestId) return;
  scrollDebug("load-run-before-render", {
    id,
    eventCount: state.events.length,
    scrollSnapshot,
  });
  renderTimeline.pendingOptions = { openLatestTurn: scrollSnapshot?.stickToBottom ?? false };
  renderTimeline(state.events);
  restoreScrollAfterRender(scrollSnapshot, { immediate: true });
  scrollDebug("load-run-after-render", { id, eventCount: state.events.length });
}

function staticCombinedRuns() {
  return state.runs.slice(0, 6);
}

async function renderComparisonView() {
  const requestId = ++state.comparisonRequestId;
  setCombinedModeActive(false);
  hideRunDocsPanel();
  hideRunComparisonPanel();
  setViewTitles("Comparison", "Milestone Costs");
  state.events = [];
  state.combinedRuns = [];
  state.shapeUsage = null;
  state.codexDetail = null;
  state.raw = [];
  if (!timelineEl.querySelector(".comparison-charts")) {
    summaryEl.innerHTML = '<div class="summary-wide muted">Loading comparison...</div>';
  }
  let comparison;
  try {
    comparison = await loadComparison();
  } catch (error) {
    if (requestId !== state.comparisonRequestId || currentViewerMode() !== "compare") return;
    summaryEl.innerHTML = `<div class="summary-wide muted">Comparison unavailable: ${escapeHtml(error.message)}</div>`;
    disposeComparisonCharts(timelineEl);
    disposeProgressDockChart(timelineEl);
    timelineEl.innerHTML = "";
    eventCountEl.textContent = "";
    setProgressDockHtml('<span class="muted">Comparison unavailable</span>');
    updateProgressDockSpace();
    return;
  }
  if (requestId !== state.comparisonRequestId || currentViewerMode() !== "compare") return;
  if (!comparison) {
    summaryEl.innerHTML = '<div class="summary-wide muted">No comparison data exported.</div>';
    disposeComparisonCharts(timelineEl);
    disposeProgressDockChart(timelineEl);
    timelineEl.innerHTML = "";
    eventCountEl.textContent = "";
    return;
  }
  const displayLayout = state.comparisonLayout;
  const displayRows = ASSIGNMENT_LAYOUT.comparisonRows(comparison, displayLayout);
  const maxPa = displayRows.length;
  const requested = Number.parseInt(state.compareThrough ?? maxPa, 10);
  const through = Math.max(1, Math.min(maxPa, Number.isFinite(requested) ? requested : maxPa));
  state.compareThrough = through;
  const rows = displayRows.slice(0, through);
  const runOrder = comparisonRunOrder(comparison.runs);
  const orderedRuns = runOrder.map((index) => comparison.runs[index]);
  const totals = runOrder.map((index) => comparisonTotalForRows(rows, index));
  await ensureEChartsLoaded();
  if (requestId !== state.comparisonRequestId || currentViewerMode() !== "compare") return;
  summaryEl.innerHTML = `
    <div><strong>through</strong><select id="compareThrough" class="comparison-select">${comparisonThroughOptions(displayRows, through)}</select></div>
    <div><strong>runs</strong>${fmtInt(comparison.runs.length)}</div>
    <div><strong>view</strong><select id="compareLayout" class="comparison-select">${comparisonLayoutOptions(displayLayout)}</select></div>
    <div><strong>generated</strong>${fmt(comparison.generatedAt)}</div>
    <div class="summary-wide"><strong>pricing</strong>${escapeHtml(comparison.runs.map((run) => `${run.label}=${run.model ?? "provider"}`).join(", "))}</div>
  `;
  const input = document.getElementById("compareThrough");
  input?.addEventListener("change", () => {
    state.compareThrough = Number.parseInt(input.value, 10);
    renderComparisonView().catch((error) => console.error("comparison render failed", error));
  });
  document.getElementById("compareLayout")?.addEventListener("change", (event) => {
    state.comparisonLayout = event.target.value;
    state.compareThrough = null;
    state.combinedComparisonThrough = null;
    state.runComparisonThrough.clear();
    renderComparisonView().catch((error) => console.error("comparison render failed", error));
  });

  const table = document.createElement("table");
  table.className = "comparison-table";
  const header = document.createElement("thead");
  header.innerHTML = `
    <tr>
      <th>Milestone</th>
      ${orderedRuns.map((run) => `<th>${runRepositoryLinkHtml(run, run.label)}</th>`).join("")}
    </tr>
  `;
  table.append(header);
  const body = document.createElement("tbody");
  const totalRow = document.createElement("tr");
  totalRow.className = "comparison-total";
  totalRow.innerHTML = `<th>Total</th>${totals.map((total) => `<td>${comparisonCellHtml(total)}</td>`).join("")}`;
  body.append(totalRow);
  for (const row of rows) {
    const tr = document.createElement("tr");
    tr.className = row.legacy ? "comparison-legacy" : "";
    tr.innerHTML = `
      <th>${escapeHtml(row.label ?? row.pa)}${row.note ? `<div class="comparison-meta">${escapeHtml(row.note)}</div>` : ""}</th>
      ${runOrder.map((index) => `<td>${comparisonCellHtml(row.runs[index])}</td>`).join("")}
    `;
    body.append(tr);
  }
  table.append(body);
  const content = document.createElement("div");
  content.className = "comparison-content";
  const charts = renderComparisonCharts(rows, runOrder, orderedRuns);
  const tableScroll = document.createElement("div");
  tableScroll.className = "comparison-table-scroll";
  tableScroll.append(table);
  content.append(charts, tableScroll);
  disposeComparisonCharts(timelineEl);
  disposeProgressDockChart(timelineEl);
  timelineEl.replaceChildren(content);
  hydrateComparisonCharts(charts, rows, runOrder, orderedRuns);
  eventCountEl.textContent = `${fmtInt(rows.length)} milestones / ${fmtInt(comparison.runs.length)} runs`;
  if (progressDock) {
    setProgressDockHtml(`
      <strong>Compare</strong>
      <span class="dock-main">through ${escapeHtml(rows.at(-1)?.label ?? "")}</span>
      <span class="dock-meta">${fmtInt(comparison.runs.length)} runs</span>
    `);
    updateProgressDockSpace();
  }
}

async function loadComparison({ runs = state.runs.filter(isActiveRunMeta), localOnly = false } = {}) {
  if (state.staticMode) return loadStaticComparison();
  const params = new URLSearchParams();
  if (localOnly) params.set("localOnly", "1");
  for (const run of runs) {
    params.append("run", run.id);
  }
  return fetchJson(`/api/comparison?${params}`);
}

async function loadStaticComparison() {
  if (state.staticComparison) {
    return state.staticComparison;
  }
  const comparisonEntry = state.staticManifest?.comparisons?.[0];
  if (!comparisonEntry?.path) {
    return null;
  }
  state.staticComparison = await fetchJson(staticDataPath(comparisonEntry.path));
  return state.staticComparison;
}

function comparisonRunOrder(runs) {
  // Give shown runs the most distinct colors before allocating any to hidden runs.
  return runs.map((_, index) => index).filter(index => runs[index]?.progressModel?.kind !== "source-files").sort((a, b) =>
    Number(comparisonRunVisible(runs[b], b)) - Number(comparisonRunVisible(runs[a], a))
    || Number(runs[b]?.highlighted === true) - Number(runs[a]?.highlighted === true)
    || a - b);
}

function comparisonLayoutOptions(selected) {
  return [["capabilities", "Grouped capabilities"], ["v2", "V2 PA order"],
    ["v3", "V3 PA order"], ["v4", "V4 PA order"], ["v5", "V5 PA order"], ["v9", "V9 PA order"],
    ["rustgm", "RustGM PA order"]]
    .map(([value, label]) => `<option value="${value}"${value === selected ? " selected" : ""}>${label}</option>`).join("");
}

function comparisonThroughOptions(rows, through) {
  return rows.map((row, index) => `<option value="${index + 1}"${index + 1 === through ? " selected" : ""}>${escapeHtml(row.label ?? row.pa)}</option>`).join("");
}

function comparisonWorkTableHtml(rows, runOrder, runs) {
  const body = runOrder.map((runIndex, position) => {
    const work = ASSIGNMENT_LAYOUT.sumWorkBreakdowns(rows.map(row => row.runs?.[runIndex]));
    if (!work.upgrade && !work.repair) return "";
    const label = escapeHtml(runs[position]?.label ?? `run ${runIndex + 1}`);
    const parts = [["Original work", work.original], ["Upgrade", work.upgrade], ["Repairs", work.repair]]
      .filter(([, part]) => part);
    const lines = parts.map(([name, part], index) => `<tr>
      ${index === 0 ? `<th rowspan="${parts.length}" scope="rowgroup">${label}</th>` : ""}
      <th scope="row">${name}</th><td>${fmtInt(part.turns)}</td>
      <td>${formatHhhMmSs(part.durationMs)}</td><td>${formatHhhMmSs(part.totalDurationMs)}</td>
      <td>${fmtInt(part.tokens)}</td><td>${fmtInt(part.cachedTokens)}</td><td>${formatUsd(part.cost)}</td>
    </tr>`).join("");
    return `<tbody>${lines}</tbody>`;
  }).join("");
  if (!body) return "";
  return `<div class="comparison-table-scroll"><table class="comparison-table comparison-work-table">
    <thead><tr><th>Run</th><th>Work</th><th>Turns</th><th>Active time</th><th>Agent time</th>
      <th>Tokens</th><th>Of which cached</th><th>Cost</th></tr></thead>${body}</table></div>`;
}

function comparisonMilestoneDetailsHtml(row, runOrder, runs) {
  return `<strong>${escapeHtml(row.label ?? row.pa)}</strong>
    ${row.note ? `<p class="comparison-meta">${escapeHtml(row.note)}</p>` : ""}
    ${comparisonWorkTableHtml([row], runOrder, runs)}
    ${runOrder.map((runIndex, position) => `<div class="comparison-breakdown-run">
      <strong>${escapeHtml(runs[position]?.label ?? `run ${runIndex + 1}`)}</strong>
      ${comparisonCellHtml(row.runs?.[runIndex])}</div>`).join("")}`;
}

function showComparisonMilestoneDetails(container, index, rows, runOrder, runs, open = true) {
  const row = rows[index];
  if (!row) return;
  const details = container.querySelector(".comparison-breakdowns");
  details.querySelector("select").value = String(index + 1);
  details.querySelector(".comparison-breakdown-body").innerHTML = comparisonMilestoneDetailsHtml(row, runOrder, runs);
  for (const native of details.querySelectorAll(".comparison-native-details")) native.open = true;
  if (open) details.open = true;
}

function renderComparisonCharts(rows, runOrder, orderedRuns) {
  const wrap = document.createElement("div");
  wrap.className = "comparison-charts";
  const legend = comparisonRunLegendHtml(orderedRuns);
  const explanation = '<p class="comparison-explanation">Spending grouped by capability, not chronology. All earlier-only work is included; matched milestones may have different requirements. Select a point for original PA details.</p>';
  const workTable = comparisonWorkTableHtml(rows, runOrder, orderedRuns);
  const workDetails = workTable ? `<details class="comparison-work" open>
    <summary>Upgrade and repair breakdown</summary>
    <p>Totals for the displayed range. Upgrade covers formatting and requalification at the release target.
    Repairs include implementation and review on reopened assignments. The charts include all three categories.</p>
    ${workTable}</details>` : "";
  const breakdowns = workDetails + `<details class="comparison-breakdowns"><summary>Milestone / original PA details</summary>
    <select class="comparison-select" aria-label="Milestone details">${comparisonThroughOptions(rows, rows.length)}</select>
    <div class="comparison-breakdown-body"></div></details>`;
  if (window.echarts) {
    wrap.innerHTML = legend + explanation + [
      comparisonChartShellHtml("Accumulated Cost", "cost"),
      comparisonChartShellHtml("Accumulated Active Time", "runtime"),
    ].join("") + breakdowns;
    return wrap;
  }
  wrap.innerHTML = legend + explanation + [
    comparisonAreaChartHtml("Accumulated Cost", rows, runOrder, orderedRuns, {
      field: "cost",
      format: formatUsd,
      axis: formatCompactUsd,
    }),
    comparisonAreaChartHtml("Accumulated Active Time", rows, runOrder, orderedRuns, {
      field: "durationMs",
      secondaryField: "totalDurationMs",
      format: (value) => formatHhhMmSs(value),
      axis: formatCompactDuration,
    }),
  ].join("") + breakdowns;
  return wrap;
}

const COMPARISON_CHART_PALETTE = [
  "#ff9e64",
  "#7aa2f7",
  "#9ece6a",
  "#f7768e",
  "#bb9af7",
  "#73daca",
  "#f5df66",
  "#ff79c6",
  "#4db6ac",
  "#b8c7e0",
  "#c5a16c",
  "#c77dff",
  "#54c3f1",
  "#d5ed9a",
  "#d47676",
  "#a0a0ff",
  "#f6bfce",
  "#39e0b6",
  "#e3b949",
  "#8fae7a",
];

function comparisonRunKey(run, index) {
  const parts = [run?.spec, run?.dataPath, run?.label, run?.model]
    .map((value) => cleanText(value))
    .filter(Boolean);
  return parts.length ? encodeURIComponent(parts.join("\0")) : `run-${index}`;
}

function comparisonRunDefaultVisible(run) {
  const shared = globalThis.RALPH_COMPARISON_RUN_VISIBILITY?.defaultVisible;
  if (typeof shared === "function") {
    return shared(run);
  }
  if (run?.highlighted === true) {
    return true;
  }
  return run?.comparisonReachedPa34 === true || run?.comparisonComplete === true;
}

function comparisonRunVisible(run, index) {
  const key = comparisonRunKey(run, index);
  return state.comparisonRunVisibility.has(key)
    ? state.comparisonRunVisibility.get(key)
    : comparisonRunDefaultVisible(run);
}

function comparisonRunColor(run, index) {
  return COMPARISON_CHART_PALETTE[index]
    ?? `hsl(${Math.round((index * 137.508) % 360)} 65% 68%)`;
}

function comparisonRunLegendHtml(orderedRuns) {
  const items = orderedRuns.map((run, index) => {
    const label = run?.label ?? `run ${index + 1}`;
    const checked = comparisonRunVisible(run, index) ? " checked" : "";
    return `
      <label class="comparison-run-legend-item">
        <input type="checkbox" data-comparison-run-index="${index}"${checked} />
        <i style="background:${comparisonRunColor(run, index)}"></i>
        <span>${escapeHtml(label)}</span>
      </label>
    `;
  }).join("");
  return `
    <div class="comparison-run-legend" role="group" aria-label="Visible graph runs">
      <strong>Runs</strong>
      ${items}
    </div>
  `;
}

async function ensureEChartsLoaded() {
  if (window.echarts) {
    return true;
  }
  if (!echartsLoadPromise) {
    echartsLoadPromise = new Promise((resolve) => {
      let settled = false;
      const finish = (value) => {
        if (settled) {
          return;
        }
        settled = true;
        resolve(value);
      };
      window.setTimeout(() => finish(Boolean(window.echarts)), 5000);
      const existing = document.querySelector(`script[src="${ECHARTS_CDN_URL}"]`);
      if (existing) {
        existing.addEventListener("load", () => finish(Boolean(window.echarts)), { once: true });
        existing.addEventListener("error", () => finish(false), { once: true });
        return;
      }
      const script = document.createElement("script");
      script.src = ECHARTS_CDN_URL;
      script.async = true;
      script.onload = () => finish(Boolean(window.echarts));
      script.onerror = () => finish(false);
      document.head.append(script);
    });
  }
  return echartsLoadPromise;
}

function comparisonChartShellHtml(title, metric) {
  return `
    <section class="comparison-chart">
      <div class="comparison-chart-title">
        <strong>${escapeHtml(title)}</strong>
        <span>${metric === "cost" ? "USD" : "HHH:MM:SS · hover for total agent time"}</span>
      </div>
      <div class="comparison-echart" data-comparison-chart="${escapeHtml(metric)}"></div>
    </section>
  `;
}

function hydrateComparisonCharts(container, rows, runOrder, orderedRuns) {
  if (!container?.querySelector) {
    return;
  }
  if (window.echarts) {
    const costEl = container.querySelector('[data-comparison-chart="cost"]');
    const runtimeEl = container.querySelector('[data-comparison-chart="runtime"]');
    if (costEl) {
      renderEChartArea(costEl, "Accumulated Cost", rows, runOrder, orderedRuns, {
        field: "cost",
        valueFormatter: formatUsd,
        axisFormatter: formatCompactUsd,
        tooltipFormatter: formatUsd,
      });
    }
    if (runtimeEl) {
      renderEChartArea(runtimeEl, "Accumulated Active Time", rows, runOrder, orderedRuns, {
        field: "durationMs",
        secondaryField: "totalDurationMs",
        secondaryLabel: "total agent time",
        valueFormatter: formatHhhMmSs,
        axisFormatter: formatCompactDuration,
        tooltipFormatter: formatHhhMmSs,
      });
    }
  }
  hydrateComparisonRunLegend(container, orderedRuns);
  const detailSelect = container.querySelector(".comparison-breakdowns select");
  detailSelect?.addEventListener("change", () => {
    showComparisonMilestoneDetails(container, Number(detailSelect.value) - 1, rows, runOrder, orderedRuns);
  });
  showComparisonMilestoneDetails(container, rows.length - 1, rows, runOrder, orderedRuns, false);
}

function hydrateComparisonRunLegend(container, orderedRuns) {
  for (const input of container.querySelectorAll("[data-comparison-run-index]")) {
    input.addEventListener("change", () => {
      const index = Number.parseInt(input.dataset.comparisonRunIndex, 10);
      const run = orderedRuns[index];
      if (!run || !Number.isInteger(index)) {
        return;
      }
      state.comparisonRunVisibility.set(comparisonRunKey(run, index), input.checked);
      const action = input.checked ? "legendSelect" : "legendUnSelect";
      for (const chartEl of container.querySelectorAll(".comparison-echart")) {
        window.echarts?.getInstanceByDom?.(chartEl)?.dispatchAction?.({
          type: action,
          name: run.label ?? `run ${index + 1}`,
        });
      }
      for (const fallback of container.querySelectorAll(`[data-comparison-series="${index}"]`)) {
        fallback.style.display = input.checked ? "" : "none";
      }
    });
  }
}

function renderEChartArea(el, title, rows, runOrder, orderedRuns, metric) {
  window.echarts.getInstanceByDom?.(el)?.dispose?.();
  const chart = window.echarts.init(el, null, { renderer: "canvas" });
  const labels = rows.map((row) => row.label ?? row.pa);
  const series = comparisonCumulativeSeries(
    rows,
    runOrder,
    orderedRuns,
    metric.field,
    metric.secondaryField,
  );
  const hasSecondary = Boolean(metric.secondaryField);
  const colors = series.map((run, index) => comparisonRunColor(run, index));
  const colorBySeries = new Map(series.map((run, index) => [run.label, colors[index]]));
  const chartEmpty = cssThemeColor("--chart-empty", "#111");
  const responsiveLayout = comparisonEChartResponsiveLayout(el.clientWidth);
  chart.setOption({
    color: colors,
    backgroundColor: "transparent",
    animationDuration: 550,
    tooltip: {
      trigger: "axis",
      confine: true,
      backgroundColor: cssThemeColor("--surface-raised", "#171717"),
      borderColor: cssThemeColor("--border", "#333"),
      textStyle: { color: cssThemeColor("--text", "#ddd"), fontSize: 12 },
      formatter: (params) => comparisonChartTooltipHtml(
        params,
        colorBySeries,
        metric.tooltipFormatter,
        metric.secondaryLabel,
        rows,
        runOrder,
        orderedRuns,
        metric.field,
      ),
    },
    legend: {
      show: false,
      selected: Object.fromEntries(series.map((run, index) => [
        run.label,
        comparisonRunVisible(orderedRuns[index], index),
      ])),
    },
    grid: responsiveLayout.grid,
    xAxis: {
      type: "category",
      boundaryGap: false,
      data: labels,
      axisLine: { lineStyle: { color: "#555" } },
      axisTick: { lineStyle: { color: "#444" } },
      axisLabel: {
        color: "#999",
        interval: "auto",
        rotate: responsiveLayout.labelRotation,
        formatter: (value) => comparisonAxisLabel(value, responsiveLayout.labelLimit),
        margin: 14,
        hideOverlap: true,
        showMinLabel: true,
        showMaxLabel: true,
      },
    },
    yAxis: {
      type: "value",
      splitLine: { lineStyle: { color: "#252525" } },
      axisLabel: {
        color: "#999",
        formatter: (value) => metric.axisFormatter(Number(value) || 0),
      },
    },
    series: series.flatMap((run, runIndex) => {
      const color = colors[runIndex];
      const finalPoint = run.points.at(-1) ?? null;
      const active = {
        id: `comparison-${metric.field}-${runIndex}-active`,
        name: run.label,
        type: "line",
        smooth: false,
        connectNulls: false,
        symbol: "none",
        showSymbol: true,
        lineStyle: {
          color,
          width: run.highlighted ? 4 : 2.1,
          opacity: run.highlighted ? 1 : 0.72,
        },
        areaStyle: { opacity: run.highlighted ? 0.26 : 0.1 },
        z: run.highlighted ? 10 : 2,
        markArea: {
          silent: true,
          itemStyle: { color: cssThemeColor("--muted", "#888"), opacity: 0.07 },
          data: rows.flatMap((row, index) => row.legacy && runIndex === 0
            ? [[{ xAxis: Math.max(0, index - 0.45) }, { xAxis: index + 0.45 }]] : []),
        },
        emphasis: { focus: "series" },
        data: rows.map((_, index) => {
          const point = run.points.find((candidate) => candidate.index === index);
          if (!point) {
            return null;
          }
          const isFinal = finalPoint && point.index === finalPoint.index;
          if (!isFinal) {
            return Number(point.value) || 0;
          }
          const complete = point.status === "complete";
          return {
            value: Number(point.value) || 0,
            symbol: "circle",
            symbolSize: 9,
            itemStyle: {
              color: complete ? color : chartEmpty,
              borderColor: color,
              borderWidth: complete ? 1.5 : 2.4,
            },
          };
        }),
      };
      if (!hasSecondary) {
        return [active];
      }
      return [active, {
        id: `comparison-${metric.field}-${runIndex}-total`,
        name: run.label,
        type: "line",
        smooth: false,
        connectNulls: false,
        symbol: "none",
        silent: true,
        lineStyle: {
          color,
          type: "dashed",
          width: run.highlighted ? 2.4 : 1.6,
          opacity: 0,
        },
        emphasis: { disabled: true },
        z: run.highlighted ? 9 : 3,
        data: rows.map((_, index) => {
          const point = run.points.find((candidate) => candidate.index === index);
          return point ? { value: Number(point.secondaryValue) || 0 } : null;
        }),
      }];
    }),
  });
  chart.on("click", (params) => {
    if (Number.isInteger(params.dataIndex)) {
      showComparisonMilestoneDetails(el.closest(".comparison-charts"), params.dataIndex, rows, runOrder, orderedRuns);
    }
  });
  if (hasSecondary) {
    let totalsVisible = false;
    const setTotalsVisible = (visible) => {
      if (totalsVisible === visible) {
        return;
      }
      totalsVisible = visible;
      chart.setOption({
        series: series.map((run, runIndex) => ({
          id: `comparison-${metric.field}-${runIndex}-total`,
          lineStyle: { opacity: visible ? (run.highlighted ? 0.9 : 0.58) : 0 },
        })),
      });
    };
    chart.on("updateAxisPointer", () => setTotalsVisible(true));
    chart.getZr().on("globalout", () => setTotalsVisible(false));
  }
  const resize = () => {
    chart.resize();
    const layout = comparisonEChartResponsiveLayout(el.clientWidth);
    chart.setOption({
      grid: layout.grid,
      xAxis: { axisLabel: {
        rotate: layout.labelRotation,
        formatter: (value) => comparisonAxisLabel(value, layout.labelLimit),
      } },
    }, { lazyUpdate: true });
  };
  if (window.ResizeObserver) {
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    el._ralphResizeObserver = observer;
  } else {
    window.addEventListener("resize", resize, { passive: true });
  }
}

function comparisonEChartResponsiveLayout(width) {
  const compact = Number(width) > 0 && Number(width) <= 480;
  return {
    grid: {
      left: compact ? 8 : 54,
      right: compact ? 6 : 20,
      top: 10,
      bottom: compact ? 10 : 20,
      containLabel: true,
    },
    labelRotation: compact ? 35 : 45,
    labelLimit: compact ? 14 : 22,
  };
}

function comparisonAxisLabel(value, limit) {
  const label = String(value);
  return label.length > limit ? `${label.slice(0, limit - 1)}…` : label;
}

function comparisonChartTooltipHtml(params, colorBySeries, valueFormatter, secondaryLabel = null,
  milestones = [], runOrder = [], runs = [], field = "cost") {
  const list = Array.isArray(params) ? params : [params];
  const axisLabel = list.find(Boolean)?.axisValueLabel ?? "";
  const grouped = new Map();
  const milestone = milestones[list.find(Boolean)?.dataIndex];
  for (const param of list.filter((candidate) => candidate?.value != null)) {
    const key = param.seriesName ?? "";
    const entry = grouped.get(key) ?? { active: null, total: null, param };
    if (String(param.seriesId ?? "").endsWith("-total")) {
      entry.total = Number(param.value) || 0;
    } else {
      entry.active = Number(param.value) || 0;
    }
    grouped.set(key, entry);
  }
  const rows = [...grouped.entries()]
    .map(([seriesName, entry]) => {
      const color = colorBySeries.get(seriesName) ?? entry.param?.color ?? "#999";
      const active = entry.active ?? entry.total ?? 0;
      const total = entry.total ?? active;
      const values = secondaryLabel
        ? `<strong>active ${escapeHtml(valueFormatter(active))}</strong><span>${escapeHtml(secondaryLabel)} ${escapeHtml(valueFormatter(total))}</span>`
        : `<strong>${escapeHtml(valueFormatter(active))}</strong>`;
      const position = runs.findIndex((run) => run.label === seriesName);
      const summary = milestone?.runs?.[runOrder[position]];
      const nativeDetail = summary?.status === "not required" ? "Not separately required"
        : summary?.sources?.map((source) => `${source.pa.toUpperCase()} ${valueFormatter(source.summary?.[field] ?? 0)} (${source.summary?.status ?? "not started"})`).join(" + ");
      const work = summary?.workBreakdown;
      const extra = [["Upgrade", work?.upgrade], ["Repairs", work?.repair]]
        .filter(([, part]) => part).map(([label, part]) => `${label} ${valueFormatter(part[field])}`).join(" · ");
      return `
        <div class="comparison-tooltip-row">
          <span class="comparison-tooltip-dot" style="background:${escapeHtml(color)}"></span>
          <span>${escapeHtml(seriesName)}${nativeDetail ? `<span class="comparison-tooltip-native">${escapeHtml(nativeDetail)}</span>` : ""}
            ${extra ? `<span class="comparison-tooltip-native">${escapeHtml(extra)}</span>` : ""}</span>
          <span class="comparison-tooltip-values">${values}</span>
        </div>
      `;
    })
    .join("");
  return `
    <div class="comparison-tooltip">
      <div class="comparison-tooltip-title">${escapeHtml(axisLabel)}</div>
      ${milestone?.note ? `<div class="comparison-meta">${escapeHtml(milestone.note)}</div>` : ""}
      ${rows}
    </div>
  `;
}

function comparisonAreaChartHtml(title, rows, runOrder, orderedRuns, metric) {
  const width = 920;
  const height = 260;
  const pad = { left: 54, right: 20, top: 28, bottom: 42 };
  const plotWidth = width - pad.left - pad.right;
  const plotHeight = height - pad.top - pad.bottom;
  const series = comparisonCumulativeSeries(
    rows,
    runOrder,
    orderedRuns,
    metric.field,
    metric.secondaryField,
  );
  const maxValue = Math.max(1, ...series.flatMap((run) => run.points.flatMap((point) => [
    point.value,
    point.secondaryValue ?? point.value,
  ])));
  const xFor = (index) => pad.left + (rows.length <= 1 ? 0 : (index / (rows.length - 1)) * plotWidth);
  const yFor = (value) => pad.top + plotHeight - (value / maxValue) * plotHeight;
  const ticks = comparisonChartTicks(maxValue, 4);
  const xLabels = comparisonXLabels(rows);
  const chartEmpty = cssThemeColor("--chart-empty", "#111");
  const paths = series.map((run, runIndex) => {
    if (!run.points.length) {
      return "";
    }
    const color = comparisonRunColor(run, runIndex);
    const segments = [];
    for (const point of run.points) {
      if (segments.at(-1)?.at(-1)?.index !== point.index - 1) segments.push([]);
      segments.at(-1).push(point);
    }
    const segmentPath = (points, field) => points.map((point, index) => `${index === 0 ? "M" : "L"} ${xFor(point.index).toFixed(1)} ${yFor(point[field] ?? point.value).toFixed(1)}`).join(" ");
    const line = segments.map((points) => segmentPath(points, "value")).join(" ");
    const totalLine = metric.secondaryField
      ? segments.map((points) => segmentPath(points, "secondaryValue")).join(" ")
      : "";
    const finalPoint = run.points.at(-1);
    const complete = finalPoint.status === "complete";
    const area = segments.map((points) => `${segmentPath(points, "value")} L ${xFor(points.at(-1).index).toFixed(1)} ${yFor(0).toFixed(1)} L ${xFor(points[0].index).toFixed(1)} ${yFor(0).toFixed(1)} Z`).join(" ");
    return `
      <g data-comparison-series="${runIndex}"${comparisonRunVisible(orderedRuns[runIndex], runIndex) ? "" : ' style="display:none"'}>
        ${totalLine ? `<path class="comparison-total-line" d="${totalLine}" stroke="${color}" />` : ""}
        <path class="comparison-area-fill" d="${area}" fill="${color}" style="--series-color:${color};fill-opacity:${run.highlighted ? "0.25" : "0.1"}" />
        <path class="comparison-area-line" d="${line}" stroke="${color}" style="stroke-width:${run.highlighted ? "4" : "2.1"};opacity:${run.highlighted ? "1" : "0.72"}" />
        <circle cx="${xFor(finalPoint.index).toFixed(1)}" cy="${yFor(finalPoint.value).toFixed(1)}" r="4.8" fill="${complete ? color : chartEmpty}" stroke="${color}" stroke-width="${complete ? "1.5" : "2.4"}" />
      </g>
    `;
  }).join("");
  const latest = series.map((run, runIndex) => {
    const color = comparisonRunColor(run, runIndex);
    const value = run.points.at(-1)?.value ?? 0;
    const totalValue = run.points.at(-1)?.secondaryValue ?? value;
    const display = comparisonRunVisible(orderedRuns[runIndex], runIndex) ? "" : ' style="display:none"';
    const total = metric.secondaryField ? ` active / ${escapeHtml(metric.format(totalValue))} total` : "";
    return `<span data-comparison-series="${runIndex}"${display}><i style="background:${color}"></i>${escapeHtml(run.label)} ${escapeHtml(metric.format(value))}${total}</span>`;
  }).join("");
  return `
    <section class="comparison-chart">
      <div class="comparison-chart-title">
        <strong>${escapeHtml(title)}</strong>
        <span>${escapeHtml(metric.format(maxValue))}${metric.secondaryField ? " total scale · hover" : " max"}</span>
      </div>
      <svg class="comparison-chart-svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeHtml(title)} by milestone">
        ${rows.flatMap((row, index) => row.legacy ? [`<rect x="${xFor(index - 0.45)}" y="${pad.top}" width="${xFor(0.9) - xFor(0)}" height="${plotHeight}" fill="currentColor" opacity="0.07" />`] : []).join("")}
        ${ticks.map((tick) => {
          const y = yFor(tick);
          return `
            <line class="comparison-grid" x1="${pad.left}" y1="${y.toFixed(1)}" x2="${width - pad.right}" y2="${y.toFixed(1)}" />
            <text class="comparison-axis-label" x="${pad.left - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end">${escapeHtml(metric.axis(tick))}</text>
          `;
        }).join("")}
        ${xLabels.map(({ index, label }) => {
          const x = xFor(index);
          return `
            <line class="comparison-tick" x1="${x.toFixed(1)}" y1="${height - pad.bottom}" x2="${x.toFixed(1)}" y2="${height - pad.bottom + 5}" />
            <text class="comparison-axis-label" x="${x.toFixed(1)}" y="${height - 18}" text-anchor="middle"><title>${escapeHtml(label)}</title>${escapeHtml(comparisonAxisLabel(label, 14))}</text>
          `;
        }).join("")}
        <line class="comparison-axis" x1="${pad.left}" y1="${height - pad.bottom}" x2="${width - pad.right}" y2="${height - pad.bottom}" />
        <line class="comparison-axis" x1="${pad.left}" y1="${pad.top}" x2="${pad.left}" y2="${height - pad.bottom}" />
        ${paths}
      </svg>
      <div class="comparison-chart-legend">${latest}</div>
    </section>
  `;
}

function cssThemeColor(name, fallback) {
  const value = window.getComputedStyle?.(document.documentElement)?.getPropertyValue(name)?.trim();
  return value || fallback;
}

function comparisonCumulativeSeries(rows, runOrder, orderedRuns, field, secondaryField = null) {
  return runOrder.map((runIndex, position) => ({
      label: orderedRuns[position]?.label ?? `run ${position + 1}`,
      highlighted: orderedRuns[position]?.highlighted === true,
      points: ASSIGNMENT_LAYOUT.cumulativePoints(rows, runIndex, field, secondaryField),
  }));
}

function comparisonSummaryStarted(summary) {
  return ASSIGNMENT_LAYOUT.summaryStarted(summary);
}

function comparisonChartTicks(maxValue, count) {
  const ticks = [];
  for (let index = 0; index <= count; index += 1) {
    ticks.push((maxValue * index) / count);
  }
  return ticks;
}

function comparisonXLabels(rows) {
  if (rows.length <= 1) {
    return rows.length ? [{ index: 0, label: rows[0].label ?? rows[0].pa }] : [];
  }
  const labels = new Map();
  const step = Math.max(1, Math.ceil((rows.length - 1) / 6));
  for (let index = 0; index < rows.length; index += step) {
    labels.set(index, rows[index].label ?? rows[index].pa);
  }
  labels.set(rows.length - 1, rows.at(-1).label ?? rows.at(-1).pa);
  return [...labels.entries()].map(([index, label]) => ({ index, label }));
}

function formatCompactUsd(value) {
  const amount = Number(value) || 0;
  if (amount >= 1000) {
    return `$${(amount / 1000).toFixed(1)}k`;
  }
  return `$${amount.toFixed(0)}`;
}

function formatCompactDuration(durationMs) {
  const hours = Math.max(0, Number(durationMs) || 0) / 3600000;
  if (hours >= 100) {
    return `${Math.round(hours)}h`;
  }
  return `${hours.toFixed(1)}h`;
}

function comparisonTotalForRows(rows, runIndex) {
  const result = rows.reduce((total, row) => {
    const summary = row.runs?.[runIndex];
    return {
      turns: [...total.turns, ...(summary?.turns ?? [])],
      durationMs: total.durationMs + (summary?.durationMs ?? 0),
      totalDurationMs: total.totalDurationMs + (
        summary?.totalDurationMs ?? summary?.durationMs ?? 0
      ),
      cost: total.cost + (summary?.cost ?? 0),
      status: total.status === "partial" || summary?.status === "partial" ? "partial" : "complete",
    };
  }, { turns: [], durationMs: 0, totalDurationMs: 0, cost: 0, status: "complete" });
  const required = rows.map((row) => row.runs?.[runIndex]).filter((summary) => summary?.status !== "not required");
  result.status = !required.some(comparisonSummaryStarted) ? "not started"
    : required.every((summary) => summary?.status === "complete") ? "complete" : "partial";
  return result;
}

function comparisonCellHtml(summary) {
  if (!summary || summary.status === "not started" || summary.status === "not required") {
    const native = summary?.sources?.map((source) => `${source.layout.toUpperCase()} ${source.pa.toUpperCase()}`).join(" + ");
    return `<div class="comparison-meta">${summary?.status === "not required" ? "Not separately required" : "Not reached"}${native ? ` · ${escapeHtml(native)}` : ""}</div>`;
  }
  const turns = Array.isArray(summary?.turns) ? summary.turns.length : 0;
  const status = summary?.status ?? "n/a";
  const activeDurationMs = summary?.activeDurationMs ?? summary?.durationMs ?? 0;
  const totalDurationMs = Math.max(
    activeDurationMs,
    summary?.totalDurationMs ?? activeDurationMs,
  );
  return `
    <div>${escapeHtml(formatHhhMmSs(activeDurationMs))} active / ${escapeHtml(formatHhhMmSs(totalDurationMs))} total / ${escapeHtml(formatUsd(summary?.cost ?? 0))}</div>
    <div class="comparison-meta">${fmtInt(turns)} turn${turns === 1 ? "" : "s"} / ${escapeHtml(status)}</div>
    ${summary.sources?.length ? `<details class="comparison-native-details"><summary>${escapeHtml(summary.sources.map((source) => `${source.layout.toUpperCase()} ${source.pa.toUpperCase()}`).join(" + "))}</summary>
      ${summary.sources.map((source) => `<div><strong>${escapeHtml(source.pa.toUpperCase())} · ${escapeHtml(source.title)}</strong>${comparisonCellHtml(source.summary)}</div>`).join("")}</details>` : ""}
  `;
}

function formatHhhMmSs(durationMs) {
  const seconds = Math.max(0, Math.round((durationMs ?? 0) / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remaining = seconds % 60;
  return `${String(hours).padStart(3, "0")}:${String(minutes).padStart(2, "0")}:${String(remaining).padStart(2, "0")}`;
}

function formatUsd(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount)) {
    return "n/a";
  }
  return `$${amount.toFixed(2)}`;
}

function disposeComparisonCharts(container) {
  if (!container) {
    return;
  }
  for (const element of container.querySelectorAll?.(".comparison-echart") ?? []) {
    element._ralphResizeObserver?.disconnect?.();
    element._ralphResizeObserver = null;
    window.echarts?.getInstanceByDom?.(element)?.dispose?.();
  }
}

function hideRunComparisonPanel() {
  state.runComparisonRequestId += 1;
  disposeComparisonCharts(runComparisonEl);
  if (runComparisonCard) {
    runComparisonCard.hidden = true;
    delete runComparisonCard.dataset.runId;
    delete runComparisonCard.dataset.renderKey;
    delete runComparisonCard.dataset.mode;
  }
  if (runComparisonEl) {
    runComparisonEl.innerHTML = "";
  }
  if (runComparisonMeta) {
    runComparisonMeta.textContent = "";
  }
  if (runComparisonThrough) {
    runComparisonThrough.disabled = true;
  }
}

function scheduleCombinedComparisonPanel(runs, { localOnly = false } = {}) {
  if (!runComparisonCard || !runComparisonEl) return;
  const key = [localOnly ? "local" : "comparison", ...runs.map(run => run.id).sort()].join("\0");
  const cached = state.combinedComparison?.key === key ? state.combinedComparison : null;
  if (cached?.data) {
    renderCombinedComparisonPanel(cached)
      .catch((error) => console.error("combined comparison render failed", error));
    if (cached.promise || Date.now() - cached.loadedAt < RUN_COMPARISON_REFRESH_MS) return;
  } else {
    if (runComparisonCard.dataset.mode !== "combined") {
      disposeComparisonCharts(runComparisonEl);
      runComparisonEl.innerHTML = '<div class="run-comparison-status muted">Loading comparison...</div>';
    }
    runComparisonCard.dataset.mode = "combined";
    runComparisonCard.hidden = false;
    runComparisonMeta.textContent = "Loading comparison...";
    runComparisonThrough.disabled = true;
  }
  if (cached?.promise) return;
  if (state.combinedComparison?.localOnly !== localOnly) state.combinedComparisonThrough = null;
  const entry = { key, localOnly, data: cached?.data ?? null, loadedAt: cached?.loadedAt ?? 0, promise: null };
  state.combinedComparison = entry;
  entry.promise = loadComparison({ runs, localOnly })
    .then(async (data) => {
      if (state.combinedComparison !== entry) return;
      entry.data = data;
      entry.loadedAt = Date.now();
      await renderCombinedComparisonPanel(entry);
    })
    .catch((error) => {
      if (state.combinedComparison !== entry || !isCombinedView()) return;
      runComparisonMeta.textContent = `Comparison unavailable: ${error.message}`;
      if (!entry.data) {
        disposeComparisonCharts(runComparisonEl);
        runComparisonEl.innerHTML = `<div class="run-comparison-status muted">Comparison unavailable: ${escapeHtml(error.message)}</div>`;
      }
    })
    .finally(() => { entry.promise = null; });
}

async function renderCombinedComparisonPanel(entry) {
  if (!isCombinedView() || state.combinedComparison !== entry || !entry?.data) return;
  const comparison = entry.data;
  const displayLayout = entry.localOnly ? "rustgm" : state.comparisonLayout;
  const rows = ASSIGNMENT_LAYOUT.comparisonRows(comparison, displayLayout);
  const requested = Number.parseInt(state.combinedComparisonThrough, 10);
  const through = Math.max(1, Math.min(rows.length,
    Number.isFinite(requested) ? requested : defaultCombinedComparisonThrough(comparison, rows)));
  const renderKey = `combined:${entry.key}:${entry.loadedAt}:${displayLayout}:${through}`;
  if (runComparisonCard.dataset.renderKey === renderKey) return;
  await ensureEChartsLoaded();
  if (!isCombinedView() || state.combinedComparison !== entry ||
      entry.data !== comparison || (!entry.localOnly && state.comparisonLayout !== displayLayout)) return;
  const shownRows = rows.slice(0, through);
  const runOrder = comparisonRunOrder(comparison.runs);
  const orderedRuns = runOrder.map(index => comparison.runs[index]);
  const charts = renderComparisonCharts(shownRows, runOrder, orderedRuns);
  disposeComparisonCharts(runComparisonEl);
  runComparisonEl.replaceChildren(charts);
  runComparisonCard.hidden = false;
  hydrateComparisonCharts(charts, shownRows, runOrder, orderedRuns);
  runComparisonLayout.innerHTML = entry.localOnly
    ? '<option value="rustgm">RustGM PA order</option>'
    : comparisonLayoutOptions(displayLayout);
  runComparisonThrough.innerHTML = comparisonThroughOptions(rows, through);
  runComparisonThrough.disabled = false;
  runComparisonThrough.hidden = false;
  runComparisonLayout.hidden = false;
  const sourceRuns = comparison.runs.filter(run => isSourceTranslationRun(run)).length;
  const currentPaRuns = (comparison.localRunIndices ?? []).filter(index => !isSourceTranslationRun(comparison.runs[index])).length;
  runComparisonMeta.textContent = entry.localOnly ? `${fmtInt(runOrder.length)} RustGM runs`
    : `${fmtInt(currentPaRuns)} current / ${fmtInt(runOrder.length)} PA runs` +
      (sourceRuns ? ` · ${sourceRuns} source translation${sourceRuns === 1 ? "" : "s"} shown below` : "");
  runComparisonCard.dataset.mode = "combined";
  runComparisonCard.dataset.renderKey = renderKey;
  runComparisonCard.hidden = false;
}

function comparisonForStaticRun(comparison, run) {
  const shape = String(run?.id ?? "").split("/")[0];
  const runs = (comparison?.runs ?? []).map((candidate) => ({
    ...candidate,
    highlighted: candidate.spec === shape || candidate.dataPath === run?.dataPath,
    layout: candidate.layout ?? (
      candidate.spec === shape || candidate.dataPath === run?.dataPath
        ? run.assignmentLayout
        : null
    ),
  }));
  const localRunIndex = runs.findIndex((candidate) => candidate.highlighted);
  if (localRunIndex < 0) {
    return null;
  }
  return { ...comparison, localRunIndex, runs };
}

function scheduleRunComparisonPanel(run) {
  if (!runComparisonCard || !runComparisonEl || !run) {
    hideRunComparisonPanel();
    return;
  }
  if (isSourceTranslationRun(run)) {
    state.runComparisonRequestId += 1;
    disposeComparisonCharts(runComparisonEl);
    const summary = buildSummary(state.events, state.shapeUsage, run);
    runComparisonEl.innerHTML = sourceTranslationChartHtml(summary, run);
    runComparisonCard.hidden = false;
    runComparisonCard.dataset.mode = "source-files";
    delete runComparisonCard.dataset.renderKey;
    runComparisonMeta.textContent = "Source-file progress by turn";
    runComparisonThrough.hidden = true;
    runComparisonLayout.hidden = true;
    return;
  }
  const now = Date.now();
  const cached = state.runComparisons.get(run.id);
  if (cached?.data) {
    renderRunComparisonPanel(run, cached.data, cached.loadedAt)
      .catch((error) => console.error("run comparison render failed", error));
    if (now - cached.loadedAt < RUN_COMPARISON_REFRESH_MS || cached.promise || state.staticMode) {
      return;
    }
  } else if (runComparisonCard.dataset.runId !== run.id) {
    disposeComparisonCharts(runComparisonEl);
    runComparisonCard.dataset.runId = run.id;
    runComparisonCard.hidden = false;
    runComparisonEl.innerHTML = '<div class="run-comparison-status muted">Loading published comparison...</div>';
    runComparisonMeta.textContent = "";
    runComparisonThrough.disabled = true;
  }
  if (cached?.promise) {
    return;
  }

  const requestId = ++state.runComparisonRequestId;
  const promise = (state.staticMode
    ? loadStaticComparison().then((comparison) => comparisonForStaticRun(comparison, run))
    : fetchJson(`/api/run-comparison/${encodeURIComponent(run.id)}`))
    .then((data) => {
      if (!data) {
        throw new Error("Selected run is not present in the published comparison");
      }
      const entry = { data, loadedAt: Date.now(), promise: null };
      state.runComparisons.set(run.id, entry);
      if (state.selectedRun === run.id && requestId === state.runComparisonRequestId) {
        renderRunComparisonPanel(run, data, entry.loadedAt)
          .catch((error) => {
            console.error("run comparison render failed", error);
            if (state.selectedRun === run.id) {
              runComparisonCard.hidden = false;
              runComparisonEl.innerHTML = `<div class="run-comparison-status muted">Comparison render failed: ${escapeHtml(error.message)}</div>`;
              runComparisonThrough.disabled = true;
            }
          });
      }
      return data;
    })
    .catch((error) => {
      const previous = state.runComparisons.get(run.id);
      if (previous?.data) {
        state.runComparisons.set(run.id, { ...previous, promise: null });
        return previous.data;
      }
      state.runComparisons.delete(run.id);
      if (state.selectedRun === run.id && requestId === state.runComparisonRequestId) {
        runComparisonCard.hidden = false;
        runComparisonEl.innerHTML = `<div class="run-comparison-status muted">Comparison unavailable: ${escapeHtml(error.message)}</div>`;
        runComparisonThrough.disabled = true;
      }
      return null;
    });
  state.runComparisons.set(run.id, { ...(cached ?? {}), promise, loadedAt: cached?.loadedAt ?? 0 });
}

function highlightedComparisonRunIndex(comparison) {
  const explicit = Number(comparison?.localRunIndex);
  if (Number.isInteger(explicit) && explicit >= 0) {
    return explicit;
  }
  return (comparison?.runs ?? []).findIndex((run) => run?.highlighted === true);
}

function defaultRunComparisonThrough(comparison, rows = ASSIGNMENT_LAYOUT.comparisonRows(comparison, state.comparisonLayout)) {
  const runIndex = highlightedComparisonRunIndex(comparison);
  let currentPa = 0;
  if (runIndex >= 0) {
    for (const [index, row] of rows.entries()) {
      if (comparisonSummaryStarted(row?.runs?.[runIndex])) {
        currentPa = index + 1;
      }
    }
  }
  return Math.max(1, Math.min(rows.length, currentPa + 1));
}

function defaultCombinedComparisonThrough(comparison, rows = ASSIGNMENT_LAYOUT.comparisonRows(comparison, state.comparisonLayout)) {
  const runs = comparison?.runs ?? [];
  const indices = Array.isArray(comparison?.localRunIndices)
    ? comparison.localRunIndices
    : runs.flatMap((run, index) => run.highlighted === true ? [index] : []);
  const activeIndices = indices.filter(index => Number.isInteger(index) && index >= 0 && index < runs.length &&
    runs[index]?.progressModel?.kind !== "source-files");
  if (!activeIndices.length) return Math.max(1, rows.length);
  let current = 0;
  for (const [index, row] of rows.entries()) {
    if (activeIndices.some(runIndex => comparisonSummaryStarted(row?.runs?.[runIndex]))) {
      current = index + 1;
    }
  }
  return Math.max(1, Math.min(rows.length, current + 1));
}

async function renderRunComparisonPanel(run, comparison, loadedAt) {
  const runs = comparison?.runs ?? [];
  runComparisonThrough.hidden = false;
  runComparisonLayout.hidden = false;
  const displayLayout = state.comparisonLayout;
  const allRows = ASSIGNMENT_LAYOUT.comparisonRows(comparison, displayLayout);
  const requestedThrough = Number.parseInt(state.runComparisonThrough.get(run.id), 10);
  const through = Math.max(1, Math.min(
    allRows.length,
    Number.isFinite(requestedThrough) ? requestedThrough : defaultRunComparisonThrough(comparison, allRows),
  ));
  const renderKey = `${run.id}:${loadedAt}:${displayLayout}:${through}`;
  if (runComparisonCard.dataset.renderKey === renderKey) {
    return;
  }
  await ensureEChartsLoaded();
  if (state.selectedRun !== run.id || !isRunsPage() || isCombinedView()) {
    return;
  }
  if (!allRows.length || !runs.length) {
    throw new Error("Comparison contains no chart data");
  }
  const rows = allRows.slice(0, through);
  const runOrder = comparisonRunOrder(runs);
  const orderedRuns = runOrder.map((index) => runs[index]);
  const charts = renderComparisonCharts(rows, runOrder, orderedRuns);
  disposeComparisonCharts(runComparisonEl);
  runComparisonEl.replaceChildren(charts);
  hydrateComparisonCharts(charts, rows, runOrder, orderedRuns);
  const publishedAt = comparison.publishedGeneratedAt ?? comparison.generatedAt;
  const localName = runs.find((candidate) => candidate.highlighted)?.label ?? run.label ?? run.id;
  runComparisonMeta.textContent = [
    localName,
    displayLayout === "capabilities" ? "capability order" : `${displayLayout.toUpperCase()} PA order`,
    publishedAt ? `baseline ${fmtShort(publishedAt)}` : "",
  ].filter(Boolean).join(" / ");
  runComparisonThrough.innerHTML = comparisonThroughOptions(allRows, through);
  runComparisonLayout.innerHTML = comparisonLayoutOptions(displayLayout);
  runComparisonThrough.disabled = false;
  runComparisonCard.dataset.runId = run.id;
  runComparisonCard.dataset.renderKey = renderKey;
  runComparisonCard.hidden = false;
}

function hideRunDocsPanel() {
  if (runDocsCard) {
    runDocsCard.hidden = true;
  }
  if (runDocsEl) {
    runDocsEl.innerHTML = "";
  }
}

async function renderRunDocsPanel(run, summary) {
  if (!runDocsCard || !runDocsEl || !state.staticMode || !run || !summary) {
    hideRunDocsPanel();
    return;
  }
  const docs = await loadRunDocs(run, summary);
  if (!docs.length) {
    hideRunDocsPanel();
    return;
  }
  const urlDoc = getUrlParams().doc;
  const selectedDoc =
    docs.find((doc) => doc.name === state.selectedDocName) ??
    docs.find((doc) => doc.name === urlDoc) ??
    preferredRunDoc(docs);
  state.selectedDocName = selectedDoc?.name ?? null;
  if (!selectedDoc) {
    hideRunDocsPanel();
    return;
  }

  const content = await fetchText(staticDataPath(selectedDoc.path));
  const layout = run.assignmentLayout;
  const groups = groupRunDocs(docs);
  runDocsEl.innerHTML = `
    <div class="run-docs-meta">
      <span>${escapeHtml(run.label ?? run.id)}</span>
      ${runRepositoryLinkHtml(run)}
      ${layout ? `<span>${escapeHtml(layout.label ?? layout.id)}</span>` : ""}
      <span>${fmtInt(docs.length)} docs</span>
    </div>
    <div class="run-docs-body">
      <nav class="run-docs-nav">${groups.map((group) => runDocGroupHtml(group, selectedDoc)).join("")}</nav>
      <pre class="doc-content">${escapeHtml(prettyDocContent(content, selectedDoc))}</pre>
    </div>
  `;
  for (const button of runDocsEl.querySelectorAll("[data-doc-name]")) {
    button.addEventListener("click", () => {
      state.selectedDocName = button.getAttribute("data-doc-name");
      setUrlParam("doc", state.selectedDocName);
      renderRunDocsPanel(run, summary).catch((error) => console.error("run docs render failed", error));
    });
  }
  runDocsCard.hidden = false;
}

async function loadRunDocs(run, summary) {
  if (state.staticRunDocs.has(run.id)) {
    return state.staticRunDocs.get(run.id);
  }
  let docs = Array.isArray(summary.docs) ? summary.docs : [];
  if (!docs.length && run.docsPath) {
    try {
      const index = await fetchJson(staticDataPath(run.docsPath));
      docs = index.docs ?? [];
    } catch (_) {
      docs = [];
    }
  }
  state.staticRunDocs.set(run.id, docs);
  return docs;
}

function preferredRunDoc(docs) {
  return (
    docs.find((doc) => doc.name.endsWith(".config.json")) ??
    docs.find((doc) => /implement.*\.md$/i.test(doc.name)) ??
    docs.find((doc) => /\.md$/i.test(doc.name)) ??
    docs[0] ??
    null
  );
}

function groupRunDocs(docs) {
  const groups = [
    { label: "Config", docs: [] },
    { label: "Prompts", docs: [] },
    { label: "Goals", docs: [] },
    { label: "State", docs: [] },
  ];
  for (const doc of docs) {
    if (doc.name.endsWith(".config.json")) {
      groups[0].docs.push(doc);
    } else if (/goal\.md$/i.test(doc.name) || /-goal\.md$/i.test(doc.name)) {
      groups[2].docs.push(doc);
    } else if (doc.name === "state.json" || doc.name === "current-goal.json") {
      groups[3].docs.push(doc);
    } else {
      groups[1].docs.push(doc);
    }
  }
  return groups.filter((group) => group.docs.length);
}

function runDocGroupHtml(group, selectedDoc) {
  return `
    <div class="run-doc-group">
      <div class="run-doc-group-title">${escapeHtml(group.label)}</div>
      ${group.docs.map((doc) => `
        <button type="button" class="doc-tab ${doc.name === selectedDoc.name ? "is-selected" : ""}" data-doc-name="${escapeHtml(doc.name)}">
          ${escapeHtml(shortDocName(doc.name))}
        </button>
      `).join("")}
    </div>
  `;
}

function shortDocName(name) {
  return String(name ?? "")
    .replace(/^(trusted|opus|fable|mini|luna)\./, "")
    .replace(/\.md$/i, "")
    .replace(/\.json$/i, "");
}

function runRepositoryLinkHtml(run, label = "GitHub") {
  if (!run?.repositoryUrl) {
    return label === "GitHub" ? "" : escapeHtml(label);
  }
  return `<a class="run-repository-link" href="${escapeHtml(run.repositoryUrl)}" target="_blank" rel="noopener noreferrer" title="Open GitHub repository in a new tab">${escapeHtml(label)}<span class="external-link-arrow" aria-hidden="true">&#8599;</span></a>`;
}

function prettyDocContent(content, doc) {
  if (doc?.kind === "json" || /\.json$/i.test(doc?.name ?? "")) {
    try {
      return JSON.stringify(JSON.parse(content), null, 2);
    } catch (_) {}
  }
  return content;
}

function setViewTitles(summaryText, timelineText) {
  if (summaryTitle) {
    summaryTitle.textContent = summaryText;
  }
  if (timelineTitle) {
    timelineTitle.textContent = timelineText;
  }
}

function setCombinedModeActive(active) {
  if (!active && document.body.classList.contains("is-combined-view")) {
    hideRunComparisonPanel();
  }
  document.body.classList.toggle("is-combined-view", active);
}

function isActiveRunMeta(run) {
  const runState = run?.state;
  if (!runState) {
    return false;
  }
  if (runState.matchesCurrent === false || runState.recentlyUpdated === false) {
    return false;
  }
  if (run.id === state.currentRun) {
    return Boolean(runState.activePhase);
  }
  return runState.active === true ||
    (runState.matchesCurrent !== false && Boolean(runState.activePhase));
}

function renderCombinedRuns(runs) {
  const loaded = Array.isArray(runs) ? [...runs].sort((left, right) =>
    String(left.run.label ?? left.run.id).localeCompare(
      String(right.run.label ?? right.run.id), "en", { numeric: true }) ||
    String(left.run.id).localeCompare(String(right.run.id), "en")) : [];
  const activeCount = loaded.length;
  const errorCount = loaded.filter((entry) => entry.error).length;
  const totalCards = loaded.reduce((sum, entry) => sum + latestCombinedEntries(entry.events).length, 0);
  const latestAt = loaded
    .map((entry) => entry.summary?.last ?? entry.run?.mtime ?? null)
    .filter(Boolean)
    .sort()
    .at(-1) ?? null;
  summaryEl.innerHTML = `
    <div><strong>active</strong>${fmtInt(activeCount)}</div>
    <div><strong>cards</strong>${fmtInt(totalCards)}</div>
    <div><strong>latest</strong>${fmt(latestAt)}</div>
    ${errorCount ? `<div class="summary-wide"><strong>errors</strong>${fmtInt(errorCount)} run${errorCount === 1 ? "" : "s"} failed to load</div>` : ""}
  `;
  eventCountEl.textContent = `${fmtInt(totalCards)} cards / ${fmtInt(activeCount)} active runs`;

  const fragment = document.createDocumentFragment();
  if (!loaded.length) {
    const empty = document.createElement("div");
    empty.className = "combined-empty muted";
    empty.textContent = "No active runs";
    fragment.append(empty);
  }

  for (const entry of loaded) {
    fragment.append(renderCombinedRun(entry));
  }

  disposeComparisonCharts(timelineEl);
  disposeProgressDockChart(timelineEl);
  timelineEl.replaceChildren(fragment);
  hydrateCombinedProgressCharts(loaded);
  renderCombinedProgressDock(loaded);
}

function renderCombinedRun(entry) {
  const runEl = document.createElement("section");
  runEl.className = "combined-run";
  runEl.dataset.runId = entry.run.id;

  const header = document.createElement("div");
  header.className = "combined-run-header";
  const titleRow = document.createElement("div");
  titleRow.className = "combined-run-title-row";
  const title = document.createElement("a");
  title.className = "combined-run-title";
  title.href = fullRunHref(entry.run.id);
  title.textContent = entry.run.label ?? entry.run.id;
  titleRow.append(title);
  if (entry.run.repositoryUrl) {
    const repository = document.createElement("a");
    repository.className = "run-repository-link";
    repository.href = entry.run.repositoryUrl;
    repository.target = "_blank";
    repository.rel = "noopener noreferrer";
    repository.textContent = "GitHub";
    titleRow.append(repository);
  }
  header.append(titleRow);

  const details = document.createElement("div");
  details.className = "combined-run-details";
  if (entry.error) {
    details.innerHTML = `<span class="pill pill-bad">${escapeHtml(entry.error.message ?? String(entry.error))}</span>`;
  } else {
    details.innerHTML = runDetailHtml(entry.summary, entry.run, { includeName: false, metaClass: "combined-run-meta" });
  }
  header.append(details);
  if (!entry.error && isSourceTranslationRun(entry.run)) {
    const sourceProgress = document.createElement("div");
    sourceProgress.innerHTML = sourceTranslationChartHtml(entry.summary, entry.run);
    header.append(sourceProgress);
  }
  runEl.append(header);

  const feed = document.createElement("div");
  feed.className = "combined-run-feed";
  const entries = latestCombinedEntries(entry.events);
  if (!entry.error && entries.length === 0) {
    const empty = document.createElement("div");
    empty.className = "muted combined-run-empty";
    empty.textContent = "No recent cards";
    feed.append(empty);
  }
  entries.forEach((displayEntry, index) => {
    const el = renderDisplayEntry(displayEntry);
    if (!el) {
      return;
    }
    const key = scrollKeyForEntry(displayEntry, index);
    if (key) {
      el.dataset.scrollKey = `combined:${entry.run.id}:${key}`;
    }
    feed.append(el);
  });
  runEl.append(feed);
  if (!entry.error) {
    const progress = document.createElement("div");
    progress.className = "combined-run-progress";
    progress.dataset.runId = entry.run.id;
    progress.setAttribute("aria-label", `${entry.run.label ?? entry.run.id} progress`);
    progress.innerHTML = runDetailHtml(entry.summary, entry.run, {
      includeName: false,
      metaClass: "combined-run-meta",
      compact: true,
    });
    runEl.append(progress);
  }
  return runEl;
}

function hydrateCombinedProgressCharts(entries = state.combinedRuns) {
  const runs = new Map(entries.map((entry) => [entry.run.id, entry]));
  for (const panel of timelineEl.querySelectorAll(".combined-run-progress")) {
    const entry = runs.get(panel.dataset.runId);
    if (!entry) continue;
    hydrateDockProgressChart(
      panel,
      entry.summary?.latestPhaseStatus?.status ?? null,
      entry.summary?.testProgress?.latest ?? null,
    );
  }
}

function latestCombinedEntries(records, limit = COMBINED_RUN_CARD_LIMIT) {
  const filtered = records.filter(shouldShow);
  const subagentEstimateModel = buildSubagentEstimateModel(records);
  return buildDisplayEntries(filtered, { subagentEstimateModel })
    .map((entry, index) => ({
      entry,
      index,
      // Keep an active child visible even after the supervisor emits newer
      // planning/wait cards. Completed children sort at their completion time
      // instead of where their merged start card was first inserted.
      activityTime: entry.kind === "subagent" && !entry.endRecord
        ? Number.POSITIVE_INFINITY
        : displayEntryRecords(entry).reduce((latest, record) => {
            const time = Date.parse(record?.recordedAt ?? "");
            return Number.isFinite(time) ? Math.max(latest, time) : latest;
          }, Number.NEGATIVE_INFINITY),
    }))
    .sort((left, right) =>
      left.activityTime - right.activityTime || left.index - right.index)
    .slice(-limit)
    .map(({ entry }) => entry);
}

function combinedUsageSummary(entries) {
  let usage = null;
  let durationMs = 0;
  for (const entry of entries) {
    const preferred = preferredUsageSummary(entry.summary);
    if (!preferred?.usage) {
      continue;
    }
    usage = addUsage(usage, preferred.usage);
    durationMs += preferred.durationMs ?? 0;
  }
  return usage ? { usage, durationMs } : null;
}

function renderCombinedProgressDock(entries) {
  if (!progressDock) {
    return;
  }
  const activeCount = entries.length;
  const latestAt = entries
    .map((entry) => entry.summary?.last ?? entry.run?.mtime ?? null)
    .filter(Boolean)
    .sort()
    .at(-1) ?? null;
  const latest = latestAt ? fmtShort(latestAt) : "";
  setProgressDockHtml(`
    <strong>Combined</strong>
    <span class="dock-main">${fmtInt(activeCount)} active run${activeCount === 1 ? "" : "s"}</span>
    ${latest ? `<span class="dock-meta">updated ${escapeHtml(latest)}</span>` : ""}
  `);
  updateProgressDockSpace();
}

function fullRunHref(runId) {
  const params = new URLSearchParams(window.location.search);
  params.set("run", runId);
  params.set("view", "run");
  params.delete("turns");
  const qs = params.toString();
  return qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
}

function isAutoRefreshEnabled() {
  return autoRefreshToggle?.checked ?? false;
}

function captureScrollSnapshot(options = {}) {
  const metrics = getScrollMetrics();
  const stickToBottom =
    options.forceStickToBottom ||
    state.stickToBottomAfterLayout ||
    shouldFollowLiveTail(metrics);
  if (stickToBottom) {
    state.followLiveTail = true;
  }
  const preferScrollTop = options.preferScrollTop === true || state.preferScrollTopAfterLayout;
  return {
    scrollTop: metrics.scrollTop,
    stickToBottom,
    preferScrollTop,
    anchors: stickToBottom || preferScrollTop ? [] : captureScrollAnchors(),
    userScrollVersion: state.userScrollVersion,
  };
}

function restoreScrollAfterRender(snapshot, options = {}) {
  resetPageHorizontalScroll();
  if (!snapshot) {
    return;
  }
  if (options.immediate) {
    scrollDebug("restore-scroll-immediate", { snapshot });
    applyScrollRestoration(snapshot);
  }
  scrollDebug("restore-scroll-scheduled", { snapshot });
  afterNextPaint(() => {
    scrollDebug("restore-scroll-before-apply", { snapshot });
    if (applyScrollRestoration(snapshot)) {
      window.setTimeout(() => applyScrollRestoration(snapshot), 50);
      window.setTimeout(() => applyScrollRestoration(snapshot), 150);
    }
  });
}

function applyScrollRestoration(snapshot) {
  const restoreSnapshot = resolveScrollSnapshot(snapshot);
  if (!restoreSnapshot) {
    scrollDebug("restore-scroll-skipped", { snapshot });
    return false;
  }
  scrollDebug("restore-scroll-apply", { restoreSnapshot });
  if (restoreSnapshot.stickToBottom) {
    if (state.liveTailDetached) return false;
    scrollToBottomNow();
    return true;
  }
  if (!restoreSnapshot.preferScrollTop && restoreScrollAnchor(restoreSnapshot)) {
    return true;
  }
  setScrollTop(restoreSnapshot.scrollTop, "restore-scroll-snapshot");
  return true;
}

function resolveScrollSnapshot(snapshot) {
  if (snapshot.userScrollVersion === state.userScrollVersion) {
    return snapshot;
  }
  const layoutSnapshot = state.latestLayoutScrollSnapshot;
  if (
    layoutSnapshot &&
    layoutSnapshot.userScrollVersion === state.userScrollVersion &&
    layoutSnapshot.userScrollVersion > snapshot.userScrollVersion
  ) {
    return layoutSnapshot;
  }
  return null;
}

function captureScrollAnchors() {
  const viewportTop = scrollViewportTop();
  const viewportBottom = scrollViewportBottom();
  const anchors = [];

  for (const element of timelineEl.querySelectorAll("[data-scroll-key]")) {
    const key = element.dataset.scrollKey;
    if (!key) {
      continue;
    }
    const rect = element.getBoundingClientRect();
    if (rect.height <= 0 || rect.bottom <= viewportTop || rect.top >= viewportBottom) {
      continue;
    }
    anchors.push({
      key,
      offset: rect.top - viewportTop,
      distance: Math.abs(rect.top - viewportTop),
    });
  }

  anchors.sort((a, b) => a.distance - b.distance);
  return anchors.slice(0, 12).map(({ key, offset }) => ({ key, offset }));
}

function restoreScrollAnchor(snapshot) {
  const anchors = Array.isArray(snapshot?.anchors) ? snapshot.anchors : [];
  if (!anchors.length) {
    return false;
  }

  const root = scrollingRoot();
  for (const anchor of anchors) {
    const element = findScrollAnchor(anchor.key);
    if (!element) {
      continue;
    }
    const rect = element.getBoundingClientRect();
    const currentOffset = rect.top - scrollViewportTop();
    const delta = currentOffset - anchor.offset;
    if (Number.isFinite(delta)) {
      const targetTop = root.scrollTop + delta;
      const maxExpectedShift = Math.max(1000, root.clientHeight * 2);
      if (Math.abs(targetTop - snapshot.scrollTop) > maxExpectedShift) {
        scrollDebug("restore-anchor-rejected", {
          anchor,
          targetTop,
          maxExpectedShift,
          element: describeElementForScroll(element),
          rect: { top: rect.top, bottom: rect.bottom, height: rect.height },
          snapshotScrollTop: snapshot.scrollTop,
        });
        continue;
      }
      scrollDebug("restore-anchor-selected", {
        anchor,
        targetTop,
        element: describeElementForScroll(element),
        rect: { top: rect.top, bottom: rect.bottom, height: rect.height },
      });
      setScrollTop(targetTop, "restore-scroll-anchor");
      return true;
    }
  }
  return false;
}

function findScrollAnchor(key) {
  for (const element of timelineEl.querySelectorAll("[data-scroll-key]")) {
    if (element.dataset.scrollKey === key) {
      return element;
    }
  }
  return null;
}

function afterNextPaint(callback) {
  requestAnimationFrame(() => {
    requestAnimationFrame(callback);
  });
}

function scrollToBottomNow() {
  if (state.liveTailDetached) return;
  const root = scrollingRoot();
  const maxTop = Math.max(0, root.scrollHeight - root.clientHeight);
  state.followLiveTail = true;
  setScrollTop(maxTop, "scrollToBottomNow");
}

function setScrollTop(value, reason = "setScrollTop") {
  const root = scrollingRoot();
  const maxTop = Math.max(0, root.scrollHeight - root.clientHeight);
  const top = Math.min(Math.max(0, value), maxTop);
  const before = root.scrollTop;
  state.lastProgrammaticScrollAt = performance.now();
  state.lastProgrammaticScrollReason = reason;
  scrollDebug("set-scroll-top-before", { reason, requested: value, top, before, maxTop });
  if (typeof root.scrollTo === "function") {
    root.scrollTo({ top, left: 0, behavior: "auto" });
  } else {
    root.scrollTop = top;
    root.scrollLeft = 0;
  }
  state.lastObservedScrollTop = top;
  window.setTimeout(() => {
    scrollDebug("set-scroll-top-after", {
      reason,
      requested: value,
      top,
      before,
      after: scrollingRoot().scrollTop,
    });
  }, 0);
}

function resetPageHorizontalScroll() {
  const root = scrollingRoot();
  if (root.scrollLeft !== 0) {
    root.scrollLeft = 0;
  }
  if (document.body && document.body !== root && document.body.scrollLeft !== 0) {
    document.body.scrollLeft = 0;
  }
}

function getScrollMetrics() {
  const root = scrollingRoot();
  const maxTop = Math.max(0, root.scrollHeight - root.clientHeight);
  const scrollTop = Math.min(Math.max(0, root.scrollTop), maxTop);
  return {
    scrollTop,
    maxTop,
    distanceFromBottom: Math.max(0, maxTop - scrollTop),
    scrollLeft: Math.max(0, root.scrollLeft || 0),
    maxLeft: Math.max(0, root.scrollWidth - root.clientWidth),
  };
}

function shouldFollowLiveTail(metrics = getScrollMetrics()) {
  if (state.liveTailDetached) return false;
  if (metrics.distanceFromBottom <= bottomStickyThresholdPx()) {
    return true;
  }
  const recentUserIntent = performance.now() - state.lastUserScrollAt < 1000;
  const userMayHaveMovedAway =
    recentUserIntent && state.lastUserScrollAt > state.lastProgrammaticScrollAt;
  return state.followLiveTail && !userMayHaveMovedAway;
}

function bottomStickyThresholdPx() {
  return BOTTOM_STICKY_PX + bottomReservePx();
}

function bottomReservePx() {
  const computed = window.getComputedStyle?.(document.body);
  const paddingBottom = Number.parseFloat(computed?.paddingBottom ?? "");
  if (Number.isFinite(paddingBottom) && paddingBottom > 0) {
    return paddingBottom;
  }
  return state.progressDockSpacePx ?? 0;
}

function scrollingRoot() {
  return document.scrollingElement || document.documentElement;
}

function scrollViewportTop() {
  return 0;
}

function scrollViewportBottom() {
  const root = scrollingRoot();
  return root.clientHeight || window.innerHeight || document.documentElement.clientHeight || 0;
}

function isMobileScrollViewport() {
  if (window.matchMedia?.("(hover: none) and (pointer: coarse)")?.matches) {
    return true;
  }
  return (navigator.maxTouchPoints ?? 0) > 0 && Math.min(window.innerWidth, window.innerHeight) <= 900;
}

function markMobileScrollPause(source = "unknown", pauseMs = MOBILE_SCROLL_REFRESH_PAUSE_MS) {
  if (!isMobileScrollViewport()) {
    return;
  }
  const until = performance.now() + pauseMs;
  state.mobileScrollPauseUntil = Math.max(state.mobileScrollPauseUntil, until);
  scrollDebug("mobile-scroll-refresh-pause", {
    source,
    pauseMs,
    remainingMs: Math.max(0, Math.round(state.mobileScrollPauseUntil - performance.now())),
  });
}

function shouldPauseRefreshForMobileScroll() {
  if (!isMobileScrollViewport()) {
    return false;
  }
  return performance.now() < state.mobileScrollPauseUntil;
}

function markInteractionRefreshPause(source = "unknown", pauseMs = TEXT_SELECTION_REFRESH_PAUSE_MS) {
  const until = performance.now() + pauseMs;
  state.interactionRefreshPauseUntil = Math.max(state.interactionRefreshPauseUntil, until);
  scrollDebug("interaction-refresh-pause", {
    source,
    pauseMs,
    remainingMs: Math.max(0, Math.round(state.interactionRefreshPauseUntil - performance.now())),
  });
}

function selectLikeTarget(target) {
  const element = target instanceof Element ? target : null;
  return element?.closest?.("select,[role='combobox'],[aria-haspopup='listbox']") ?? null;
}

function hasActiveTextSelection() {
  const selection = window.getSelection?.();
  if (selection && selection.rangeCount > 0 && !selection.isCollapsed && selection.toString().trim()) {
    return true;
  }
  const active = document.activeElement;
  if (
    (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) &&
    typeof active.selectionStart === "number" &&
    typeof active.selectionEnd === "number" &&
    active.selectionEnd > active.selectionStart
  ) {
    return true;
  }
  return false;
}

function refreshInteractionPauseReason() {
  if (hasActiveTextSelection()) {
    return "text-selection";
  }
  if (performance.now() < state.interactionRefreshPauseUntil) {
    return "interactive-control";
  }
  return null;
}

function scrollDebug(label, extra = {}) {
  if (!state.scrollDebugEnabled) {
    return;
  }
  const root = scrollingRoot();
  const metrics = getScrollMetrics();
  const active = document.activeElement;
  const payload = {
    label,
    clientAt: new Date().toISOString(),
    pageId: state.scrollDebugPageId,
    seq: ++state.scrollDebugSeq,
    selectedRun: state.selectedRun,
    userScrollVersion: state.userScrollVersion,
    url: window.location.href,
    metrics,
    rawScrollTop: root.scrollTop,
    viewport: {
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      clientWidth: root.clientWidth,
      clientHeight: root.clientHeight,
      scrollWidth: root.scrollWidth,
      scrollHeight: root.scrollHeight,
    },
    activeElement: active ? {
      tag: active.tagName,
      id: active.id || "",
      className: typeof active.className === "string" ? active.className : "",
      text: truncate(cleanText(active.textContent), 120),
    } : null,
    openTurns: [...timelineEl.querySelectorAll(".turn.is-open")]
      .map(el => el.dataset.turn)
      .filter(Boolean),
    openEntries: timelineEl.querySelectorAll(".accordion.is-open[data-entry-key]").length,
    timelineChildren: timelineEl.children.length,
    extra,
  };
  console.debug("[ralph-viz scroll]", payload);
  if (state.staticMode) {
    return;
  }
  const body = JSON.stringify(payload);
  if (navigator.sendBeacon) {
    try {
      const blob = new Blob([body], { type: "application/json" });
      if (navigator.sendBeacon("/api/debug-scroll", blob)) {
        return;
      }
    } catch (_) {}
  }
  fetch("/api/debug-scroll", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
    keepalive: true,
  }).catch(() => {});
}

function describeElementForScroll(element) {
  if (!element) {
    return null;
  }
  return {
    tag: element.tagName,
    id: element.id || "",
    className: typeof element.className === "string" ? element.className : "",
    scrollKey: element.dataset?.scrollKey ?? "",
    entryKey: element.dataset?.entryKey ?? "",
    turn: element.dataset?.turn ?? "",
    text: truncate(cleanText(element.textContent), 120),
  };
}

function handleObservedScroll() {
  const metrics = getScrollMetrics();
  const now = performance.now();
  const recentProgrammatic = now - state.lastProgrammaticScrollAt < 300;
  const recentUserIntent = now - state.lastUserScrollAt < 1000 &&
    state.lastUserScrollAt > state.lastProgrammaticScrollAt;
  const previous = state.lastObservedScrollTop;
  state.lastObservedScrollTop = metrics.scrollTop;
  const delta = previous == null ? 0 : metrics.scrollTop - previous;
  if (recentUserIntent && delta !== 0) {
    // Inertial scrolling also cancels delayed restorations after touchend.
    markUserScrollIntent("scroll", delta);
    if (delta > 0 && metrics.distanceFromBottom <= BOTTOM_STICKY_PX) {
      state.liveTailDetached = false;
    }
  }
  if (isMobileScrollViewport() && recentUserIntent && !recentProgrammatic) {
    markMobileScrollPause("scroll");
  }
  if (!state.liveTailDetached && metrics.distanceFromBottom <= bottomStickyThresholdPx()) {
    state.followLiveTail = true;
  } else if (recentUserIntent && !recentProgrammatic) {
    state.followLiveTail = false;
  }

  if (!state.scrollDebugEnabled) {
    return;
  }
  if (previous == null) {
    scrollDebug("scroll-observed-initial", { metrics });
    return;
  }
  if (Math.abs(delta) >= SCROLL_JUMP_LOG_PX) {
    scrollDebug("scroll-observed-jump", {
      previous,
      delta,
      sinceUserMs: Math.round(performance.now() - state.lastUserScrollAt),
      sinceProgrammaticMs: Math.round(performance.now() - state.lastProgrammaticScrollAt),
      lastProgrammaticScrollReason: state.lastProgrammaticScrollReason,
      metrics,
    });
  }
}

function startAutoRefresh() {
  stopAutoRefresh();
  if (!isAutoRefreshEnabled()) {
    return;
  }
  state.autoRefreshTimer = window.setInterval(refreshActiveRun, AUTO_REFRESH_MS);
}

function stopAutoRefresh() {
  if (state.autoRefreshTimer) {
    window.clearInterval(state.autoRefreshTimer);
    state.autoRefreshTimer = null;
  }
}

function markUserScrollIntent(source = "unknown", direction = 0) {
  if (direction < 0) {
    state.liveTailDetached = true;
    state.followLiveTail = false;
  }
  state.lastUserScrollAt = performance.now();
  state.userScrollVersion += 1;
  state.latestLayoutScrollSnapshot = null;
  state.stickToBottomAfterLayout = false;
  state.preferScrollTopAfterLayout = false;
  if (source.startsWith("touch") || source.startsWith("pointer")) {
    markMobileScrollPause(source);
  }
  scrollDebug("user-scroll-intent", { source });
}

function handleTouchScrollIntent(event) {
  const y = event.touches?.[0]?.clientY ?? null;
  const direction = event.type === "touchmove" && y != null && state.lastTouchY != null
    ? state.lastTouchY - y : 0;
  state.lastTouchY = y;
  markUserScrollIntent(event.type, direction);
}

function markLayoutScrollIntent(preLayoutSnapshot = null) {
  state.userScrollVersion += 1;
  state.stickToBottomAfterLayout =
    state.stickToBottomAfterLayout || preLayoutSnapshot?.stickToBottom === true;
  state.preferScrollTopAfterLayout = true;
  state.latestLayoutScrollSnapshot = captureScrollSnapshot({
    forceStickToBottom: state.stickToBottomAfterLayout,
    preferScrollTop: true,
  });
  scrollDebug("layout-scroll-intent", {
    preLayoutSnapshot,
    latestLayoutScrollSnapshot: state.latestLayoutScrollSnapshot,
  });
  return state.latestLayoutScrollSnapshot;
}

function renderTimelinePreservingScroll() {
  const scrollSnapshot = captureScrollSnapshot();
  scrollDebug("render-preserving-scroll", { scrollSnapshot });
  if (isCombinedView()) {
    renderCombinedRuns(state.combinedRuns);
  } else {
    renderTimeline(state.events);
  }
  restoreScrollAfterRender(scrollSnapshot, { immediate: true });
}

function rerenderCurrentViewPreservingScroll() {
  if (!isRunsPage()) {
    loadRuns({
      preserveSelection: true,
      ignoreUrl: true,
      scrollSnapshot: captureScrollSnapshot(),
    }).catch((error) => console.error("view refresh failed", error));
    return;
  }
  renderTimelinePreservingScroll();
}

async function refreshActiveRun() {
  if (!isAutoRefreshEnabled() || state.refreshInFlight) {
    scrollDebug("refresh-skipped", {
      autoRefresh: isAutoRefreshEnabled(),
      refreshInFlight: state.refreshInFlight,
    });
    return;
  }
  if (shouldPauseRefreshForMobileScroll()) {
    scrollDebug("refresh-skipped-mobile-scroll", {
      remainingMs: Math.max(0, Math.round(state.mobileScrollPauseUntil - performance.now())),
    });
    return;
  }
  const interactionPauseReason = refreshInteractionPauseReason();
  if (interactionPauseReason) {
    scrollDebug("refresh-skipped-interaction", {
      reason: interactionPauseReason,
      remainingMs: Math.max(0, Math.round(state.interactionRefreshPauseUntil - performance.now())),
    });
    return;
  }
  state.refreshInFlight = true;
  try {
    const scrollSnapshot = captureScrollSnapshot();
    scrollDebug("refresh-start", { scrollSnapshot });
    if (state.selectedRun) {
      await loadRuns({ preserveSelection: true, ignoreUrl: true, scrollSnapshot });
    } else {
      await loadRuns({ scrollSnapshot });
    }
    scrollDebug("refresh-complete", { scrollSnapshot });
  } catch (error) {
    console.error("auto-refresh failed", error);
    scrollDebug("refresh-error", { message: error?.message ?? String(error) });
  } finally {
    state.refreshInFlight = false;
  }
}

// --- Bind ---

refreshRuns.addEventListener("click", () => loadRuns({
  preserveSelection: true,
  ignoreUrl: true,
  scrollSnapshot: captureScrollSnapshot(),
}));
reloadRun.addEventListener("click", () => {
  const scrollSnapshot = captureScrollSnapshot();
  if (!isRunsPage()) {
    loadRuns({ preserveSelection: true, ignoreUrl: true, scrollSnapshot });
    return;
  }
  if (isCombinedView()) {
    loadRuns({ preserveSelection: true, ignoreUrl: true, scrollSnapshot });
  } else {
    loadRun(state.selectedRun, { scrollSnapshot });
  }
});
runSelect.addEventListener("change", e => {
  if (currentViewerMode() === "compare") {
    setSelectedRun(e.target.value);
    setUrlParam("run", e.target.value);
    return;
  }
  if (combinedViewToggle?.checked) {
    combinedViewToggle.checked = false;
    setUrlParam("view", "run");
  }
  loadRun(e.target.value).catch((error) => console.error("run selection failed", error));
});
if (viewerMode) {
  viewerMode.addEventListener("change", () => {
    const mode = currentViewerMode();
    setUrlParam("page", mode === "runs" ? null : mode);
    loadRuns({
      preserveSelection: true,
      ignoreUrl: true,
      scrollSnapshot: captureScrollSnapshot({ preferScrollTop: true }),
    }).catch((error) => console.error("view mode change failed", error));
  });
}
if (codexDetail) {
  codexDetail.addEventListener("change", () => {
    const scrollSnapshot = captureScrollSnapshot();
    if (!isRunsPage()) {
      return;
    }
    if (isCombinedView()) {
      loadRuns({ preserveSelection: true, ignoreUrl: true, scrollSnapshot });
    } else {
      loadRun(state.selectedRun, { scrollSnapshot });
    }
  });
}
eventFilter.addEventListener("input", rerenderCurrentViewPreservingScroll);
hideNoiseToggle.addEventListener("change", rerenderCurrentViewPreservingScroll);
if (combinedViewToggle) {
  combinedViewToggle.addEventListener("change", () => {
    setUrlParam("view", combinedViewToggle.checked ? null : "run");
    loadRuns({
      preserveSelection: true,
      ignoreUrl: true,
      scrollSnapshot: captureScrollSnapshot({ preferScrollTop: true }),
    });
  });
}
if (runComparisonThrough) {
  runComparisonThrough.addEventListener("change", () => {
    if (isCombinedView()) {
      state.combinedComparisonThrough = Number.parseInt(runComparisonThrough.value, 10);
      renderCombinedComparisonPanel(state.combinedComparison)
        .catch((error) => console.error("combined comparison render failed", error));
      return;
    }
    const runId = state.selectedRun;
    const cached = state.runComparisons.get(runId);
    if (!runId || !cached?.data) {
      return;
    }
    const maxPa = ASSIGNMENT_LAYOUT.comparisonRows(cached.data, state.comparisonLayout).length;
    const through = Math.max(1, Math.min(
      maxPa,
      Number.parseInt(runComparisonThrough.value, 10) || defaultRunComparisonThrough(cached.data),
    ));
    state.runComparisonThrough.set(runId, through);
    delete runComparisonCard.dataset.renderKey;
    renderRunComparisonPanel(
      state.runs.find((run) => run.id === runId) ?? { id: runId, label: runId },
      cached.data,
      cached.loadedAt,
    ).catch((error) => console.error("run comparison render failed", error));
  });
}
runComparisonLayout?.addEventListener("change", () => {
  state.comparisonLayout = runComparisonLayout.value;
  state.runComparisonThrough.clear();
  state.compareThrough = null;
  state.combinedComparisonThrough = null;
  if (isCombinedView()) {
    renderCombinedComparisonPanel(state.combinedComparison)
      .catch((error) => console.error("combined comparison render failed", error));
    return;
  }
  const runId = state.selectedRun;
  const cached = state.runComparisons.get(runId);
  if (cached?.data) {
    renderRunComparisonPanel(state.runs.find((run) => run.id === runId) ?? { id: runId }, cached.data, cached.loadedAt)
      .catch((error) => console.error("run comparison render failed", error));
  }
});
window.addEventListener("scroll", handleObservedScroll, { passive: true });
window.addEventListener("resize", scheduleProgressDockSpaceUpdate, { passive: true });
window.addEventListener("focusin", (event) => {
  if (selectLikeTarget(event.target)) {
    markInteractionRefreshPause("dropdown-focus", DROPDOWN_REFRESH_PAUSE_MS);
  }
  scrollDebug("focusin", { target: describeElementForScroll(event.target) });
}, { passive: true });
window.addEventListener("change", (event) => {
  if (selectLikeTarget(event.target)) {
    markInteractionRefreshPause("dropdown-change", AUTO_REFRESH_MS);
  }
}, true);
document.addEventListener("selectionchange", () => {
  if (hasActiveTextSelection()) {
    markInteractionRefreshPause("selectionchange", TEXT_SELECTION_REFRESH_PAUSE_MS);
  }
});
window.addEventListener("selectstart", () => {
  markInteractionRefreshPause("selectstart", TEXT_SELECTION_REFRESH_PAUSE_MS);
}, { passive: true });
window.addEventListener("wheel", (event) => markUserScrollIntent("wheel", event.deltaY), { passive: true });
window.addEventListener("touchstart", handleTouchScrollIntent, { passive: true });
window.addEventListener("touchmove", handleTouchScrollIntent, { passive: true });
window.addEventListener("touchend", () => markMobileScrollPause("touchend"), { passive: true });
window.addEventListener("touchcancel", () => markMobileScrollPause("touchcancel"), { passive: true });
window.addEventListener("pointerdown", (event) => {
  if (selectLikeTarget(event.target)) {
    markInteractionRefreshPause("dropdown-pointerdown", DROPDOWN_REFRESH_PAUSE_MS);
  }
  markUserScrollIntent("pointerdown");
}, { passive: true });
window.addEventListener("keydown", (event) => {
  if (selectLikeTarget(event.target)) {
    markInteractionRefreshPause(`dropdown-keydown:${event.key}`, DROPDOWN_REFRESH_PAUSE_MS);
  }
  if (SCROLL_KEYS.has(event.key)) {
    const upward = event.key === "ArrowUp" || event.key === "PageUp" || event.key === "Home" ||
      ((event.key === " " || event.key === "Spacebar") && event.shiftKey);
    markUserScrollIntent(`keydown:${event.key}`, upward ? -1 : 1);
  }
});
if (autoRefreshToggle) {
  autoRefreshToggle.addEventListener("change", () => {
    rerenderCurrentViewPreservingScroll();
    if (autoRefreshToggle.checked) {
      startAutoRefresh();
      refreshActiveRun();
    } else {
      stopAutoRefresh();
    }
  });
}

scrollDebug("app-loaded", {
  userAgent: navigator.userAgent,
  debugEnabled: state.scrollDebugEnabled,
});

initializeTheme();
initializeViewControls();

loadRuns().catch(err => {
  summaryEl.innerHTML = `<div><strong>error</strong>${err.message}</div>`;
}).finally(() => {
  startAutoRefresh();
});
