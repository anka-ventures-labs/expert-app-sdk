import {
  localize,
  type AppActionDefinition,
  type AppLocale,
  type AppScreenDefinition,
  type CapabilityView,
} from "./capabilities.js";

interface PromptText {
  readonly title: string;
  readonly sharedTitle: string;
  readonly onlyListed: string;
  readonly onlyListedShared: string;
  readonly screens: string;
  readonly executeNow: string;
  readonly confirmFirst: string;
  readonly handoffOnly: string;
  readonly useWhen: string;
  readonly howTo: string;
  readonly confirmNote: string;
  readonly handoffNote: string;
  readonly rules: string;
  readonly ruleExecuted: string;
  readonly ruleConfirmation: string;
  readonly ruleHandoff: string;
  readonly ruleOther: string;
  readonly ruleNavigate: (tool: string) => string;
  readonly ruleNoSyntax: string;
  readonly supportPolicy: string;
}

const TEXT: Readonly<Record<AppLocale, PromptText>> = {
  vi: {
    title: "Màn hình và thao tác đã xác minh",
    sharedTitle: "Màn hình đã xác minh",
    onlyListed:
      "Chỉ nhắc tới màn hình và thao tác có trong danh sách này. Không bịa URL, nút bấm hay cài đặt.",
    onlyListedShared:
      "Chỉ nhắc tới màn hình có trong danh sách này. Không bịa URL, nút bấm hay cài đặt.",
    screens: "Màn hình",
    executeNow: "Thao tác bạn làm được ngay (gọi công cụ)",
    confirmFirst: "Thao tác cần người dùng xác nhận (gọi công cụ, rồi chờ)",
    handoffOnly: "Thao tác chỉ người dùng tự làm (gọi công cụ để lấy nút mở đúng trang)",
    useWhen: "Dùng khi",
    howTo: "Cách làm",
    confirmNote: "Công cụ chỉ TẠO yêu cầu; người dùng phải bấm «Xác nhận».",
    handoffNote: "Bạn không thể làm thay người dùng.",
    rules: "Quy tắc trung thực về thao tác",
    ruleExecuted: "Chỉ nói một thao tác «đã xong» khi kết quả công cụ có status \"executed\".",
    ruleConfirmation:
      "status \"confirmation_required\": nói rõ CHƯA thực hiện và mời người dùng bấm nút xác nhận bên dưới.",
    ruleHandoff: "status \"handoff\": nói rõ bạn không làm thay được, mời bấm nút mở trang.",
    ruleOther: "Với status khác: nói đúng nội dung kết quả, không đoán là đã xong và không tự gọi lại.",
    ruleNavigate: (tool) =>
      `Không tự viết URL. Muốn dẫn tới một màn hình, gọi \`${tool}\`.`,
    ruleNoSyntax: "Không in tên công cụ, JSON hay tham số ra câu trả lời.",
    supportPolicy: "Chính sách hỗ trợ",
  },
  en: {
    title: "Verified screens and actions",
    sharedTitle: "Verified screens",
    onlyListed:
      "Only mention screens and actions in this list. Never invent URLs, buttons or settings.",
    onlyListedShared: "Only mention screens in this list. Never invent URLs, buttons or settings.",
    screens: "Screens",
    executeNow: "Actions you can do now (call the tool)",
    confirmFirst: "Actions the user must confirm (call the tool, then wait)",
    handoffOnly: "Actions only the user can do (call the tool to get a button to the right page)",
    useWhen: "Use when",
    howTo: "How to",
    confirmNote: "The tool only CREATES a request; the user must press “Confirm”.",
    handoffNote: "You cannot do this for the user.",
    rules: "Honesty rules for actions",
    ruleExecuted: "Only say an action is done when the tool result has status \"executed\".",
    ruleConfirmation:
      "status \"confirmation_required\": say clearly it is NOT done yet and ask the user to press the confirm button below.",
    ruleHandoff:
      "status \"handoff\": say clearly you cannot do it for them and ask them to press the button that opens the page.",
    ruleOther: "Any other status: report what the result says; never guess that it worked and never call it again on your own.",
    ruleNavigate: (tool) => `Never write a URL yourself. To point to a screen, call \`${tool}\`.`,
    ruleNoSyntax: "Never print tool names, JSON or parameters in the reply.",
    supportPolicy: "Support policy",
  },
};

