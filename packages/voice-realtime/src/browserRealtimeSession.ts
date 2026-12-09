import { randomUUID } from "node:crypto";
import type WebSocket from "ws";

import {
  HERMES_PROGRESS_FIRST_DELAY_MS,
  HERMES_PROGRESS_INTERVAL_MS,
  HERMES_PROGRESS_MAX_TICKS,
  HERMES_PROGRESS_POST_SPEECH_MS,
  GEMINI_LIVE_THINKING_LEVEL,
  VOICE_S2S_PROVIDER,
  JOSHU_IDENTITY,
  voiceSystemPromptFor,
} from "./config.js";
import {
  fetchVoiceSessionContext,
  runJoshuThink,
  resolveThinkUserQuote,
  type ThinkParams,
} from "./brainThink.js";
import { NATIVE_JOB_TOOL_NAMES, runNativeVoiceTool } from "./nativeToolRunner.js";
import { TASK_STATUS_TOOL_NAME } from "./ownerProjects.js";
import { resolveDesktopModule } from "./desktopModules.js";
import { buildEmbeddedAppVoicePromptAddendum } from "./joshuIdentity.js";
import { createVoiceS2sClient } from "./createVoiceS2sClient.js";
import {
  buildAppVoiceToolDefinitions,
  mapAppVoiceToolArgs,
  resolveAppVoiceTool,
  type AppVoiceCommand,
} from "./appVoiceTools.js";
import { normalizeThinkToolName } from "./realtimeTools.js";
import {
  appendDictationChunk,
  buildDictationThinkMessage,
  createDictationSession,
  DICTATION_NOT_EXPLICIT_MESSAGE,
  dictationStatusPayload,
  looksLikeDictationDone,
  recentUserSpeechLooksLikeDictationStart,
  type DictationSessionState,
} from "./dictationSession.js";
import type { FunctionCallPayload, ResponseSpeechReason } from "./voiceS2sTypes.js";
import type { VoiceS2sClient } from "./voiceS2sTypes.js";
import { voiceLog, voiceWarn } from "./voiceLog.js";
import { sendWorkClaimNudge, WorkClaimGuard } from "./workClaimGuard.js";
import {
  fetchProjectBlock,
  ownerProjectsOn,
  postVoiceTranscript,
  projectBlockContext,
  refreshOwnerProjectsSwitch,
  VoiceTaskLog,
  VoiceTranscript,
  type OwnerProjectsVoiceContext,
} from "./ownerProjects.js";
import {
  fetchAgUiAppInfo,
  surfaceTargetsCurrentApp,
  type EmbeddedAppSurfaceContext,
} from "./voiceAppContext.js";
import {
  responseDoneRequestedThink,
  surfaceAssistantDelta,
  surfaceAssistantDone,
  surfaceBrainJobStart,
  surfaceDesktopAction,
  surfaceAppAction,
  type VoiceSurfaceWireEvent,
} from "./voiceSurfaceSync.js";

const MAX_TRANSCRIPT_TURNS = 12;
const PCM_OUT_BATCH_BYTES = 9600;

const PROGRESS_PHRASES = ["Still checking.", "One moment.", "Still working on that.", "Almost there."];

type TranscriptTurn = { role: "user" | "assistant"; text: string };
type SessionState = "listening" | "thinking" | "speaking";
type JobProgressPhase = "awaiting_ack" | "idle" | "awaiting_speech" | "done";

type JobProgressState = {
  tick: number;
  phase: JobProgressPhase;
  timer: ReturnType<typeof setTimeout> | null;
  longWaitSent: boolean;
};

/** Hermes brain job — desktop/files/tools via think; results sync to the attached surface. */
type BrainJob = {
  abort: AbortController;
  jobId: string;
  userQuote?: string;
  /** Legacy: inject brain result for S2S to speak (think path). */
  voiceInject: boolean;
  progress: JobProgressState | null;
  /** Native async tools: think calls waiting on this job's result (function responses). */
  nativeCallIds: string[];
};

/**
 * Browser WebSocket ↔ speech-to-speech upstream (OpenAI Realtime or Gemini Live, PCM24k uplink).
 * Casual turns: S2S speaks + surface shows S2S transcript. Work turns: think → Hermes brain → surface.
 */
/** Less sensitive than phone defaults — browser mic picks up room noise and speaker bleed. */
const BROWSER_VAD = {
  threshold: 0.68,
  silenceDurationMs: 950,
  prefixPaddingMs: 300,
} as const;

export class BrowserRealtimeSession {
  private sessionId = "";
  /** Correlates Hermes + surface state (jChat session id today; desktop session later). */
  private surfaceSessionId = "";
  private sessionState: SessionState = "listening";
  private s2s: VoiceS2sClient | null = null;
  private transcript: TranscriptTurn[] = [];
  private assistantPartial = "";
  private brainJob: BrainJob | null = null;
  /** Native: work claims that no tool call backs (workClaimGuard). */
  private readonly workClaims = new WorkClaimGuard();
  /** User quote for the in-flight S2S turn — brain starts once per turn, not on every event. */
  private pendingUserQuote: string | null = null;
  private realtimeTurnSettled = false;
  private turnThinkRequested = false;
  /** User quote whose brain job already finished — blocks duplicate work on late transcript. */
  private lastBrainHandledQuote: string | null = null;
  /** When true, stream S2S output transcription to the surface (no parallel Hermes job). */
  private organicSurfaceSync = false;
  /** Active spoken response source — used to suppress organic speech during think and limit barge-in. */
  private activeSpeechReason: ResponseSpeechReason | null = null;
  private responseHadSpeech = false;
  private lastAssistantItem: string | null = null;
  private pcmOutAcc = Buffer.alloc(0);
  private t0 = performance.now();
  private surfaceAppId = "";
  private voiceCommands: AppVoiceCommand[] = [];
  /** Embedded app agent context — aligns voice think with AG-UI chat + app_gui_action. */
  private appSurface: EmbeddedAppSurfaceContext | null = null;
  /** Multi-turn voice capture — buffer until finish_dictation / done phrase. */
  private dictation: DictationSessionState | null = null;
  /**
   * Native async tools (Gemini 3.8 Live): the model speaks tool results itself — no
   * wait lines, progress ticks, organic muting during jobs, or injected results.
   */
  private nativeTools = false;

