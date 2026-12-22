export { ExpertChat, shouldFollowTranscript } from "./ExpertChat.js";
export {
  ExpertAppShell,
  type ExpertAppShellLabels,
  type ExpertAppShellProps,
  type ExpertAppShellSidebarContext,
} from "./ExpertAppShell.js";
export {
  ExpertAvatarButton,
  ExpertSidebar,
  type ExpertSidebarAccount,
  type ExpertSidebarAction,
  type ExpertSidebarBrand,
  type ExpertSidebarItem,
  type ExpertSidebarProps,
  type ExpertSidebarSection,
} from "./ExpertSidebar.js";
export {
  DEFAULT_EMBEDDED_COOKIE_NAMES,
  DEFAULT_EMBEDDED_SURFACES,
  detectEmbeddedSurface,
  type DetectEmbeddedSurfaceOptions,
} from "./embedded.js";
export {
  computeChatViewportHeight,
  computeKeyboardOpen,
  lockBodyScroll,
  useMobileChatViewport,
  type LockBodyScrollOptions,
  type UseMobileChatViewportOptions,
} from "./mobile-viewport.js";
export { createExpertChatController } from "./controller.js";
export {
  ExpertVisualWalkthrough,
  type ExpertVisualWalkthroughProps,
  type VisualGuideField,
  type VisualGuideStep,
  type VisualWalkthroughSpec,
} from "./visual-walkthrough.js";
export {
  ExpertInlineActions,
  type ExpertInlineActionsProps,
  type InlineActionChipItem,
  type InlineActionChipKind,
} from "./inline-actions.js";
export {
  EXPERT_ACTION_PART_KIND,
  ExpertActionConfirmCard,
  ExpertActionReceipt,
  ExpertActionReceiptCard,
  useActionConfirmation,
  type ActionConfirmationResult,
  type ActionConfirmationState,
  type ActionConfirmationSubmit,
  type ActionResultLink,
  type ExpertActionConfirmCardProps,
  type ExpertActionReceiptProps,
  type UseActionConfirmationOptions,
  type UseActionConfirmationResult,
} from "./action-cards.js";
export { useAtumPanelContext, type AtumPanelEntity } from "./useAtumPanelContext.js";
export {
  ExpertNudgeBar,
  selectActiveNudges,
  type DeliverableResumeSignal,
  type ExpertNudgeBarProps,
  type ExpertNudgeItem,
  type ExpertNudgeKind,
  type ExpertNudgeLabels,
  type ExpertNudgeSignals,
} from "./nudges.js";
export {
  ExpertMissionControl,
  type ConsoleTabId,
  type ExpertMissionControlProps,
  type MissionControlData,
} from "./mission-control.js";
export {
  ExpertChatControllerError,
  type ChatConnectionState,
  type ChatExecution,
  type ChatExecutionEvent,
  type ChatMessage,
  type ChatMessagePart,
  type ChatMessageState,
  type ChatState,
  type ChatStatusEvent,
  type ChatStatusPill,
  type ChatSubmission,
  type ChatTextDelta,
  type CreateExpertChatControllerOptions,
  type ExpertChatController,
  type ExpertChatLabels,
  type ExpertChatProps,
} from "./types.js";