/** Registry text stays on its own line, so one entry cannot open a new section. */
function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function steps(text: PromptText, howTo: readonly string[] | undefined): string[] {
  return howTo?.length
    ? [`  ${text.howTo}: ${howTo.map((step, index) => `${index + 1}) ${oneLine(step)}`).join(" ")}`]
    : [];
}

function screenLines(text: PromptText, screen: AppScreenDefinition): string[] {
  const address = `${screen.path}${screen.fragment ? `#${screen.fragment}` : ""}`;
  return [
    `- **${oneLine(screen.label)}** (\`${address}\`, id \`${screen.id}\`): ${oneLine(screen.description)} — ${text.useWhen}: ${oneLine(screen.whenToSuggest)}`,
    ...steps(text, screen.howTo),
  ];
}

function actionLines<THost>(
  text: PromptText,
  locale: AppLocale,
  action: AppActionDefinition<THost>,
): string[] {
  const note =
    action.policy === "confirm_first"
      ? ` ${text.confirmNote}`
      : action.policy === "handoff_only"
        ? ` ${text.handoffNote} ${oneLine(localize(action.handoff.reason, locale))}`
        : "";
  return [
    `- \`${action.id}\` — ${oneLine(localize(action.label, locale))}: ${oneLine(action.description)} ${text.useWhen}: ${oneLine(action.whenToUse)}${note}`,
    ...steps(text, action.howTo),
  ];
}

/**
 * The model's list of what exists and what it may do, from an already filtered
 * view. Byte-stable: registry order, no clock, no per-turn values.
 */
export function renderAppCapabilitiesPrompt<THost>(view: CapabilityView<THost>): string {
  const { locale, shared } = view.options;
  const text = TEXT[locale];
  const actionsWith = (policy: AppActionDefinition<THost>["policy"]) =>
    shared ? [] : view.actions.filter((action) => action.policy === policy);

  const blocks: string[][] = [
    [
      `## ${oneLine(view.appName)} — ${shared ? text.sharedTitle : text.title}`,
      shared ? text.onlyListedShared : text.onlyListed,
    ],
  ];
  if (view.screens.length > 0) {
    blocks.push([
      `### ${text.screens}`,
      ...view.screens.flatMap((screen) => screenLines(text, screen)),
    ]);
  }
  for (const [heading, policy] of [
    [text.executeNow, "execute_now"],
    [text.confirmFirst, "confirm_first"],
    [text.handoffOnly, "handoff_only"],
  ] as const) {
    const actions = actionsWith(policy);
    if (actions.length > 0) {
      blocks.push([
        `### ${heading}`,
        ...actions.flatMap((action) => actionLines(text, locale, action)),
      ]);
    }
  }
  if (!shared) {
    const has = (policy: AppActionDefinition<THost>["policy"]) => actionsWith(policy).length > 0;
    blocks.push([
      `### ${text.rules}`,
      `- ${text.ruleExecuted}`,
      ...(has("confirm_first") ? [`- ${text.ruleConfirmation}`] : []),
      ...(has("handoff_only") ? [`- ${text.ruleHandoff}`] : []),
      `- ${text.ruleOther}`,
      ...(view.screens.length > 0 ? [`- ${text.ruleNavigate(view.navigateToolName)}`] : []),
      `- ${text.ruleNoSyntax}`,
      ...(view.supportPolicy === undefined
        ? []
        : [`- ${text.supportPolicy}: ${oneLine(view.supportPolicy)}`]),
    ]);
  }
  return blocks.map((lines) => lines.join("\n")).join("\n\n");
}
