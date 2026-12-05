import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { join } from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { getSettings, readConfig, type Credentials, type ResolvedSettings } from "./src/infra/settings";
import { startBot, type BotState, type RunningBot } from "./src/qq/qq-bot";
import { runQrLogin, type QrLoginResult } from "./src/qq/qr-login";
import { createInboundHandler } from "./src/qq/qq-message-handler";
import { registerQQDiagnostics } from "./src/qq/qq-diagnostics";
import { markdownToPlain, sendReply } from "./src/qq/reply-sender";
import { ReplyBudget } from "./src/quota/reply-quota";
import { RunFeedback } from "./src/relay/run-stream-relay";
import {
  configureLogger,
  flushLogs,
  isLogEnabled,
  log,
  logValueLength,
  pruneLogs,
  setLogGate,
} from "./src/infra/file-logger";
import { configureI18n, t } from "./src/infra/i18n";
import { truncateDisplayText } from "./src/infra/display-format";
import { getPowerStatus } from "./src/infra/power-status";
import { formatStatusReport } from "./src/qq/status-report";
import { pruneSessionUploads, pruneUploadIndex, sessionUploadDir } from "./src/attachments/file-attachments";
import { registerMediaTool, type MediaToolController } from "./src/qq/media-tool";

interface LoginState {
  credentials: Credentials;
  allowedOpenid: string;
}

const LOGIN_STATE_KEY = "__piQQLoginState";
const MAX_MODEL_ERROR_CHARS = 500;
type GlobalWithLogin = typeof globalThis & { [LOGIN_STATE_KEY]?: LoginState };

function getLoginState(): LoginState | undefined {
  return (globalThis as GlobalWithLogin)[LOGIN_STATE_KEY];
}

function setLoginState(state: LoginState | undefined): void {
  const store = globalThis as GlobalWithLogin;
  if (state) store[LOGIN_STATE_KEY] = state;
  else delete store[LOGIN_STATE_KEY];
}

let running: RunningBot | undefined;
let lastState: BotState = "stopped";
let stateDetail: string | undefined;
let sessionCtx: ExtensionContext | undefined;
let mediaTool: MediaToolController | undefined;
let activeSettings: ResolvedSettings = getSettings({});
let lastConfigError: string | undefined;
const budget = new ReplyBudget();
const runFeedback = new RunFeedback({
  bot: () => running?.bot,
  budget,
  getReplyType: () => activeSettings.replyType,
  onWarn: (msg) => sessionCtx?.ui.notify(`pi-qq ${msg}`, "warning"),
});

// Node's histogram mean has a floor roughly equal to `resolution` (observed as
// milliseconds on Node 24), so a large resolution hides real delay. Keep 1 ms.
const EVENT_LOOP_INTERVAL_MS = 30_000;
const eventLoopDelay = monitorEventLoopDelay({ resolution: 1 });
let eventLoopTimer: ReturnType<typeof setInterval> | undefined;

interface ToolUpdateStats {
  count: number;
  firstAt: number;
  lastAt: number;
}

const toolUpdateStats = new Map<string, ToolUpdateStats>();
const TOOL_UPDATE_LOG_EVERY = 50;

function clearToolUpdateStats(): void {
  toolUpdateStats.clear();
}

function roundMs(value: number): number {
  return Math.round((value / 1e6) * 10) / 10;
}

function startEventLoopMonitor(): void {
  if (!isLogEnabled("debug") || eventLoopTimer) return;
  eventLoopDelay.disable();
  eventLoopDelay.reset();
  eventLoopDelay.enable();
  let lastTickAt = Date.now();
  let lastElu = performance.eventLoopUtilization();
  eventLoopTimer = setInterval(() => {
    const now = Date.now();
    const driftMs = now - lastTickAt - EVENT_LOOP_INTERVAL_MS;
    lastTickAt = now;
    const elu = performance.eventLoopUtilization(lastElu);
    lastElu = performance.eventLoopUtilization();
    log.debug("event-loop", "event loop delay", {
      meanMs: roundMs(eventLoopDelay.mean),
      maxMs: roundMs(eventLoopDelay.max),
      p99Ms: roundMs(eventLoopDelay.percentile(99)),
      driftMs,
      utilizationPercent: Math.round(elu.utilization * 1000) / 10,
    });
    eventLoopDelay.reset();
  }, EVENT_LOOP_INTERVAL_MS);
  eventLoopTimer.unref?.();
}

function stopEventLoopMonitor(): void {
  if (eventLoopTimer) clearInterval(eventLoopTimer);
  eventLoopTimer = undefined;
  eventLoopDelay.disable();
}