  constructor(private readonly ws: WebSocket) {}

  handleRegisterSurface(
    appId: string,
    commands: AppVoiceCommand[],
    surface?: { threadId?: string; guiSnapshot?: Record<string, unknown> },
  ): void {
    const nextAppId = appId.trim();
    const guiOnly =
      nextAppId === this.surfaceAppId &&
      this.voiceCommands.length > 0 &&
      commands.length === 0 &&
      Boolean(this.appSurface);

    if (guiOnly && this.appSurface) {
      this.appSurface = {
        ...this.appSurface,
        threadId: surface?.threadId?.trim() || this.appSurface.threadId,
        guiSnapshot: surface?.guiSnapshot ?? this.appSurface.guiSnapshot,
      };
      return;
    }

    this.surfaceAppId = nextAppId;
    if (commands.length > 0) {
      this.voiceCommands = commands;
    }
    const resolvedThreadId = surface?.threadId?.trim() || this.appSurface?.threadId || this.surfaceSessionId;
    this.appSurface = {
      appId: this.surfaceAppId,
      threadId: resolvedThreadId,
      guiSnapshot: surface?.guiSnapshot ?? this.appSurface?.guiSnapshot,
      mode: "embedded",
      appName: this.appSurface?.appName,
      guiActions: this.appSurface?.guiActions,
      skills: this.appSurface?.skills,
    };
    void this.enrichAppSurfaceFromAgUi(commands.length === 0);
    voiceLog(this.sessionId, "surface", `register app=${this.surfaceAppId} commands=${this.voiceCommands.length}`, {
      threadId: resolvedThreadId.slice(0, 48),
      guiKeys: surface?.guiSnapshot ? Object.keys(surface.guiSnapshot).length : 0,
    });
  }

  private async enrichAppSurfaceFromAgUi(loadVoiceTools = false): Promise<void> {
    if (!this.appSurface) return;
    const info = await fetchAgUiAppInfo(this.appSurface.appId);
    if (!this.appSurface) return;
    if (loadVoiceTools && info.voiceTools.length > 0) {
      this.voiceCommands = info.voiceTools;
    }
    this.appSurface = {
      ...this.appSurface,
      appName: info.appName ?? this.appSurface.appName,
      guiActions: info.guiActions.length ? info.guiActions : this.appSurface.guiActions,
      skills: info.skills.length ? info.skills : this.appSurface.skills,
    };
  }

  /** Switch `JOSHU_OWNER_PROJECTS` was on when the voice chat started (change owner-projects). */
  private ownerProjects: OwnerProjectsVoiceContext | null = null;
  /** Switch on: the whole talk (bounded), for the pass over the transcript after the voice chat. */
  private fullTranscript = new VoiceTranscript();

  private resolveS2sSystemPrompt(): string {
    const prompt = voiceSystemPromptFor("web", Boolean(this.ownerProjects));
    if (!this.appSurface) return prompt;
    return `${prompt} ${buildEmbeddedAppVoicePromptAddendum(JOSHU_IDENTITY, {
      appId: this.appSurface.appId,
      appName: this.appSurface.appName,
      guiActions: this.appSurface.guiActions,
    })}`;
  }

  handleStart(
    sessionId: string,
    chatSessionId: string,
    surface?: {
      appId?: string;
      voiceCommands?: AppVoiceCommand[];
      threadId?: string;
      guiSnapshot?: Record<string, unknown>;
    },
  ): void {
    this.sessionId = sessionId;
    this.surfaceSessionId = chatSessionId || sessionId;
    this.t0 = performance.now();
    // The switch is read once for the voice chat; the read below keeps it fresh for the next one.
    this.ownerProjects = ownerProjectsOn()
      ? { channel: "jchat_voice", chatId: this.surfaceSessionId, callId: sessionId, tasks: new VoiceTaskLog() }
      : null;
    this.fullTranscript = new VoiceTranscript();
    void refreshOwnerProjectsSwitch();
    void this.bootstrapAndConnect(surface);
  }

