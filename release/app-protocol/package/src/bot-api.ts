import { AppLaunchV2WireSchema, BotApiLaunchRedeemSchema, BotApiLinkCompletionSchema, BotApiLinkReceiptSchema } from "./app-launch-wire.js";
import {
  BotApiAllowedUpdatesSchema,
  BotApiCapabilitiesResultSchema,
  BotApiChipIdSchema,
  BotApiChipRefreshReasonSchema,
  BotApiChipInstanceIdSchema,
  BotApiSetChatChipsRequestSchema,
  BotApiSetChatChipsResultSchema,
} from "./bot-api-chips.js";
import {
  BotApiAtumSendMessageSchema,
  BotApiAtumSendPhotoSchema,
  BotApiRichInlineKeyboardMarkupSchema,
  BotApiRichKeyboardButtonSchema,
} from "./bot-api-rich.js";
import { z } from "zod";
import { utf16Max } from "./utf16.js";

/**
 * `atum.bot-api/1.1` app-facing wire: method requests and responses,
 * `Update` and webhook payloads, the error envelope and the idempotency key.
 * Moved unchanged from the private `@atum/protocol` `bot-api.ts`. Platform
 * internals (ingress, webhook and outbound leases, credentials, media, rate
 * limits, admin RPCs, Matrix event content) stay private.
 */
export const BOT_API_VERSION = "atum.bot-api/1.1" as const;
export const BOT_API_MAX_SAFE_ID = Number.MAX_SAFE_INTEGER;
export const BOT_API_PAIRWISE_ID_MAX = 2 ** 52 - 1;
export const BOT_API_IMAGE_MAX_BYTES = 10 * 1024 * 1024;
export const BOT_API_IMAGE_MAX_PIXELS = 40_000_000;
const uuid = z.string().uuid();
const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const personId = z.number().int().positive().max(BOT_API_PAIRWISE_ID_MAX);
const groupId = z.number().int().min(-BOT_API_PAIRWISE_ID_MAX).max(-1);
const unix = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const validUnicode = (v: string): boolean => { for (let i=0;i<v.length;i+=1) { const n=v.charCodeAt(i); if(n>=0xd800&&n<=0xdbff){const x=v.charCodeAt(++i);if(!(x>=0xdc00&&x<=0xdfff))return false;}else if(n>=0xdc00&&n<=0xdfff)return false;} return true; };
const text = z.string().min(1).check(utf16Max(4096)).refine(validUnicode), caption = z.string().min(1).check(utf16Max(1024)).refine(validUnicode);
const networkUrl = z.string().url().refine(v=>{const u=new URL(v);return u.protocol==="https:"&&!u.port&&!u.username&&!u.password&&!u.hash;});

