import {
  getMarkdownTheme,
  type ExtensionAPI,
  UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
export const CALM_TRANSCRIPT_CLASSES = [
  "genuine-user-prompt",
  "genuine-agent-response",
  "assistant-working-note",
  "assistant-thinking",
  "assistant-tool-call",
  "tool-result",
  "tool-image",
  "user-bash",
  "skill-invocation",
  "custom-message",
  "custom-entry",
  "compaction-summary",
  "branch-summary",
  "working-status",
  "command-status",
  "system-notice",
  "cache-notice",
  "project-trust-warning",
  "synthetic-user",
  "synthetic-assistant",
  "unknown",
] as const;

export type CalmTranscriptClass = (typeof CALM_TRANSCRIPT_CLASSES)[number];

// Calm is on or off. "assistant-working-note" is deliberately absent from the allowlist:
// Calm hides mid-turn assistant working notes, keeping the genuine final reply.
const CALM_VISIBLE_CLASSES = new Set<CalmTranscriptClass>([
  "genuine-user-prompt",
  "genuine-agent-response",
  "working-status",
]);

// Legacy session entries from Calm versions before 2026-07-23 retain this
// presentation type. New operational input stays user-role and is never rerouted.
export const FIRSTMATE_SYNTHETIC_PRESENTATION_TYPE = "firstmate-synthetic-input-presentation";
export const FIRSTMATE_CALM_PRESENTATION_EVENT = "firstmate:calm-presentation";

// Delta (delta.dev, @zed-industries/delta-pi) rows are genuine conversation
// content rather than operational noise. Joined sessions receive teammate
// messages, landing results, and recovery notices as delta-prefixed custom
// messages ("delta-remote-message", "delta-connected", "delta-sync") and sync
// bookkeeping as delta-prefixed custom entries, and the extension's thread
// status bar and setup progress are delta-keyed widgets ("delta",
// "delta-update", "delta-join", "delta-setup"). Calm never hides them, so
// Delta text stays readable while Calm is on. The prefix match also covers
// future Delta types without a list that can drift.
//
// One exception mirrors the local rule: Delta also echoes remote participants'
// thinking as thinking-styled remote messages, and Calm hides thinking locally
// while keeping genuine replies. So thinking-styled Delta rows stay hidden in
// Calm — only replies, prompts, and notices show.
const CALM_VISIBLE_CUSTOM_TYPE_PREFIXES = ["delta-"];
const CALM_VISIBLE_WIDGET_KEY_PREFIXES = ["delta"];

/** Whether a custom message/entry type is exempt from Calm's hiding. */
export function calmCustomTypeIsVisible(customType: unknown): boolean {
  return (
    typeof customType === "string" &&
    CALM_VISIBLE_CUSTOM_TYPE_PREFIXES.some((prefix) => customType.startsWith(prefix))
  );
}

/**
 * Whether a custom message or custom entry is exempt from Calm's hiding.
 * Delta rows are exempt unless they carry a thinking-styled display, which
 * Calm hides exactly like locally-produced thinking. Entries without a
 * details.display (Delta sync bookkeeping) are always exempt when delta-typed.
 */
export function calmCustomMessageIsVisible(
  item: { customType?: unknown; details?: unknown } | undefined | null,
): boolean {
  if (!item || !calmCustomTypeIsVisible(item.customType)) return false;
  const display = (item.details as { display?: { style?: unknown } } | undefined)?.display;
  return display?.style !== "thinking";
}

/** Whether an extension widget key is exempt from Calm's hiding. */
export function calmWidgetKeyIsVisible(key: unknown): boolean {
  return (
    typeof key === "string" &&
    CALM_VISIBLE_WIDGET_KEY_PREFIXES.some((prefix) => key.startsWith(prefix))
  );
}

export type CalmPresentationState = {
  active: boolean;
  stockExportRendering: boolean;
};

export const FIRSTMATE_SYNTHETIC_KINDS = [
  "session-start",
  "watcher",
  "turn-end-guard",
  "away-supervisor",
  "from-firstmate",
  "launch-brief",
  "legacy-operational",
] as const;

export type FirstmateSyntheticKind = (typeof FIRSTMATE_SYNTHETIC_KINDS)[number];
type FirstmateSyntheticPresentation = {
  content: string;
  kind: FirstmateSyntheticKind;
};

let calm = false;
let stockExportRendering = false;

export function calmTranscriptClassIsVisible(itemClass: CalmTranscriptClass): boolean {
  return CALM_VISIBLE_CLASSES.has(itemClass);
}

export function setCalmPresentation(active: boolean): void {
  calm = active;
}

export function setCalmStockExportRendering(active: boolean): void {
  stockExportRendering = active;
}

export function calmPresentationIsActive(): boolean {
  return calm;
}

export function calmPresentationHides(itemClass: CalmTranscriptClass): boolean {
  return calm && !stockExportRendering && !calmTranscriptClassIsVisible(itemClass);
}

export function registerFirstmateSyntheticPresentation(pi: ExtensionAPI): void {
  pi.registerEntryRenderer<FirstmateSyntheticPresentation>(
    FIRSTMATE_SYNTHETIC_PRESENTATION_TYPE,
    (entry) => {
      if (calmPresentationHides("synthetic-user")) return undefined;
      const data = entry.data;
      if (!data || typeof data.content !== "string") return undefined;
      return new UserMessageComponent(data.content, getMarkdownTheme());
    },
  );
}