  private async bootstrapAndConnect(surface?: {
    appId?: string;
    voiceCommands?: AppVoiceCommand[];
    threadId?: string;
    guiSnapshot?: Record<string, unknown>;
  }): Promise<void> {
    if (surface?.appId) {
      this.handleRegisterSurface(surface.appId, surface.voiceCommands ?? [], {
        threadId: surface.threadId ?? this.surfaceSessionId,
        guiSnapshot: surface.guiSnapshot,
      });
      if (!surface.voiceCommands?.length) {
        await this.enrichAppSurfaceFromAgUi(true);
      }
    }

    const extraTools =
      this.surfaceAppId && this.voiceCommands.length
        ? buildAppVoiceToolDefinitions(this.surfaceAppId, this.voiceCommands)
        : [];

    const provider = VOICE_S2S_PROVIDER;
    this.s2s = createVoiceS2sClient(
      {
        audioFormat: "pcm24",
        systemPrompt: this.resolveS2sSystemPrompt(),
        injectPresentation: "screen",
        turnDetection: BROWSER_VAD,
        extraTools,
        thinkingLevel: GEMINI_LIVE_THINKING_LEVEL,
        ownerProjects: Boolean(this.ownerProjects),
      },
      {
        sessionId: this.sessionId,
        onReady: () => {
          voiceLog(
            this.sessionId,
            provider,
            `browser session ready ms=${Math.round(performance.now() - this.t0)}`,
          );
          this.send({ event: "browser_ready", sessionId: this.sessionId, provider });
          this.setState("listening");
          if (this.nativeTools) void this.appendBrokerContext();
        },
        onOutputAudioDelta: ({ deltaB64, itemId }) => this.forwardPcmDelta(deltaB64, itemId),
        onSpeechStarted: () => void this.handleSpeechStarted(),
        onResponseStarted: ({ reason, seq }) => this.handleResponseStarted(reason, seq),
        onUserTranscript: (text) => {
          voiceLog(this.sessionId, "user", `said: ${JSON.stringify(text)}`);
          this.pushTranscript("user", text);
          this.workClaims.noteOwnerSpoke();
          this.send({ event: "user_transcript", text, partial: false });
          this.onDictationUserTranscript(text);
          this.beginUserTurn(text);
        },
        onAssistantTranscript: (delta) => {
          this.assistantPartial += delta;
          this.responseHadSpeech = true;
          if (this.organicSurfaceSync && !this.brainJob) {
            this.emitSurface(surfaceAssistantDelta(delta));
          }
        },
        onResponseDone: (info) => {
          voiceLog(this.sessionId, provider, "response.done", info);
          if (this.nativeTools) this.logSpeechWhileToolPending();
          else this.logSpokeBeforeThink(info);
          if (this.assistantPartial.trim()) {
            voiceLog(this.sessionId, "speech-out", "realtime spoke", {
              preview: this.assistantPartial.trim().slice(0, 400),
              chars: this.assistantPartial.length,
            });
          }
          if (info.status !== "cancelled") {
            if (this.sessionState === "speaking" || this.pcmOutAcc.length > 0) {
              this.flushPcmOutTail();
            }
            this.setState(this.brainJob ? "thinking" : "listening");
          }
          this.realtimeTurnSettled = true;
          // Native think always arrives as a tool call with an id — nothing to reconcile.
          if (!this.nativeTools) this.reconcileThinkAfterResponseDone(info);
          this.finalizeOrganicSurfaceTurn(info);
          this.handleResponseDone(info);
          if (info.status !== "cancelled") this.noteWorkClaim(false);
          this.discardAssistantPartial();
          this.organicSurfaceSync = false;
          this.activeSpeechReason = null;
        },
        onFunctionCall: (call) => void this.handleFunctionCall(call),
        onInteractionIdle: ({ functionCalls }) => {
          if (!this.nativeTools) return;
          const nudge = this.workClaims.onInteractionEnd({
            functionCalls,
            toolRunning: Boolean(this.brainJob?.nativeCallIds.length),
          });
          sendWorkClaimNudge(this.s2s, this.sessionId, nudge);
        },
        onSessionResumed: ({ reason }) => {
          voiceLog(this.sessionId, provider, "upstream session resumed", { reason });
        },
        onError: (msg) => {
          voiceWarn(this.sessionId, provider, msg);
          this.send({ event: "error", message: msg });
        },
      },
    );
    this.nativeTools = this.s2s.nativeAsyncTools;
    voiceLog(this.sessionId, provider, `tool mode=${this.nativeTools ? "native_async" : "legacy"}`);

    this.s2s.connect();
    voiceLog(this.sessionId, "browser", "stream start");
  }

  handleInboundPcm24kPayload(b64: string): void {
    this.s2s?.appendPcm24kB64(b64);
  }

  /** Client confirmed intentional interrupt (local RMS gate passed). */
  handleInterrupt(): void {
    this.applyBargeIn("client");
  }

  close(): void {
    this.cancelBrainJob();
    this.dictation = null;
    this.passOverTranscript();
    voiceLog(this.sessionId, "browser", "stream close");
    this.s2s?.close();
    this.s2s = null;
  }

  private forwardPcmDelta(deltaB64: string, itemId?: string): void {
    if (!deltaB64 || this.ws.readyState !== 1) return;
    // Legacy: drop stray organic audio while Hermes is running — think path uses progress + inject only.
    if (!this.nativeTools && this.brainJob && this.activeSpeechReason === "organic") return;
    // Dictation buffers silently — only progress / inject speech should play.
    if (this.dictation?.active && this.activeSpeechReason === "organic") return;
    if (itemId) this.lastAssistantItem = itemId;
    this.setState("speaking");

    const chunk = Buffer.from(deltaB64, "base64");
    this.pcmOutAcc = Buffer.concat([this.pcmOutAcc, chunk]);
    while (this.pcmOutAcc.length >= PCM_OUT_BATCH_BYTES) {
      const frame = this.pcmOutAcc.subarray(0, PCM_OUT_BATCH_BYTES);
      this.pcmOutAcc = this.pcmOutAcc.subarray(PCM_OUT_BATCH_BYTES);
      this.send({
        event: "browser_audio_out",
        payload: frame.toString("base64"),
        format: "pcm24k",
      });
    }
  }

  private flushPcmOutTail(): void {
    const tail = this.pcmOutAcc.length - (this.pcmOutAcc.length % 2);
    if (tail >= 2) {
      this.send({
        event: "browser_audio_out",
        payload: this.pcmOutAcc.subarray(0, tail).toString("base64"),
        format: "pcm24k",
      });
    }
    this.pcmOutAcc = Buffer.alloc(0);
    this.send({ event: "tts_end" });
  }

  private handleSpeechStarted(): void {
    // OpenAI speech_started also fires when the user begins a normal turn — only barge-in during TTS.
    if (this.sessionState !== "speaking") return;
    // Legacy: during think, only interrupt casual S2S — not progress ticks or Hermes summary playback.
    if (!this.nativeTools && this.brainJob && this.activeSpeechReason !== "organic") return;
    this.applyBargeIn("vad");
  }

  private handleResponseStarted(reason: ResponseSpeechReason, seq: number): void {
    if (!this.nativeTools && this.brainJob && reason === "organic") {
      voiceWarn(this.sessionId, "think", "cancel unexpected organic speech during brain job", { seq });
      this.s2s?.cancelActiveResponse();
      this.activeSpeechReason = null;
      return;
    }
    // Dictation captures silently — cancel chatty organic replies between chunks.
    if (this.dictation?.active && reason === "organic") {
      voiceLog(this.sessionId, "dictation", "suppress organic speech while buffering", { seq });
      this.s2s?.cancelActiveResponse();
      this.activeSpeechReason = null;
      return;
    }
    this.activeSpeechReason = reason;
    this.responseHadSpeech = false;
    voiceLog(this.sessionId, VOICE_S2S_PROVIDER, "speech start", { reason, seq });
  }

