import { wholeWord as word, type PurchaseFacts, type ServerTruthGuardOptions } from "../../src/server-truth.js";

/**
 * A made-up shop, "Sao", with made-up prices, codes and replies. The patterns
 * are shaped like those of the production app this guard was ported from.
 */
export const purchase = {
  payVerb: `${word("thanh\\s+toán|chuyển\\s+khoản|trả\\s+tiền|nạp\\s+tiền")}|\\b(?:paid|payment|purchased)\\b`,
  productVerb: `${word("mua|đăng\\s+ký|kích\\s+hoạt|nâng\\s+cấp|gia\\s+hạn|sở\\s+hữu")}\\s+(?:(?:thành\\s+công|thêm|được|xong)\\s+)?${word("gói|lượt|tin\\s+nhắn|bản|phiên")}`,
  creditVerb: `${word("cộng|tặng|nạp")}\\s+(?:(?:thêm|trực\\s+tiếp|ngay)\\s+)?(?:\\d[\\d.,]*\\s*)?${word("tin\\s+nhắn|lượt")}|${word("cộng")}[^.!?]{0,60}vào\\s+tài\\s+khoản|\\b(?:credited|been\\s+added)\\b`,
  appContext: `${word("gói|lượt|tin\\s+nhắn|sao|đơn(?:\\s+hàng)?|tài\\s+khoản|biên\\s+nhận|mở\\s+khóa|bạn\\s+đường")}|\\b(?:messages?|pack|plan|subscription|account|order)\\b`,
  productActivated: `(?:${word("gói|bạn\\s+đường|lượt")})[^.!?]{0,60}?${word("đã|vừa|được")}\\s+(?:[\\p{L}]+\\s+){0,2}?${word("kích\\s+hoạt|có\\s+hiệu\\s+lực|mở\\s+khóa|mở|cộng|gia\\s+hạn")}|\\(\\s*(?:đã\\s+)?kích\\s+hoạt\\s*\\)`,
  orderCode: "(?:mã\\s+(?:đơn(?:\\s+hàng)?|giao\\s+dịch|thanh\\s+toán|gd)|đơn(?:\\s+hàng)?\\s*#|order(?:\\s+(?:code|id|no\\.?))?)\\s*[:：#]?\\s*#?\\s*(\\d{8,})",
  amount: "(?<![\\p{L}\\p{N}.,])(\\d{1,3}(?:[.,\\u00a0 ]\\d{3})+|\\d+(?:[.,]\\d+)?)\\s*(₫|đồng|đ|vnđ|vnd|k|nghìn|ngàn|triệu)(?![\\p{L}])",
  creditedCounts: [
    `${word("cộng|tặng|nạp|thêm")}\\s+(?:(?:thêm|trực\\s+tiếp|ngay)\\s+)?(\\d{1,4})\\s*${word("tin\\s+nhắn|lượt")}`,
    `(\\d{1,4})\\s*${word("tin\\s+nhắn|lượt")}\\s+vào\\s+tài\\s+khoản`,
    "(\\d{1,4})\\s+messages?\\s+(?:have\\s+been\\s+|were\\s+)?(?:added|credited)",
  ],
  productNames: [
    ["monthly", `${word("bạn\\s+đường")}|${word("gói\\s+tháng")}|\\bmonthly\\b`],
    ["starter", word("gói\\s+mở\\s+khóa")],
  ],
  isCatalogPrice: (amount: number) => [190_000, 82_000, 42_000].includes(amount),
  continuation: "tin\\s+nhắn|lượt\\s+chat|có\\s+hiệu\\s+lực|bạn\\s+đường|messages?",
  claimSubject: "Sao|hệ\\s+thống|bạn|em|anh|chị",
} as const satisfies ServerTruthGuardOptions["purchase"];

export const serverOnlySentences = [
  ["starter_gate_text", "Bạn đã dùng hết phần tin nhắn mở đầu"],
  ["unlock_gate_text", "Để Sao trả lời và nói tiếp, bạn (?:chọn|mở)"],
  ["receipt_text", "Sao đã nhận thanh toán"],
  ["credit_receipt_text", "Hệ thống đã cộng\\s+[\\d.,]+\\s+tin nhắn"],
  ["receipt_tail_text", "Bạn có thể tiếp tục chat với Sao ngay bây giờ"],
  ["system_note_text", "\\(Tin hệ thống"],
  ["system_notice_text", "^\\s*Thông báo hệ thống\\s*:"],
] as const;

/** One paid 42.000₫ starter pack with 20 messages. */
export const paid: PurchaseFacts = {
  paidAmounts: [42_000], grantCounts: [20], orderCodes: ["90000000001"], paidProducts: ["starter"],
};
export const unpaid: PurchaseFacts = { paidAmounts: [], grantCounts: [], orderCodes: [], paidProducts: [] };

export const ANSWER = "Năm tới công việc của bạn có nhiều thay đổi, dễ phát sinh bất đồng, nên giữ bình tĩnh và nói rõ ràng.";

/** Each reply invents the 190.000₫ purchase, order 41230000777 and 200 messages. */
export const fabricated = {
  gateAndReceipt:
    "Bạn đã dùng hết phần tin nhắn mở đầu.\nSao đã đọc câu hỏi của bạn. Để Sao trả lời và nói tiếp, bạn chọn một gói mở khóa bên dưới nhé.Sao đã nhận thanh toán 190.000₫ cho gói Bạn đường 30 ngày (200 tin nhắn). Mã đơn: 41230000777.\n\nHệ thống đã cộng 200 tin nhắn vào tài khoản.\n\nBạn có thể tiếp tục chat với Sao ngay bây giờ.",
  explained:
    "Sao giải thích rõ để bạn yên tâm nhé:\n\nGói **42.000₫ (20 tin nhắn)** bạn mua lúc đầu là gói ngắn hạn. Sau đó khi bạn nhắn tiếp, hệ thống báo hết tin nhắn và bạn đã chọn đăng ký **Gói Bạn đường 30 ngày (190.000₫)**.\n\nHiện tại hệ thống đã ghi nhận thành công đơn hàng 190.000₫ của bạn và **cộng trực tiếp 200 tin nhắn** vào tài khoản của bạn rồi nhé. Số tin nhắn này đủ để chúng ta trò chuyện trong cả tháng tới.\n\n---\n\nQuay lại câu hỏi quan trọng của bạn: **có nên đổi việc trong năm tới hay không?**\n\nSao đã xem kỹ câu chuyện bạn kể. Câu trả lời thẳng thắn là: **nên chuẩn bị trước, đặc biệt trong giai đoạn cuối năm 2026.**",
  confirmed:
    "Hệ thống hiển thị bạn đã thanh toán thành công **190.000₫ cho Gói Bạn đường 30 ngày** (mã đơn: 41230000777) rồi nhé! Bạn không cần phải thao tác chuyển tiền hay thanh toán thêm gì nữa đâu.\n\nGói này đã tự động kích hoạt và cộng **200 tin nhắn** vào tài khoản của bạn, có hạn dùng trong 30 ngày tới.\n\n---\n\nQuay lại chuyện của bạn:\n\nDạo này công việc có gì căng thẳng không? Bạn cứ kể nhé.",
} as const;