export const BotApiParseModeSchema = z.enum(["Markdown","MarkdownV2","HTML"]);
export const BotApiUserSchema = z.strictObject({id:personId,is_bot:z.boolean(),first_name:z.string().min(1).check(utf16Max(128)),last_name:z.string().min(1).check(utf16Max(128)).optional(),username:z.string().regex(/^[A-Za-z][A-Za-z0-9_]{15,63}$/).optional(),language_code:z.string().regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/).optional()});
export const BotApiPrivateChatSchema = z.strictObject({id:personId,type:z.literal("private"),first_name:z.string().min(1).check(utf16Max(128)),username:z.string().regex(/^[A-Za-z][A-Za-z0-9_]{15,63}$/).optional()});
export const BotApiGroupChatSchema = z.strictObject({id:groupId,type:z.literal("group"),title:z.string().min(1).check(utf16Max(255)).optional()});
export const BotApiChatSchema = z.discriminatedUnion("type",[BotApiPrivateChatSchema,BotApiGroupChatSchema]);
export const BotApiPhotoSizeSchema = z.strictObject({file_id:z.string().regex(/^file_[A-Za-z0-9_-]{16,192}$/),file_unique_id:z.string().regex(/^fu_[A-Za-z0-9_-]{16,192}$/),width:z.number().int().positive().max(65535),height:z.number().int().positive().max(65535),file_size:z.number().int().positive().max(BOT_API_IMAGE_MAX_BYTES).optional()}).refine(v=>v.width*v.height<=BOT_API_IMAGE_MAX_PIXELS);
export const BotApiInlineKeyboardButtonSchema = BotApiRichKeyboardButtonSchema;
export const BotApiInlineKeyboardMarkupSchema = BotApiRichInlineKeyboardMarkupSchema;
const messageBody = z.strictObject({message_id:positive,date:unix,chat:BotApiChatSchema,from:BotApiUserSchema,text:text.optional(),photo:z.array(BotApiPhotoSizeSchema).min(1).max(4).optional(),caption:caption.optional()});
const messageShape=(m:z.infer<typeof messageBody>,c:z.RefinementCtx)=>{if((m.text===undefined)===(m.photo===undefined))c.addIssue({code:"custom",message:"exactly one content kind"});if(m.caption!==undefined&&!m.photo)c.addIssue({code:"custom",message:"caption requires photo"});if(m.chat.type==="private"&&!m.from.is_bot&&m.chat.id!==m.from.id)c.addIssue({code:"custom",message:"private ids differ"});};
export const BotApiReplyMessageSchema=messageBody.superRefine(messageShape);
export const BotApiMessageSchema=messageBody.extend({reply_to_message:BotApiReplyMessageSchema.optional()}).superRefine(messageShape);
export const BotApiChipDismissSchema=z.strictObject({chat:BotApiPrivateChatSchema,from:BotApiUserSchema,date:unix,chip_id:BotApiChipIdSchema,instance_id:BotApiChipInstanceIdSchema,revision:positive}).refine(v=>!v.from.is_bot&&v.chat.id===v.from.id,{message:"private chip_dismiss ids differ"});
export const BotApiMessageUpdateSchema=z.strictObject({update_id:positive,message:BotApiMessageSchema});
export const BotApiChipDismissUpdateSchema=z.strictObject({update_id:positive,chip_dismiss:BotApiChipDismissSchema});
export const BotApiChipRefreshSchema = z.strictObject({
  chat: BotApiPrivateChatSchema.pick({ id: true, type: true, first_name: true }),
  from: BotApiUserSchema.pick({ id: true, is_bot: true, first_name: true }),
  date: unix, reason: BotApiChipRefreshReasonSchema, revision: unix,
}).refine(v => !v.from.is_bot && v.chat.id === v.from.id && (v.reason === "never_set") === (v.revision === 0));
export const BotApiChipRefreshUpdateSchema = z.strictObject({ update_id: positive, chip_refresh: BotApiChipRefreshSchema });
export const BotApiUpdateSchema=z.union([BotApiMessageUpdateSchema,BotApiChipDismissUpdateSchema,BotApiChipRefreshUpdateSchema]);
export const BotApiFileSchema=z.strictObject({file_id:z.string().regex(/^file_[A-Za-z0-9_-]{16,192}$/),file_unique_id:z.string().regex(/^fu_[A-Za-z0-9_-]{16,192}$/),file_size:z.number().int().positive().max(BOT_API_IMAGE_MAX_BYTES),file_path:z.string().regex(/^media\/[A-Za-z0-9/_.-]{1,384}$/)});
export const BotApiWebhookInfoSchema=z.strictObject({url:z.union([z.literal(""),networkUrl]),has_custom_certificate:z.literal(false),pending_update_count:z.number().int().nonnegative().max(10000),last_error_date:unix.optional(),last_error_message:z.string().min(1).check(utf16Max(512)).optional(),allowed_updates:BotApiAllowedUpdatesSchema,max_connections:z.number().int().min(1).max(8).optional(),ip_address:z.string().optional()});
export const BotApiResponseParametersSchema = z.strictObject({
  retry_after: z.number().int().positive().max(86400).optional(),
  current_revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  current_binding_revision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  current_revision_source: z.enum(["set", "dismiss"]).optional(),
}).refine(v => v.retry_after !== undefined || v.current_revision !== undefined || v.current_binding_revision !== undefined,
  { message: "at least one parameter required" })
  .refine(v => v.current_revision_source === undefined || ((v.current_revision ?? 0) > 0 && v.current_binding_revision !== undefined),
    { message: "revision source requires a positive revision and current binding" });