  /** Warn when S2S spoke then called think in the same response (user hears a guess, then the real answer). */
  private logSpokeBeforeThink(info: Record<string, unknown>): void {
    const fnCalls = Array.isArray(info.functionCalls) ? info.functionCalls : [];
    const calledThink = fnCalls.some((n) => normalizeThinkToolName(String(n)) === "think");
    if (!calledThink || !this.responseHadSpeech) return;
    voiceWarn(this.sessionId, "think", "ANTIPATTERN spoke-before-think", {
      spokePreview: this.assistantPartial.trim().slice(0, 200),
      hint: "S2S spoke in the same turn as think — user may hear a guess before Hermes answers",
    });
  }

  /**
   * Native eval signal: what the model said while its think call was still running.
   * A short ack is expected; owner facts here are the hallucination we measure
   * (grep `owner-fact-before-result`).
   */
  private logSpeechWhileToolPending(): void {
    if (!this.brainJob?.nativeCallIds.length) return;
    if (this.activeSpeechReason === "function_result") return;
    const spoke = this.assistantPartial.trim();
    if (!spoke) return;
    voiceLog(this.sessionId, "eval", "owner-fact-before-result candidate", {
      spoke: spoke.slice(0, 300),
      jobId: this.brainJob.jobId,
    });
  }

  /** Native path: tell the model about queued / blocked / finished background work. */
  private async appendBrokerContext(): Promise<void> {
    if (this.ownerProjects) {
      // Switch on: the project block replaces the broker snapshot (capability voice-scribe).
      const block = projectBlockContext(await fetchProjectBlock());
      if (block) this.s2s?.appendContext(block);
      return;
    }
    const context = await fetchVoiceSessionContext({
      callSid: this.surfaceSessionId,
      jobId: `context-${randomUUID().slice(0, 8)}`,
      presentation: "screen",
      appContext: this.appSurface ?? undefined,
    });
    if (context) this.s2s?.appendContext(context);
  }

  private applyBargeIn(source: "client" | "vad"): void {
    voiceLog(this.sessionId, "vad", `barge-in source=${source} state=${this.sessionState}`);
    this.s2s?.cancelActiveResponse();
    if (this.lastAssistantItem) {
      this.s2s?.truncateItem(this.lastAssistantItem, 0);
    }
    this.lastAssistantItem = null;
    this.pcmOutAcc = Buffer.alloc(0);
    this.send({ event: "clear_audio" });
    this.send({ event: "barge_in" });
    this.noteWorkClaim(true);
    this.discardAssistantPartial();
    this.organicSurfaceSync = false;
    this.activeSpeechReason = null;
    this.setState("listening");
  }

  /** Native: hand what the voice agent chose to say to the work claim guard. */
  private noteWorkClaim(interrupted: boolean): void {
    if (!this.nativeTools || this.activeSpeechReason !== "organic") return;
    this.workClaims.noteReply(this.assistantPartial, interrupted);
  }

  private discardAssistantPartial(): void {
    this.assistantPartial = "";
  }

  private pushTranscript(role: "user" | "assistant", text: string): void {
    if (role === "user") {
      this.discardAssistantPartial();
    }
    this.transcript.push({ role, text });
    this.fullTranscript.push(role, text);
    while (this.transcript.length > MAX_TRANSCRIPT_TURNS) {
      this.transcript.shift();
    }
  }

  /**
   * Switch on: the voice chat ended, so Joshu gets the whole talk. Joshu records the owner turns
   * and runs one pass that makes a task for each request that the talk did not start.
   */
  private passOverTranscript(): void {
    const ctx = this.ownerProjects;
    if (!ctx || !this.fullTranscript.ownerSpoke) return;
    const transcript = this.fullTranscript;
    this.fullTranscript = new VoiceTranscript();
    void postVoiceTranscript(ctx, transcript).then((ok) => {
      voiceLog(this.sessionId, "owner-projects", `transcript pass ${ok ? "handed to Joshu" : "not accepted"}`, {
        turns: transcript.all.length,
        startedTasks: ctx.tasks.size,
      });
    });
  }

  private conversationSummary(): string {
    return this.transcript
      .map((t) => `${t.role}: ${t.text}`)
      .join("\n")
      .slice(-4000);
  }

  private handleResponseDone(info: Record<string, unknown>): void {
    const job = this.brainJob;
    if (!job?.progress || job.progress.phase === "done") return;
    if (info.status === "cancelled") return;

    const { progress } = job;
    if (progress.phase === "awaiting_ack") {
      progress.phase = "idle";
      this.scheduleProgressTick(job.jobId, HERMES_PROGRESS_FIRST_DELAY_MS);
      return;
    }
    if (progress.phase === "awaiting_speech") {
      progress.phase = "idle";
      const gap = HERMES_PROGRESS_INTERVAL_MS + HERMES_PROGRESS_POST_SPEECH_MS;
      this.scheduleProgressTick(job.jobId, gap);
    }
  }

  private scheduleProgressTick(jobId: string, delayMs: number): void {
    const job = this.brainJob;
    if (!job || job.jobId !== jobId || !job.progress || job.progress.phase === "done") return;
    if (job.progress.timer) clearTimeout(job.progress.timer);
    job.progress.timer = setTimeout(() => this.fireProgressTick(jobId), delayMs);
  }

  private fireProgressTick(jobId: string): void {
    const job = this.brainJob;
    if (!job || job.jobId !== jobId || !job.progress || job.progress.phase === "done") return;
    job.progress.timer = null;
    job.progress.tick += 1;

    if (job.progress.tick > HERMES_PROGRESS_MAX_TICKS) {
      if (!job.progress.longWaitSent) {
        job.progress.longWaitSent = true;
        job.progress.phase = "awaiting_speech";
        this.s2s?.injectProgressMessage("This is taking a bit longer than usual.");
      }
      return;
    }

    const phrase = PROGRESS_PHRASES[(job.progress.tick - 1) % PROGRESS_PHRASES.length]!;
    job.progress.phase = "awaiting_speech";
    this.s2s?.injectProgressMessage(phrase);
  }