export default function (pi: ExtensionAPI) {
  setLogGate((scope) => {
    if (scope === "login") return true;
    if (!getLoginState()) return false;
    // Inbound triggers arrive before the run becomes active; command replies can
    // be sent outside a run and are metadata-only.
    if (scope === "inbound" || scope === "outbound") return true;
    if (scope === "session" || scope === "bot" || scope === "power") return true;
    return runFeedback.isQQRunActive();
  });

  const notifyConfigError = (ctx: ExtensionContext, error: string | undefined, dedupe: boolean) => {
    if (!error) {
      lastConfigError = undefined;
      return;
    }
    if (dedupe && error === lastConfigError) return;
    lastConfigError = error;
    ctx.ui.notify(`pi-qq ${error}`, "error");
  };

  const applyConfig = (ctx?: ExtensionContext, options: { dedupeError?: boolean } = {}) => {
    const { config, error } = readConfig();
    activeSettings = getSettings(config);
    configureI18n(activeSettings.language);
    if (ctx) {
      configureLogger(activeSettings.logLevel, join(ctx.cwd, ".pi", "pi-qq", "logs"));
      notifyConfigError(ctx, error, options.dedupeError ?? false);
    }
    return { settings: activeSettings, error };
  };

  let pendingConfigError = applyConfig().error;

  mediaTool = registerMediaTool(pi, {
    getBot: () => running?.bot,
    getLogin: () => getLoginState(),
    budget,
    onWarn: (msg) => sessionCtx?.ui.notify(`pi-qq ${msg}`, "warning"),
  });

  const getAllowedOpenid = () => getLoginState()?.allowedOpenid;
  const getDeliverAs = () => activeSettings.deliverAs;

  const onWarn = (ctx: ExtensionContext) => (msg: string) => ctx.ui.notify(`pi-qq ${msg}`, "warning");

  const getStatusLines = async (ctx: ExtensionContext | undefined = sessionCtx): Promise<string[]> => {
    const login = getLoginState();
    const usage = ctx?.getContextUsage();
    return formatStatusReport({
      login: login ? { appId: login.credentials.appId, openid: login.allowedOpenid } : undefined,
      connection: { state: lastState, detail: stateDetail },
      agent: {
        running: ctx ? !ctx.isIdle() : runFeedback.isQQRunActive(),
        qq: runFeedback.isQQRunActive(),
      },
      model: ctx?.model ? { name: ctx.model.name } : undefined,
      usage: usage
        ? {
            tokens: usage.tokens,
            contextWindow: usage.contextWindow,
            percent: usage.percent,
          }
        : undefined,
      power: await getPowerStatus(),
      replyType: activeSettings.replyType,
    });
  };

  const stopIfRunning = () => {
    mediaTool?.deactivate();
    running?.stop();
    running = undefined;
    lastState = "stopped";
    stateDetail = undefined;
    sessionCtx = undefined;
    runFeedback.dispose();
    budget.resetStreamTarget();
    clearToolUpdateStats();
    stopEventLoopMonitor();
  };

  const startWithCredentials = async (ctx: ExtensionContext, creds: Credentials, allowedOpenid: string) => {
    const settings = activeSettings;
    configureLogger(settings.logLevel, join(ctx.cwd, ".pi", "pi-qq", "logs"));
    await pruneLogs();
    stopIfRunning();
    startEventLoopMonitor();
    stateDetail = undefined;
    sessionCtx = ctx;
    const sessionId = ctx.sessionManager.getSessionId();
    const uploadDir = sessionUploadDir(ctx.cwd, sessionId);
    const uploadIndex = await pruneUploadIndex(uploadDir);
    const prunedUploadDirs = await pruneSessionUploads(ctx.cwd, sessionId);
    log.info("session", "starting bot", {
      appId: creds.appId,
      allowedOpenid,
      cwd: ctx.cwd,
      model: ctx.model?.name ?? null,
      logLevel: settings.logLevel,
      replyType: settings.replyType,
      uploadDir,
      indexedFiles: Object.keys(uploadIndex).length,
      prunedUploadDirs,
    });
    running = startBot({
      credentials: creds,
      allowedOpenid,
      onMessage: createInboundHandler({
        pi,
        ctx,
        budget,
        getAllowedOpenid,
        reloadSettings: () => applyConfig(ctx, { dedupeError: true }),
        getDeliverAs,
        getFileMaxSize: () => activeSettings.fileMaxSize,
        getStatusLines,
        getLastMessage: () => runFeedback.getLastMessage(),
        repushCurrent: (openid, msgId) => runFeedback.repushCurrent(openid, msgId),
        onWarn: onWarn(ctx),
        markQQTrigger: (openid, msgId) => runFeedback.markQQTrigger(openid, msgId),
        waitForEnd: () => runFeedback.waitForEnd(),
        onStop: () => runFeedback.cancelRecovery(),
      }),
      onStateChange: (state, detail) => {
        lastState = state;
        stateDetail = detail;
        if (state === "connected") ctx.ui.notify(t("notify.connected"), "info");
        else if (state === "blocked") ctx.ui.notify(`pi-qq ${detail ?? t("notify.connectionBlocked")}`, "error");
        else if (state === "stopped" && detail) ctx.ui.notify(`pi-qq ${detail}`, "warning");
      },
    });
    mediaTool?.activate();
  };

  pi.on("session_start", async (_event, ctx) => {
    const settings = activeSettings;
    const configError = pendingConfigError;
    pendingConfigError = undefined;
    notifyConfigError(ctx, configError, false);

    const login = getLoginState();
    log.info("session", "started", {
      cwd: ctx.cwd,
      hasUI: ctx.hasUI,
      model: ctx.model?.name ?? null,
      logLevel: settings.logLevel,
      replyType: settings.replyType,
      login: login ? { appId: login.credentials.appId, allowedOpenid: login.allowedOpenid } : null,
      configError: configError ?? null,
    });
    if (login) {
      await startWithCredentials(ctx, login.credentials, login.allowedOpenid);
    } else if (ctx.hasUI) {
      ctx.ui.notify(t("notify.loginRequired"), "warning");
    }
  });

  pi.on("session_shutdown", async () => {
    log.info("session", "shutting down");
    stopIfRunning();
    await flushLogs();
  });

  pi.on("agent_start", () => {
    runFeedback.onAgentStart();
    log.info("agent", "run started");
    if (isLogEnabled("debug")) {
      log.debug("agent", "run state", {
        phase: "start",
        fromQQ: runFeedback.isQQRunActive(),
        hasBot: Boolean(running),
        hasLogin: Boolean(getLoginState()),
      });
    }
  });

  pi.on("agent_end", () => {
    log.info("agent", "run ended");
    if (isLogEnabled("debug")) {
      log.debug("agent", "run state", {
        phase: "end",
        fromQQ: runFeedback.isQQRunActive(),
        hasBot: Boolean(running),
        hasLogin: Boolean(getLoginState()),
      });
    }
    void runFeedback.onAgentEnd();
  });

  pi.on("tool_execution_start", (event) => {
    toolUpdateStats.delete(event.toolCallId);
    if (isLogEnabled("debug")) {
      log.debug("tool", "start", {
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        parentToolCallId: event.parentToolCallId ?? null,
        at: Date.now(),
        argsLength: logValueLength(event.args),
      });
    }
    void runFeedback.onToolStart(event.toolName, event.args, event.toolCallId);
  });

  pi.on("tool_execution_update", (event) => {
    if (!isLogEnabled("debug")) return;
    const now = Date.now();
    const existing = toolUpdateStats.get(event.toolCallId);
    if (!existing) {
      const first: ToolUpdateStats = {
        count: 1,
        firstAt: now,
        lastAt: now,
      };
      toolUpdateStats.set(event.toolCallId, first);
      log.debug("tool", "update", {
        phase: "first",
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        count: 1,
        partialLength: logValueLength(event.partialResult),
      });
      return;
    }
    existing.count += 1;
    existing.lastAt = now;
    if (existing.count % TOOL_UPDATE_LOG_EVERY === 0) {
      log.debug("tool", "update", {
        phase: "progress",
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        count: existing.count,
        spanMs: existing.lastAt - existing.firstAt,
      });
    }
  });

  pi.on("tool_execution_end", (event) => {
    const updates = toolUpdateStats.get(event.toolCallId);
    toolUpdateStats.delete(event.toolCallId);
    if (isLogEnabled("debug")) {
      log.debug("tool", "end", {
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        parentToolCallId: event.parentToolCallId ?? null,
        isError: event.isError,
        durationMs: event.durationMs ?? null,
        updateCount: updates?.count ?? 0,
        updateSpanMs: updates ? updates.lastAt - updates.firstAt : null,
        resultLength: logValueLength(event.result),
      });
    }
    runFeedback.onToolEnd(event.toolName, event.isError, event.result, event.toolCallId);
  });

  pi.on("message_update", (event) => {
    const msg = event.message;
    if (msg.role !== "assistant") return;
    const snapshot = msg.content
      .filter((b) => b.type === "text")
      .map((b) => b.text)
      .join("\n");
    const thinking = msg.content
      .filter((b) => b.type === "thinking")
      .map((b) => b.thinking)
      .join("\n");
    void runFeedback.onAssistantDelta(snapshot, thinking);
  });

  pi.on("message_end", async (event, ctx) => {
    const msg = event.message;
    if (msg.role !== "assistant") return;

    const fromQQ = runFeedback.isQQRunActive();
    if (isLogEnabled("debug")) {
      log.debug("pi", "assistant message ended", {
        fromQQ,
        hasBot: Boolean(running),
        hasLogin: Boolean(getLoginState()),
        stopReason: msg.stopReason,
        contentTypes: msg.content.map((block) => block.type),
        textLength: msg.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("\n").length,
      });
    }
    if (!running || !fromQQ) return;

    const isError = msg.stopReason === "error";

    let text: string;
    if (isError) {
      const raw = msg.errorMessage ?? t("status.unknown");
      const message = truncateDisplayText(raw, MAX_MODEL_ERROR_CHARS);
      if (message !== raw) {
        log.warn("pi", "model error truncated", {
          originalLength: Array.from(raw).length,
          sentLength: Array.from(message).length,
          maxChars: MAX_MODEL_ERROR_CHARS,
        });
      }
      text = t("errors.model", { message });
    } else {
      text = msg.content
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
    }
    if (!text) {
      log.debug("pi", "assistant message has no text", { isError });
      await runFeedback.onAssistantFinal("", isError);
      return;
    }

    const streamTookOver = await runFeedback.onAssistantFinal(text, isError);
    if (isLogEnabled("debug")) {
      log.debug("pi", "stream takeover decision", { streamTookOver, isError, textLength: text.length });
    }
    if (streamTookOver) return;

    const payload = markdownToPlain(text);

    const bound = getLoginState()?.allowedOpenid;
    if (!bound) {
      log.warn("pi", "no bound user; reply skipped");
      ctx.ui.notify(t("notify.noBoundUser"), "warning");
      return;
    }

    log.info("pi", "sending reply", { textLength: text.length, payloadLength: payload.length });
    void sendReply(running.bot, payload, {
      budget,
      boundOpenid: bound,
      onWarn: onWarn(ctx),
    });
  });

  pi.registerCommand("qq-login", {
    description: t("commands.descQqLogin"),
    handler: async (_args, ctx) => {
      stopIfRunning();
      setLoginState(undefined);
      let result: QrLoginResult | undefined;
      try {
        result = await runQrLogin(ctx);
      } catch (err) {
        log.error("login", "QR login command failed", { err });
        ctx.ui.notify(t("login.failed"), "error");
        return;
      }
      if (!result) return;
      if (!result.userOpenid) {
        log.error("login", "QR login did not return a user openid");
        ctx.ui.notify(t("login.failed"), "error");
        return;
      }

      const credentials: Credentials = { appId: result.appId, appSecret: result.appSecret };
      setLoginState({ credentials, allowedOpenid: result.userOpenid });
      try {
        await startWithCredentials(ctx, credentials, result.userOpenid);
      } catch (err) {
        log.error("login", "starting bot after login failed", { err });
        ctx.ui.notify(t("login.startFailed"), "error");
      }
    },
  });

  pi.registerCommand("qq-status", {
    description: t("commands.descQqStatus"),
    handler: async (_args, ctx) => {
      ctx.ui.notify((await getStatusLines(ctx)).join("\n"), "info");
    },
  });

  pi.registerCommand("qq-logout", {
    description: t("commands.descQqLogout"),
    handler: async (_args, ctx) => {
      stopIfRunning();
      setLoginState(undefined);
      ctx.ui.notify(t("notify.loggedOut"), "info");
    },
  });

  pi.registerCommand("qq-new", {
    description: t("commands.descQqNew"),
    handler: async (_args, ctx) => {
      if (!ctx.isIdle()) {
        ctx.ui.notify(t("notify.busyReset"), "warning");
        return;
      }
      const { cancelled } = await ctx.newSession();
      if (cancelled) ctx.ui.notify(t("notify.resetCancelled"), "warning");
    },
  });

  registerQQDiagnostics(pi, {
    getRunning: () => running,
    budget,
    getBoundOpenid: () => getLoginState()?.allowedOpenid,
  });
}