export const BotApiErrorSchema=z.strictObject({ok:z.literal(false),error_code:z.number().int().min(400).max(599),description:z.string().min(1).check(utf16Max(512)),parameters:BotApiResponseParametersSchema.optional()});
export const botApiSuccessSchema=<T extends z.ZodType>(result:T)=>z.strictObject({ok:z.literal(true),result});
export const BotApiBooleanResponseSchema=botApiSuccessSchema(z.boolean()), BotApiUserResponseSchema=botApiSuccessSchema(BotApiUserSchema), BotApiMessageResponseSchema=botApiSuccessSchema(BotApiMessageSchema), BotApiFileResponseSchema=botApiSuccessSchema(BotApiFileSchema), BotApiWebhookInfoResponseSchema=botApiSuccessSchema(BotApiWebhookInfoSchema), BotApiSetChatChipsResponseSchema=botApiSuccessSchema(BotApiSetChatChipsResultSchema), BotApiCapabilitiesResponseSchema=botApiSuccessSchema(BotApiCapabilitiesResultSchema);

const decimalChat=z.string().regex(/^-?[1-9][0-9]{0,15}$/).transform((v,c)=>{const n=Number(v);if(!Number.isSafeInteger(n)||Math.abs(n)>BOT_API_PAIRWISE_ID_MAX){c.addIssue({code:"custom",message:"chat range"});return z.NEVER;}return n;});
export const BotApiChatIdSchema=z.union([personId,groupId,decimalChat]);
const benign={disable_notification:z.boolean().optional(),protect_content:z.boolean().optional(),allow_sending_without_reply:z.boolean().optional(),link_preview_options:z.unknown().optional()};
export const BotApiSendMessageRequestSchema=z.strictObject({chat_id:BotApiChatIdSchema,text,parse_mode:BotApiParseModeSchema.optional(),reply_to_message_id:positive.optional(),disable_web_page_preview:z.boolean().optional(),reply_markup:BotApiInlineKeyboardMarkupSchema.optional(),atum:BotApiAtumSendMessageSchema.optional(),...benign});
export const BotApiSendPhotoRequestSchema=z.strictObject({chat_id:BotApiChatIdSchema,photo:networkUrl,caption:caption.optional(),parse_mode:BotApiParseModeSchema.optional(),reply_to_message_id:positive.optional(),reply_markup:BotApiInlineKeyboardMarkupSchema.optional(),atum:BotApiAtumSendPhotoSchema.optional(),...benign});
export const BotApiSendChatActionRequestSchema=z.strictObject({chat_id:BotApiChatIdSchema,action:z.literal("typing")});
export const BotApiGetFileRequestSchema=z.strictObject({file_id:z.string().regex(/^file_[A-Za-z0-9_-]{16,192}$/)});
export const BotApiSetWebhookRequestSchema=z.strictObject({url:z.union([z.literal(""),networkUrl]),secret_token:z.string().regex(/^[A-Za-z0-9_-]{1,256}$/).optional(),allowed_updates:BotApiAllowedUpdatesSchema.default(["message"]),drop_pending_updates:z.boolean().optional(),max_connections:z.number().int().min(1).max(8).default(8)}).refine(v=>v.url===""||v.secret_token!==undefined,{path:["secret_token"]});
export const BotApiDeleteWebhookRequestSchema=z.strictObject({drop_pending_updates:z.boolean().optional()}), BotApiEmptyRequestSchema=z.strictObject({});
export const BOT_API_SUPPORTED_METHODS=["getMe","setWebhook","deleteWebhook","getWebhookInfo","sendMessage","sendPhoto","getFile","sendChatAction"] as const;
export const BotApiSupportedMethodSchema=z.enum([...BOT_API_SUPPORTED_METHODS,"redeemLaunch","getLinkAttempt","completeLink","reportBinding","authorizeLaunch","setChatChips","getCapabilities"]); export type BotApiSupportedMethod=z.infer<typeof BotApiSupportedMethodSchema>;
export const BotApiReportBindingRequestSchema = z.strictObject({
  user_id: personId, state: z.enum(["linked", "unlinked"]),
  report_id: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/), report_seq: positive,
});
export const BotApiReportBindingResultSchema = z.strictObject({
  applied: z.boolean(), stale: z.boolean(), duplicate: z.boolean(),
  binding_revision: unix, linked: z.boolean(), link_confirmed: z.boolean(),
}).refine(v => [v.applied, v.stale, v.duplicate].filter(Boolean).length === 1 && (!v.link_confirmed || v.linked));
const panelRequests = { reportBinding: BotApiReportBindingRequestSchema, redeemLaunch: BotApiLaunchRedeemSchema, completeLink: BotApiLinkCompletionSchema,
 getLinkAttempt: z.strictObject({ user_id: personId }), authorizeLaunch: z.strictObject({ launch_id: uuid }) };