  private async handleFunctionCall(call: FunctionCallPayload): Promise<void> {
    const s2s = this.s2s;
    if (!s2s) return;

    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(call.argumentsJson) as Record<string, unknown>;
    } catch {
      args = {};
    }

    const toolName = normalizeThinkToolName(call.name);
    voiceLog(this.sessionId, "tool", `invoke ${toolName}`, { callId: call.callId, args });

    if (toolName === "start_dictation") {
      this.handleStartDictation(call.callId, args);
      return;
    }
    if (toolName === "finish_dictation") {
      this.handleFinishDictation(call.callId, args);
      return;
    }
    if (toolName === "cancel_dictation") {
      this.handleCancelDictation(call.callId);
      return;
    }

    if (toolName === "open_desktop") {
      const app = String(args.app ?? "");
      const moduleName = resolveDesktopModule(app);
      if (!moduleName) {
        s2s.sendFunctionOutput(
          call.callId,
          JSON.stringify({ status: "error", error: `Unknown desktop app: ${app}` }),
          { triggerResponse: true },
        );
        return;
      }
      // User is already inside this embedded app — route to think instead of re-opening desktop.
      if (
        this.nativeTools &&
        this.surfaceAppId &&
        surfaceTargetsCurrentApp(this.surfaceAppId, moduleName)
      ) {
        // Native: tell the model; it calls think itself for the in-app task.
        // A plain completed result — 3.8 voices non-"done" replies as failures.
        s2s.sendFunctionResult(call.callId, {
          status: "done",
          answer: `${moduleName} is already open. For tasks inside it, use think.`,
        });
        return;
      }
      if (this.surfaceAppId && surfaceTargetsCurrentApp(this.surfaceAppId, moduleName)) {
        voiceLog(this.sessionId, "tool", "open_desktop blocked — embedded app active, starting think", {
          app: moduleName,
          surfaceAppId: this.surfaceAppId,
        });
        s2s.sendFunctionOutput(
          call.callId,
          JSON.stringify({
            status: "redirect",
            message: `${moduleName} is already open — use think for in-app tasks.`,
          }),
          { triggerResponse: false },
        );
        this.turnThinkRequested = true;
        this.organicSurfaceSync = false;
        this.startBrainJob({
          userQuote: this.pendingUserQuote ?? undefined,
          intent: "in_app_task",
          summary: this.conversationSummary(),
          voiceInject: true,
          withProgress: true,
          source: "think",
        });
        return;
      }
      this.emitSurface(surfaceDesktopAction({ kind: "module", target: moduleName }));
      s2s.sendFunctionOutput(
        call.callId,
        JSON.stringify({ status: "opened", app: moduleName }),
        { triggerResponse: true },
      );
      return;
    }

    if (this.surfaceAppId && this.voiceCommands.length) {
      const resolved = resolveAppVoiceTool(call.name, this.voiceCommands, this.surfaceAppId);
      if (resolved) {
        const actionArgs = mapAppVoiceToolArgs(resolved.cmd, args);
        this.emitSurface(surfaceAppAction(this.surfaceAppId, resolved.action, actionArgs));
        s2s.sendFunctionOutput(
          call.callId,
          JSON.stringify({ status: "ok", action: resolved.action, args: actionArgs }),
          { triggerResponse: true },
        );
        return;
      }
    }

    if (this.nativeTools && NATIVE_JOB_TOOL_NAMES.has(toolName)) {
      this.handleNativeJobTool(call.callId, toolName, args);
      return;
    }

    if (toolName !== "think") {
      s2s.sendFunctionOutput(call.callId, JSON.stringify({ error: `Unknown tool: ${call.name}` }));
      return;
    }

    const intent = String(args.intent ?? "task");
    const summary = String(args.summary ?? this.conversationSummary());
    // Prefer Realtime's user_quote; fall back to STT pending (often arrives just before/after the tool call).
    const userQuote = resolveThinkUserQuote(
      typeof args.user_quote === "string" ? args.user_quote : undefined,
      this.pendingUserQuote,
    );

    s2s.sendFunctionOutput(
      call.callId,
      JSON.stringify({
        status: "accepted",
        job_id: this.brainJob?.jobId ?? randomUUID().slice(0, 8),
        message: `${JOSHU_IDENTITY.name} is thinking; results will appear on screen.`,
      }),
      { triggerResponse: false },
    );

    this.turnThinkRequested = true;
    this.organicSurfaceSync = false;

    if (this.brainJob) {
      voiceLog(this.sessionId, "think", `think reuse job=${this.brainJob.jobId}`);
      this.brainJob.voiceInject = true;
      // Late STT / late user_quote — backfill so Hermes still gets User said:
      if (userQuote && !this.brainJob.userQuote) {
        this.brainJob.userQuote = userQuote;
        voiceLog(this.sessionId, "think", "backfilled userQuote onto in-flight job", {
          preview: userQuote.slice(0, 120),
        });
      }
      this.brainJob.progress = {
        tick: 0,
        phase: "awaiting_ack",
        timer: null,
        longWaitSent: false,
      };
      s2s.injectProgressMessage("One moment.");
      return;
    }

    s2s.injectProgressMessage("One moment.");

    this.startBrainJob({
      intent,
      summary,
      userQuote,
      voiceInject: true,
      withProgress: true,
      source: "think",
    });
  }

  /**
   * Native path: think runs as a brain job whose result goes back as the function
   * response (Hermes still streams the full answer to the surface); start_task queues
   * a background goal and shows the confirmation on the surface.
   */
  private handleNativeJobTool(callId: string, toolName: string, args: Record<string, unknown>): void {
    const userQuote = resolveThinkUserQuote(
      typeof args.user_quote === "string" ? args.user_quote : undefined,
      this.pendingUserQuote,
    );

    if (toolName === "start_task") {
      void this.runNativeStartTask(callId, args, userQuote);
      return;
    }
    if (toolName === TASK_STATUS_TOOL_NAME) {
      void runNativeVoiceTool({ kind: "task_status", args }).then((outcome) => this.s2s?.sendFunctionResult(callId, outcome.result));
      return;
    }

    this.turnThinkRequested = true;
    this.organicSurfaceSync = false;
    const job = this.brainJob;
    if (job) {
      // Several think calls can land for one utterance — all get the same answer.
      job.nativeCallIds.push(callId);
      if (userQuote && !job.userQuote) job.userQuote = userQuote;
      voiceLog(this.sessionId, "think", `native think joins job=${job.jobId}`, { callId });
      return;
    }
    this.startBrainJob({
      intent: String(args.intent ?? "task"),
      summary: String(args.summary ?? this.conversationSummary()),
      userQuote,
      voiceInject: false,
      nativeCallId: callId,
      source: "think",
    });
  }

  private async runNativeStartTask(
    callId: string,
    args: Record<string, unknown>,
    userQuote: string | undefined,
  ): Promise<void> {
    const jobId = randomUUID().slice(0, 8);
    voiceLog(this.sessionId, "think", `native start_task job=${jobId}`, {
      title: String(args.title ?? "").slice(0, 120),
    });
    const outcome = await runNativeVoiceTool({
      kind: "start_task",
      task: {
        callSid: this.surfaceSessionId,
        jobId,
        presentation: "screen",
        appContext: this.appSurface ?? undefined,
        title: String(args.title ?? ""),
        objective: String(args.objective ?? userQuote ?? this.conversationSummary()),
        userQuote,
      },
      ownerProjects: this.ownerProjects ?? undefined,
    });
    if (!this.s2s) return;
    if (outcome.rawText) {
      this.pushTranscript("assistant", outcome.rawText);
      this.emitSurface(surfaceAssistantDone(outcome.rawText));
    }
    this.s2s.sendFunctionResult(callId, outcome.result);
  }

  /** Buffer STT while dictating; auto-finish on clear done phrases. */
  private onDictationUserTranscript(text: string): void {
    if (!this.dictation?.active) return;
    const before = this.dictation.chunks.length;
    this.dictation = appendDictationChunk(this.dictation, text);
    if (this.dictation.chunks.length !== before) {
      voiceLog(this.sessionId, "dictation", "buffered chunk", {
        chunks: this.dictation.chunks.length,
        preview: text.slice(0, 120),
      });
    }
    if (looksLikeDictationDone(text) && this.dictation.chunks.length > 0) {
      voiceLog(this.sessionId, "dictation", "done phrase — finishing session");
      this.completeDictationAndThink("done_phrase");
    }
  }

  private handleStartDictation(callId: string, args: Record<string, unknown>): void {
    const s2s = this.s2s;
    if (!s2s) return;
    const recent = this.transcript
      .filter((t) => t.role === "user" && t.text.trim())
      .slice(-3)
      .map((t) => t.text);
    if (this.pendingUserQuote) recent.push(this.pendingUserQuote);
    if (!recentUserSpeechLooksLikeDictationStart(recent)) {
      voiceLog(this.sessionId, "dictation", "rejected start_dictation (not_explicit)");
      s2s.sendFunctionOutput(
        callId,
        JSON.stringify({
          status: "rejected",
          reason: "not_explicit",
          message: DICTATION_NOT_EXPLICIT_MESSAGE,
        }),
        { triggerResponse: true },
      );
      return;
    }
    const destination = String(args.destination ?? "").trim() || "Desktop note";
    const title = typeof args.title === "string" ? args.title : undefined;
    this.dictation = createDictationSession({
      destination,
      format: args.format,
      title,
    });
    this.organicSurfaceSync = false;
    voiceLog(this.sessionId, "dictation", "started", dictationStatusPayload(this.dictation));
    s2s.sendFunctionOutput(
      callId,
      JSON.stringify({
        status: "started",
        ...dictationStatusPayload(this.dictation),
        message:
          "Dictation mode on. Stay nearly silent while the user speaks. Call finish_dictation when they are done.",
      }),
      { triggerResponse: false },
    );
    // Progress reason is not cancelled by the dictation organic suppressor.
    s2s.injectProgressMessage("Ready — go ahead.");
  }

  private handleFinishDictation(callId: string, args: Record<string, unknown>): void {
    const s2s = this.s2s;
    if (!s2s) return;
    if (!this.dictation?.active) {
      s2s.sendFunctionOutput(
        callId,
        JSON.stringify({ status: "error", error: "No active dictation session" }),
        { triggerResponse: true },
      );
      return;
    }
    const note = typeof args.note === "string" ? args.note.trim() : "";
    s2s.sendFunctionOutput(
      callId,
      JSON.stringify({
        status: "finishing",
        ...dictationStatusPayload(this.dictation),
        message: `${JOSHU_IDENTITY.name} is formatting and saving the dictation.`,
      }),
      { triggerResponse: false },
    );
    this.completeDictationAndThink("finish_dictation", note);
  }

  private handleCancelDictation(callId: string): void {
    const s2s = this.s2s;
    if (!s2s) return;
    const had = Boolean(this.dictation?.active);
    const chunks = this.dictation?.chunks.length ?? 0;
    this.dictation = null;
    voiceLog(this.sessionId, "dictation", "cancelled", { had, chunks });
    s2s.sendFunctionOutput(
      callId,
      JSON.stringify({ status: "cancelled", discarded_chunks: chunks }),
      { triggerResponse: true },
    );
  }

  /** Close dictation buffer and start one Hermes job with the full transcript. */
  private completeDictationAndThink(source: string, extraNote = ""): void {
    const session = this.dictation;
    if (!session?.active) return;
    session.active = false;
    const msg = buildDictationThinkMessage(session);
    if (extraNote) {
      msg.summary = `${msg.summary} Note: ${extraNote}`;
    }
    this.dictation = null;
    this.turnThinkRequested = true;
    this.organicSurfaceSync = false;
    this.pendingUserQuote = msg.userQuote;
    voiceLog(this.sessionId, "dictation", `complete source=${source}`, {
      chunks: session.chunks.length,
      chars: msg.userQuote.length,
      format: session.format,
      destination: session.destination,
    });
    this.s2s?.injectProgressMessage("One moment.");
    this.startBrainJob({
      intent: msg.intent,
      summary: msg.summary,
      userQuote: msg.userQuote,
      voiceInject: true,
      withProgress: true,
      source: "think",
    });
  }

  /** New user utterance — arm organic surface sync; brain only when S2S calls think. */
  private beginUserTurn(userQuote: string): void {
    if (this.lastBrainHandledQuote && this.lastBrainHandledQuote !== userQuote) {
      this.lastBrainHandledQuote = null;
    }
    if (this.lastBrainHandledQuote === userQuote) {
      voiceLog(this.sessionId, "think", "skip duplicate brain trigger (already handled)", {
        preview: userQuote.slice(0, 120),
      });
      this.pendingUserQuote = userQuote;
      return;
    }

    const job = this.brainJob;
    if (job) {
      // STT often arrives after Realtime already called think — backfill verbatim quote
      // onto the in-flight job so Hermes/Langfuse still get `User said:`.
      if (!job.userQuote && userQuote.trim()) {
        job.userQuote = userQuote.trim();
        voiceLog(this.sessionId, "think", "late STT backfilled onto in-flight job", {
          jobId: job.jobId,
          preview: userQuote.slice(0, 120),
        });
      }
      if (this.turnThinkRequested || !job.userQuote || job.userQuote === userQuote) {
        voiceLog(this.sessionId, "think", "skip duplicate brain trigger (transcript after think)", {
          jobId: job.jobId,
        });
        this.pendingUserQuote = userQuote;
        return;
      }
      // Native: the model is still waiting on this job's function result — the owner
      // talking about something else must not abandon it.
      if (!this.nativeTools) this.cancelBrainJob(true);
    }

    this.pendingUserQuote = userQuote;
    this.realtimeTurnSettled = false;
    this.turnThinkRequested = false;
    // During dictation, do not mirror empty organic chat to the surface.
    this.organicSurfaceSync = !this.dictation?.active;
  }

  /**
   * Casual turn with no think: mirror S2S speech transcription to the attached surface (jChat today).
   */
  private finalizeOrganicSurfaceTurn(info: Record<string, unknown>): void {
    if (!this.organicSurfaceSync) return;
    if (this.brainJob || this.turnThinkRequested) return;
    if (responseDoneRequestedThink(info.functionCalls)) return;

    const text = this.assistantPartial.trim();
    this.pendingUserQuote = null;

    if (info.status === "cancelled") {
      if (text) {
        this.pushTranscript("assistant", text);
        this.emitSurface(surfaceAssistantDone(text));
      }
      voiceLog(this.sessionId, "surface", "organic turn cancelled", { chars: text.length });
      return;
    }

    voiceLog(this.sessionId, "surface", "organic s2s sync", {
      preview: text.slice(0, 120),
      chars: text.length,
    });
    if (text) {
      this.pushTranscript("assistant", text);
    }
    this.emitSurface(surfaceAssistantDone(text));
  }

  /**
   * S2S reported think in response.done but no job started — start brain work for the pending quote.
   */
  private reconcileThinkAfterResponseDone(info: Record<string, unknown>): void {
    if (info.status === "cancelled") return;
    if (!responseDoneRequestedThink(info.functionCalls)) return;
    if (this.brainJob) return;

    const userQuote = this.pendingUserQuote;
    if (!userQuote) {
      voiceLog(this.sessionId, "think", "response.done think requested but no pending user quote");
      return;
    }
    if (this.lastBrainHandledQuote === userQuote) {
      voiceLog(this.sessionId, "think", "response.done think already handled for this utterance");
      return;
    }

    this.organicSurfaceSync = false;
    voiceLog(this.sessionId, "think", "reconcile brain job from response.done think", {
      preview: userQuote.slice(0, 120),
    });
    this.pendingUserQuote = null;
    this.turnThinkRequested = false;
    this.startBrainJob({
      userQuote,
      intent: "task",
      summary: this.conversationSummary(),
      voiceInject: true,
      withProgress: true,
      source: "think",
    });
  }

  private startBrainJob(params: {
    userQuote?: string;
    intent?: string;
    summary?: string;
    voiceInject: boolean;
    withProgress?: boolean;
    /** Native path: the think call waiting on this job's function result. */
    nativeCallId?: string;
    source?: "think";
  }): void {
    this.cancelBrainJob(true);
    const jobId = randomUUID().slice(0, 8);
    const resolvedQuote = resolveThinkUserQuote(params.userQuote, this.pendingUserQuote);
    voiceLog(this.sessionId, "think", `start job=${jobId} source=${params.source ?? "unknown"}`, {
      intent: params.intent ?? "task",
      voiceInject: params.voiceInject,
      hasUserQuote: Boolean(resolvedQuote),
      quotePreview: resolvedQuote?.slice(0, 120),
    });
    const abort = new AbortController();
    this.brainJob = {
      abort,
      jobId,
      userQuote: resolvedQuote,
      voiceInject: params.voiceInject,
      progress: params.withProgress
        ? { tick: 0, phase: "awaiting_ack", timer: null, longWaitSent: false }
        : null,
      nativeCallIds: params.nativeCallId ? [params.nativeCallId] : [],
    };

    this.setState("thinking");
    this.emitSurface(surfaceBrainJobStart());

    // enrichAppSurface is async — STT may land while we wait; re-resolve quote at Hermes start.
    void this.enrichAppSurfaceFromAgUi().then(() => {
      const job = this.brainJob;
      if (!job || job.jobId !== jobId) return;
      const quoteAtStart = resolveThinkUserQuote(
        job.userQuote,
        params.userQuote,
        this.pendingUserQuote,
      );
      if (quoteAtStart && job.userQuote !== quoteAtStart) {
        job.userQuote = quoteAtStart;
        voiceLog(this.sessionId, "think", "resolved userQuote just before Hermes", {
          jobId,
          preview: quoteAtStart.slice(0, 120),
        });
      }
      void this.runBrainJob({
        jobId,
        abort,
        intent: params.intent ?? "task",
        summary: params.summary ?? this.conversationSummary(),
        userQuote: quoteAtStart,
      });
    });
  }

  private async runBrainJob(params: {
    jobId: string;
    abort: AbortController;
    intent: string;
    summary: string;
    userQuote?: string;
  }): Promise<void> {
    const t0 = performance.now();
    // Final backfill: STT may have arrived during enrichAppSurface.
    const userQuote = resolveThinkUserQuote(
      params.userQuote,
      this.brainJob?.jobId === params.jobId ? this.brainJob.userQuote : undefined,
      this.pendingUserQuote,
    );
    if (userQuote && this.brainJob?.jobId === params.jobId) {
      this.brainJob.userQuote = userQuote;
    }
    const thinkParams: ThinkParams = {
      callSid: this.surfaceSessionId,
      jobId: params.jobId,
      intent: params.intent,
      summary: params.summary,
      userQuote,
      signal: params.abort.signal,
      presentation: "screen",
      appContext: this.appSurface ?? undefined,
      ownerProjects: Boolean(this.ownerProjects),
      onDelta: (delta) => {
        if (this.brainJob?.jobId !== params.jobId) return;
        this.emitSurface(surfaceAssistantDelta(delta));
      },
      onDesktopAction: (action) => {
        if (this.brainJob?.jobId !== params.jobId) return;
        this.emitSurface(surfaceDesktopAction(action));
      },
      onAppAction: (action) => {
        if (this.brainJob?.jobId !== params.jobId) return;
        this.emitSurface(surfaceAppAction(action.appId, action.action, action.args));
      },
    };
    try {
      if (this.brainJob?.jobId === params.jobId && this.brainJob.nativeCallIds.length > 0) {
        await this.completeNativeThink(params.jobId, params.abort, thinkParams, t0);
        return;
      }
      const hermesText = await runJoshuThink(thinkParams);
      if (params.abort.signal.aborted) return;

      voiceLog(this.sessionId, "think", `ui done job=${params.jobId} ms=${Math.round(performance.now() - t0)}`, {
        preview: hermesText.slice(0, 200),
      });

      this.pushTranscript("assistant", hermesText);
      this.emitSurface(surfaceAssistantDone(hermesText));

      const job = this.brainJob;
      if (job?.jobId === params.jobId && job.voiceInject) {
        this.finishHermesProgress(job);
        voiceLog(this.sessionId, "think", `voice inject job=${params.jobId}`, {
          preview: hermesText.slice(0, 200),
        });
        this.s2s?.injectAssistantMessage(hermesText);
      }
    } catch (e) {
      if (params.abort.signal.aborted) return;
      const msg = e instanceof Error ? e.message : String(e);
      voiceWarn(this.sessionId, "think", `ui failed job=${params.jobId}`, { error: msg });
      const errText = `I tried to complete your request but ran into a problem: ${msg}`;
      this.emitSurface(surfaceAssistantDone(errText));
      if (this.brainJob?.voiceInject) {
        this.finishHermesProgress(this.brainJob);
        this.s2s?.injectAssistantMessage(errText);
      }
    } finally {
      const job = this.brainJob;
      if (job?.jobId === params.jobId) {
        this.finishHermesProgress(job);
        const handledQuote = userQuote ?? job.userQuote;
        if (handledQuote) this.lastBrainHandledQuote = handledQuote;
        this.turnThinkRequested = false;
        this.brainJob = null;
        if (!params.abort.signal.aborted) {
          this.flushPcmOutTail();
          this.setState("listening");
        }
      }
    }
  }

  /**
   * Native think: Hermes streams the full answer to the surface as usual; the result
   * goes back to every waiting think call as a function response the model summarizes.
   */
  private async completeNativeThink(
    jobId: string,
    abort: AbortController,
    thinkParams: ThinkParams,
    t0: number,
  ): Promise<void> {
    const outcome = await runNativeVoiceTool({
      kind: "think",
      think: thinkParams,
      ownerProjects: this.ownerProjects ?? undefined,
    });
    if (abort.signal.aborted) return;
    const surfaceText =
      outcome.source === "error"
        ? `I tried to complete your request but ran into a problem: ${String(outcome.result.error ?? "")}`
        : outcome.rawText;
    voiceLog(this.sessionId, "think", `native done job=${jobId} ms=${Math.round(performance.now() - t0)}`, {
      source: outcome.source,
      preview: surfaceText.slice(0, 200),
    });
    this.pushTranscript("assistant", surfaceText);
    this.emitSurface(surfaceAssistantDone(surfaceText));
    const callIds = this.brainJob?.jobId === jobId ? this.brainJob.nativeCallIds : [];
    for (const callId of callIds) this.s2s?.sendFunctionResult(callId, outcome.result);
  }

  private finishHermesProgress(job: BrainJob): void {
    if (!job.progress) return;
    job.progress.phase = "done";
    if (job.progress.timer) clearTimeout(job.progress.timer);
    job.progress.timer = null;
  }

  private cancelBrainJob(abortHermes = true): void {
    const job = this.brainJob;
    if (!job) return;
    if (job.progress?.timer) clearTimeout(job.progress.timer);
    if (abortHermes) job.abort.abort();
    voiceLog(this.sessionId, "think", `cancelled ui job=${job.jobId}`);
    this.turnThinkRequested = false;
    this.lastBrainHandledQuote = null;
    this.brainJob = null;
  }

  private emitSurface(event: VoiceSurfaceWireEvent): void {
    this.send(event);
  }

  private setState(state: SessionState): void {
    this.sessionState = state;
    this.send({ event: "state", state });
  }

  private send(payload: Record<string, unknown>): void {
    if (this.ws.readyState !== 1) return;
    this.ws.send(JSON.stringify(payload));
  }
}