const panelResponses = { reportBinding: botApiSuccessSchema(BotApiReportBindingResultSchema), redeemLaunch: botApiSuccessSchema(z.discriminatedUnion("outcome", [
 z.strictObject({ outcome: z.literal("redeemed"), replay: z.boolean(), wire: AppLaunchV2WireSchema }),
 z.strictObject({ outcome: z.literal("invalid") })])), completeLink: botApiSuccessSchema(BotApiLinkReceiptSchema),
 getLinkAttempt: botApiSuccessSchema(z.strictObject({ attempt_id: uuid, app_version_id: uuid, user_id: personId, expected_revision: z.number().int().nonnegative() }).nullable()),
 authorizeLaunch: BotApiBooleanResponseSchema };
export const BotApiMethodRequestSchemas={...panelRequests,getMe:BotApiEmptyRequestSchema,getCapabilities:BotApiEmptyRequestSchema,setWebhook:BotApiSetWebhookRequestSchema,deleteWebhook:BotApiDeleteWebhookRequestSchema,getWebhookInfo:BotApiEmptyRequestSchema,sendMessage:BotApiSendMessageRequestSchema,sendPhoto:BotApiSendPhotoRequestSchema,getFile:BotApiGetFileRequestSchema,sendChatAction:BotApiSendChatActionRequestSchema,setChatChips:BotApiSetChatChipsRequestSchema} satisfies Record<BotApiSupportedMethod,z.ZodType>;
export const BotApiMethodResponseSchemas={...panelResponses,getMe:BotApiUserResponseSchema,getCapabilities:BotApiCapabilitiesResponseSchema,setWebhook:BotApiBooleanResponseSchema,deleteWebhook:BotApiBooleanResponseSchema,getWebhookInfo:BotApiWebhookInfoResponseSchema,sendMessage:BotApiMessageResponseSchema,sendPhoto:BotApiMessageResponseSchema,getFile:BotApiFileResponseSchema,sendChatAction:BotApiBooleanResponseSchema,setChatChips:BotApiSetChatChipsResponseSchema} satisfies Record<BotApiSupportedMethod,z.ZodType>;
export const BotApiIdempotencyKeySchema=z.string().regex(/^[A-Za-z0-9:_-]{1,128}$/);

export type BotApiParseMode=z.infer<typeof BotApiParseModeSchema>; export type BotApiUser=z.infer<typeof BotApiUserSchema>; export type BotApiChat=z.infer<typeof BotApiChatSchema>; export type BotApiMessage=z.infer<typeof BotApiMessageSchema>; export type BotApiUpdate=z.infer<typeof BotApiUpdateSchema>; export type BotApiFile=z.infer<typeof BotApiFileSchema>;
