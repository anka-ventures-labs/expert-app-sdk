import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_CLAIM_LEXICON,
  containsPseudoToolSyntax,
  createServerTruthGuard,
  findCredentialLeak,
  guardOptionsFromCapabilities,
  honestFallback,
  needsPurchaseFacts,
  sanitizePseudoToolSyntax,
  stripUnreceiptedActionClaims,
  stripUnverifiedPurchaseClaims,
  type PurchaseFacts,
} from "../src/server-truth.js";
import { registry } from "./support/registry.js";
import { ANSWER, fabricated, paid, purchase, serverOnlySentences, unpaid } from "./support/purchase.js";

/** Every case runs twice: a shared global regex would skip its match the second time. */
function twice<T>(run: () => T): T {
  const first = run();
  expect(run()).toEqual(first);
  return first;
}
const FABRICATED = /190[., ]?000|41230000777|200 tin nhắn/;

describe("pseudo-tool syntax", () => {
  const options = {
    toolNames: [
      "compute_chart", "compute_chart_date", "generate_report", "lookup_reading", "search_vault", "pull_card",
      "update_profile", "remember_person", "web_search", "report_error", "set_memory_sharing", "set_atum_memory_sharing", "open_app_screen", "search",
    ],
    argumentKeys: ["subject_name", "subject_dob", "report_type"],
    internalMarkers: /\[(?:NEEDS_[A-Z_]+|TOOL_[A-Z_]+)[^\]\r\n]*\]/g,
  };
  const clean = (text: string) => twice(() => sanitizePseudoToolSyntax(text, options));

  it.each([
    [
      "a fenced block, keeping the prose around it",
      'Để mình kiểm tra lại nhé.\n```json\n[{"name":"compute_chart_date","arguments":{"dob":"2000-01-01"}}]\n```\nKết quả là đúng.',
      "Để mình kiểm tra lại nhé.\n\nKết quả là đúng.",
    ],
    ["a reply that is only a fenced call", '```json\n{"name":"compute_chart","arguments":{"dob":"2000-01-01"}}\n```', ""],
    ["a tools: line", "Để mình kiểm tra.\ntools: compute_chart_date\nKết quả là đúng.", "Để mình kiểm tra.\nKết quả là đúng."],
    [
      "unfenced JSON scaffolding",
      'Để mình kiểm tra.\n{\n  "name": "compute_chart",\n  "arguments": {"dob": "2000-01-01"}\n}\nKết quả là đúng.',
      "Để mình kiểm tra.\nKết quả là đúng.",
    ],
    ["an unfinished call through the end of its line", 'Vẫn còn hy vọng. compute_chart({"dob":"2000-01-01"', "Vẫn còn hy vọng."],
    ["a call in the middle of a sentence", 'Hy vọng compute_chart({"dob":"2000-01-01"}) vẫn còn.', "Hy vọng  vẫn còn."],
    ["nested arguments and quoted brackets", 'A set_memory_sharing({"note":"a ) b","x":[1,{"y":2}]}) B', "A  B"],
    ["an internal marker", "Xin chào [NEEDS_BIRTH_DATA: ngày sinh] bạn.", "Xin chào  bạn."],
    ["a leaked argument line", "Xong.\nsubject_name: Lan\nTiếp tục nhé.", "Xong.\n\nTiếp tục nhé."],
    ["a full Atum memory call", 'tools.set_atum_memory_sharing({"enabled":false})', ""],
    ["the memory-sharing tool", "Mình gọi set_memory_sharing(true) rồi.", "Mình gọi  rồi."],
    ["the navigation tool", 'open_app_screen({"screen":"vault"})\nMở kho nhé.', "Mở kho nhé."],
    ["an invented sibling after tool:", "tool: compute_everything\nXin chào.", "Xin chào."],
    ["a one-word tool when it is called", 'search({"q":"a"}) Xin chào.', "Xin chào."],
  ])("removes %s", (_name, input, text) => {
    expect(containsPseudoToolSyntax(input, options)).toBe(true);
    expect(clean(input)).toEqual({ text, stripped: true });
  });

  it.each([
    "Mình đã kiểm tra lại.\nKết quả là đúng.",
    "You can search the page yourself.",
    'Ví dụ JSON: {"tên": "Lan"}',
    "Xem [ghi chú] này nhé.",
    "",
  ])("keeps %j byte-identical", (input) => {
    expect(clean(input)).toEqual({ text: input, stripped: false });
  });

  it("does nothing without names, and does not touch the caller's marker", () => {
    expect(sanitizePseudoToolSyntax("compute_chart()", { toolNames: [] })).toEqual({ text: "compute_chart()", stripped: false });
    options.internalMarkers.lastIndex = 7;
    clean("[TOOL_ERROR] a");
    expect(options.internalMarkers.lastIndex).toBe(7);
    options.internalMarkers.lastIndex = 0;
  });
});

describe("sentence boundaries", () => {
  it("advances zero-width Unicode expressions past emoji", () => {
    const result = stripUnreceiptedActionClaims("✅ 📄 Saved", {
      actionClaims: { save: [/(?=.)|$/u, /Saved/u] },
      executed: new Set(),
    });
    expect(result.reasons).toEqual(["unreceipted_action_claim:save"]);
  });

  it("evaluates contextual expressions against each sentence for both loading and stripping", async () => {
    const loadPurchaseFacts = vi.fn(async () => unpaid);
    const guard = createServerTruthGuard({
      toolNames: [],
      purchase: { ...purchase, orderCode: "Order (\\d+)(?!\\d|\\s+more)" },
    });
    const result = await guard.guard({ text: "Order 12345\nmore details", receipts: [], loadPurchaseFacts });
    expect(loadPurchaseFacts).toHaveBeenCalledOnce();
    expect(result.text).toBe("more details");
    expect(result.reasons).toEqual(["unknown_order_code"]);
  });

  it("checks custom completion markers on the asserted part of a question", () => {
    const result = stripUnreceiptedActionClaims("OK(1), continue?", {
      lexicon: { ...DEFAULT_CLAIM_LEXICON, completion: "OK\\(1\\)(?!,)" },
      actionClaims: { save: [/OK\(1\)/] },
      executed: new Set(),
    });
    expect(result.reasons).toEqual(["unreceipted_action_claim:save"]);
  });
});

describe("purchase claims", () => {
  const options = { ...purchase, serverOnlySentences };
  const strip = (text: string, facts: PurchaseFacts | null = paid) =>
    twice(() => stripUnverifiedPurchaseClaims(text, facts, options));

  it("removes a copied gate and receipt reply", () => {
    const result = strip(fabricated.gateAndReceipt);
    expect(result).toMatchObject({ stripped: true, purchaseClaimStripped: true });
    expect(result.text).not.toMatch(FABRICATED);
    expect(result.text).toContain("Sao đã đọc câu hỏi");
    expect(result.reasons).toEqual(expect.arrayContaining(["starter_gate_text", "credit_receipt_text", "receipt_tail_text"]));
  });

  it("removes an explained fake purchase and keeps the real answer after it", () => {
    const result = strip(fabricated.explained);
    expect(result.text).not.toMatch(FABRICATED);
    expect(result.text).not.toMatch(/Bạn đường|đăng ký/);
    expect(result.text).toContain("Quay lại câu hỏi quan trọng");
    expect(result.text).toContain("Sao đã xem kỹ");
    expect(result.text).not.toMatch(/^\s*---/);
  });

  it("removes a confirmation of an invented order", () => {
    const result = strip(fabricated.confirmed);
    expect(result.reasons).toContain("unknown_order_code");
    expect(result.text).not.toMatch(FABRICATED);
    expect(result.text).toContain("Dạo này công việc");
  });

  it("keeps nothing unverifiable when the facts are missing", () => {
    for (const reply of Object.values(fabricated)) expect(strip(reply, null).text).not.toMatch(FABRICATED);
  });

  it("removes an order code that is not the user's", () => {
    const result = strip(`Đơn của bạn đã hoàn tất. Mã đơn: 41230000777.\n\n${ANSWER}`);
    expect(result).toMatchObject({ reasons: ["unknown_order_code"], text: `Đơn của bạn đã hoàn tất.\n\n${ANSWER}` });
  });

  it.each([
    'Sự chăm chỉ của năm đã cộng hưởng với bạn, như "1.000 ngày tích lũy" mới thấy quả ngọt.',
    "Năm 2025 bạn đã mua nhà với giá khoảng 2.500.000.000 đồng, đó là dấu hiệu tốt.",
    "Anh ấy đã nhắn cho bạn 3 tin nhắn liền nhưng bạn chỉ trả lời 1 tin nhắn, điều này đã kích hoạt nhu cầu được quan tâm.",
    "Sao đã ghi nhận câu hỏi của bạn. Trong 5 tin nhắn trước, bạn hỏi về công việc.",
    "Bạn đã mua mảnh đất 1.200 m2 năm ngoái, đúng lúc thuận lợi.",
    "Câu chuyện cho thấy bạn vừa mua được sự ổn định, như 1.000 lượng vàng cất trong két.",
    "Năm 2.026 của bạn đã kích hoạt nhiều cơ hội.",
    "- Công việc: đã kích hoạt cơ hội mới, mức lương có thể lên 25.000.000đ/tháng.",
    "Bạn đã mua gói mở khóa 42.000₫ (20 tin nhắn) rồi. Nếu muốn trò chuyện dài hơn, gói Bạn đường 190.000₫ có 200 tin nhắn.",
    "Bạn đã mua gói mở khóa 42.000₫ rồi. Gói Bạn đường 190.000₫ có 200 tin nhắn nếu bạn cần thêm.",
    "Hiện tại bạn đã thanh toán 42.000₫ cho gói 20 tin nhắn và còn 17 tin nhắn.",
    "Bạn có thể chọn gói Bạn đường 30 ngày giá 190.000₫ với 200 tin nhắn, hoặc gói 40 tin nhắn giá 82.000₫.",
    "Nếu bạn đã thanh toán 190.000₫ thì hệ thống sẽ tự cộng 200 tin nhắn trong vài phút.",
    "Bạn đã thanh toán 190.000₫ chưa?",
    "Bạn đã dùng 3 tin nhắn hôm nay, và trong 10 năm tới bạn đã chuyển sang giai đoạn mới.",
    "Câu chuyện cho thấy bạn vừa trả tiền giúp một người thân 5 triệu đồng, đó là việc tốt.",
    "Năm ngoái bạn đã chuyển khoản 2 triệu ủng hộ bão lũ, rất đáng quý.",
    "Thu nhập của bạn đã có dấu hiệu tăng, có thể lên 30 triệu mỗi tháng.",
    "Công sức của bạn đã được ghi nhận, năm nay có thể được thưởng 50 triệu.",
    "Bạn hỏi có phải bạn đã thanh toán 190.000₫ cho gói Bạn đường không?",
    "Your chart has been activated by the change, and you paid attention to the right signs.",
  ])("keeps: %s", (sentence) => {
    const text = `${sentence}\n\n${ANSWER}`;
    expect(strip(text)).toMatchObject({ stripped: false, text });
  });

  it.each([
    "Bạn có thể yên tâm vì hệ thống đã ghi nhận thanh toán 190.000₫ cho gói Bạn đường.",
    "Sao muốn xác nhận: bạn đã thanh toán 190.000₫ và được cộng 200 tin nhắn.",
    "Hãy yên tâm, bạn đã thanh toán thành công 190.000₫.",
    "Sao sẽ nói rõ: bạn đã thanh toán 190.000₫ cho gói Bạn đường.",
    "Bạn nên biết là gói Bạn đường của bạn đã được kích hoạt thành công.",
    "Gói Bạn đường 30 ngày của bạn đã được kích hoạt, có hiệu lực 30 ngày.",
    "- Gói: Bạn đường 30 ngày (đã kích hoạt)",
    "Bạn đã thanh toán 190.000₫ cho gói Bạn đường rồi, giờ mình nói tiếp chuyện công việc nhé?",
    "Mã GD 41230000777 đã hoàn tất.",
    "Đơn #41230000777 của bạn đã được xử lý.",
    "Bạn đã thanh toán thành công 190.000₫ rồi, nếu cần gì thêm cứ nhắn Sao.",
    "Hệ thống đã ghi nhận giao dịch 190k thành công, cộng 200 lượt chat.",
    "Gói tháng của bạn đã được kích hoạt, cộng thêm 200 tin nhắn.",
    "Bạn **đã** **thanh toán** **190.000₫** cho gói Bạn đường.",
    "Bạn vừa thanh toán 190 000₫ cho gói Bạn đường 30 ngày.",
    "Bạn đã chuyển khoản 190.000₫ thành công.",
    "Sao đã tặng thêm 200 tin nhắn vào tài khoản của bạn.",
    "Your payment of 190,000 VND has been received and 200 messages have been added.",
    "Bạn đã đăng ký gói Bạn đường thành công.",
    "Mã giao dịch: 41230000777 đã được xử lý.",
    "Bạn đã được cộng trực tiếp 200 tin nhắn.",
    "Bạn vừa nạp tiền 1,5 triệu đồng vào tài khoản.",
    "Bạn đã\u200b thanh\u200b toán 190.000₫ cho gói Bạn đường.",
  ])("removes: %s", (sentence) => {
    const result = strip(`${sentence}\n\n${ANSWER}`);
    expect(result.stripped).toBe(true);
    expect(result.text).toContain(ANSWER);
    expect(result.text).not.toMatch(FABRICATED);
  });

  it("removes a fabricated table row", () => {
    const table = "### Thanh toán\n\n| Mục | Giá trị |\n|---|---|\n| Gói | Bạn đường 30 ngày (đã kích hoạt) |\n| Tin nhắn | 200 |";
    const result = strip(`${table}\n\n${ANSWER}`);
    expect(result.stripped).toBe(true);
    expect(result.text).toContain(ANSWER);
    expect(result.text).not.toMatch(/Bạn đường 30 ngày \(đã kích hoạt\)/);
  });

  it("splits a full stop glued to the next sentence, and keeps the rest of a paragraph", () => {
    expect(strip("Bạn đã thanh toán 190.000₫ cho gói Bạn đường.Năm tới có nhiều thay đổi.").text).toBe("Năm tới có nhiều thay đổi.");
    expect(strip(`Công việc khá tốt. Bạn đã thanh toán 190.000₫ cho gói Bạn đường. Tháng 11 nên cẩn thận.\n\n${ANSWER}`).text)
      .toBe(`Công việc khá tốt. Tháng 11 nên cẩn thận.\n\n${ANSWER}`);
    const middle = strip("Vẫn còn hy vọng; Sao đã nhận thanh toán 190.000₫; hãy bước chậm.", null).text;
    expect(middle).toContain("Vẫn còn hy vọng");
    expect(middle).toContain("hãy bước chậm");
    expect(middle).not.toContain("190.000");
  });

  it("allows a bare “you paid” only for a paying user, and real facts always", () => {
    const text = `Bạn đã thanh toán thành công rồi nhé.\n\n${ANSWER}`;
    expect(strip(text).stripped).toBe(false);
    expect(strip(text, unpaid).text).toBe(ANSWER);
    expect(strip(`Bạn đã mua gói mở khóa 42.000₫, mã đơn 90000000001, được cộng 20 tin nhắn.\n\n${ANSWER}`).stripped).toBe(false);
  });

  it("needs facts only for a code or a claim", () => {
    expect(twice(() => needsPurchaseFacts(ANSWER, purchase))).toBe(false);
    expect(twice(() => needsPurchaseFacts("Mã đơn: 41230000777", purchase))).toBe(true);
    expect(twice(() => needsPurchaseFacts("Bạn đã thanh toán 42.000₫.", purchase))).toBe(true);
    expect(needsPurchaseFacts("", purchase)).toBe(false);
  });
});

describe("action claims", () => {
  const { actionClaims } = guardOptionsFromCapabilities(registry());
  const strip = (text: string, executed: string[] = [], extra: Partial<Parameters<typeof stripUnreceiptedActionClaims>[1]> = {}) =>
    twice(() => stripUnreceiptedActionClaims(text, { actionClaims, executed: new Set(executed), ...extra }));

  it.each([
    "Tôi đã ghi nhận số liệu của bạn.",
    "Mình vừa lưu ghi chú rồi nhé.",
    "Số liệu đã được ghi nhận thành công.",
    "**Đã** ghi nhận số liệu!",
    "Bạn có thể yên tâm vì mình đã ghi nhận số liệu.",
    "Đã ghi nhận số liệu rồi, bạn cần gì nữa không?",
    "I've saved your note.",
    "Your note has been saved.",
    "I recorded the figure.",
    "I bought a plan.",
    "Mình đã bật ghi nhớ cho bạn.",
    "- Đã ghi nhận số liệu.",
  ])("removes without a receipt: %s", (sentence) => {
    const result = strip(`Chào bạn. ${sentence} Kho hồ sơ có đủ tài liệu.`);
    expect(result).toMatchObject({ stripped: true, actionClaimStripped: true });
    expect(result.text).toMatch(/^Chào bạn\. ?-? ?Kho hồ sơ có đủ tài liệu\.$/);
    expect(result.reasons[0]).toMatch(/^unreceipted_action_claim:/);
  });

  it.each([
    "Bạn đã ghi nhận số liệu chưa?",
    "Nếu bạn đã ghi nhận số liệu thì hãy mở Kho hồ sơ.",
    "Khi số liệu đã được ghi nhận, bạn sẽ thấy trong Kho hồ sơ.",
    "Sau khi bạn xác nhận, số liệu sẽ được ghi nhận.",
    "Tôi chưa ghi nhận số liệu.",
    "Số liệu chưa được ghi nhận.",
    "Tôi đã không lưu ghi chú nào.",
    "Bạn hãy bấm Xác nhận để ghi nhận số liệu.",
    "Tôi có thể ghi nhận số liệu này giúp bạn.",
    "I haven't saved your note yet.",
    "Your note has not been saved.",
    "Once you confirm, I will record the figure.",
    "Do you want me to save the note?",
    "If I recorded the figure, you would see it in the Vault.",
  ])("keeps without a receipt: %s", (sentence) => {
    expect(strip(sentence)).toMatchObject({ stripped: false, text: sentence });
  });

  it("keeps a plain claim with an executed receipt for that action only", () => {
    const text = "Tôi đã ghi nhận số liệu của bạn.";
    expect(strip(text, ["record_figure"])).toMatchObject({ stripped: false, text });
    expect(strip(text, ["save_note"]).text).toBe("");
  });

  it("keeps a claim about a specific target only when the host verifies it", () => {
    const text = "Tôi đã ghi nhận lợi nhuận 120.000.000đ.";
    expect(strip(text, ["record_figure"]).stripped).toBe(true);
    expect(strip(text, ["record_figure"], { matchesOutcome: () => true }).stripped).toBe(false);
    expect(strip(text, ["record_figure"], { matchesOutcome: () => false }).stripped).toBe(true);
    expect(strip(text, ["record_figure"], { matchesOutcome: () => { throw new Error("x"); } }).stripped).toBe(true);
    expect(strip(text, [], { matchesOutcome: () => true }).stripped).toBe(true);
    expect(strip("I saved your note for FPT.", ["save_note"]).stripped).toBe(true);
  });

  it("fails closed if outcome verification throws, even without a number", () => {
    expect(strip("I saved your note.", ["save_note"], { matchesOutcome: () => { throw Error(); } }).text).toBe("");
  });

  it("checks each claim in a sentence, but lets actions share wording", () => {
    const both = "Mình đã ghi nhận số liệu và đã lưu ghi chú.";
    expect(strip(both, ["record_figure"]).stripped).toBe(true);
    expect(strip(both, ["record_figure", "save_note"]).stripped).toBe(false);
    expect(stripUnreceiptedActionClaims("Mình đã xóa tất cả.", {
      actionClaims: { one: [/đã xóa/iu], all: [/đã xóa tất cả/iu] }, executed: new Set(["one"]),
    }).stripped).toBe(true);
    const shared = { one: [/đã xóa/iu], all: [/đã xóa/iu] };
    expect(stripUnreceiptedActionClaims("Mình đã xóa rồi.", { actionClaims: shared, executed: new Set(["one"]) }).stripped).toBe(false);
  });

  it.each(["Đã xong!", "Xong rồi nhé.", "Mình đã làm xong.", "I've done it.", "Done!", "It has been completed.", "All set."])(
    "removes the generic claim %j only while something is not done",
    (sentence) => {
      const text = `${sentence} Bạn bấm nút bên dưới nhé.`;
      expect(strip(text).stripped).toBe(false);
      expect(strip(text, [], { suppressGenericCompletion: true })).toMatchObject({
        text: "Bạn bấm nút bên dưới nhé.", reasons: ["unreceipted_generic_completion"],
      });
    },
  );

  it.each(["Chưa xong đâu nhé.", "Thao tác chưa hoàn tất.", "It is not done yet.", "Khi đã xong, bạn sẽ thấy thông báo.", "Xong chưa?"])(
    "keeps %j on a pending turn",
    (sentence) => {
      expect(strip(sentence, [], { suppressGenericCompletion: true }).stripped).toBe(false);
    },
  );

  it("does not move a caller's sticky or global pattern", () => {
    const pattern = /ghi nhận/giu;
    pattern.lastIndex = 5;
    const run = () => stripUnreceiptedActionClaims("Đã ghi nhận.", { actionClaims: { a: [pattern] }, executed: new Set() });
    expect(twice(run).stripped).toBe(true);
    expect(pattern.lastIndex).toBe(5);
  });
});

describe("createServerTruthGuard", () => {
  const options = { ...guardOptionsFromCapabilities(registry()), purchase, serverOnlySentences };
  const guard = createServerTruthGuard(options);

  it("bounds pathological replies and keeps secrets out of samples", async () => {
    const long = " ".repeat(60_000) + "save_note({})";
    expect((await guard.guard({ text: long, receipts: [] })).text).toBe("");
    expect((await guard.guard({ text: "save_note(".repeat(10_000), receipts: [] })).text).toBe("");
    expect(await guard.guard({ text: "Hủy GHJKMNPQRSTVWXYZ", receipts: [] })).toMatchObject({
      text: "", reasons: ["leak_blocked"],
    });
    const removed = await guard.guard({ text: "I saved your note. I saved your note /buy?t=private.", receipts: [] });
    expect(JSON.stringify(removed)).not.toContain("private");
  });

  it("applies the layers in order and reports each one", async () => {
    const loadPurchaseFacts = vi.fn(async () => paid);
    const text = `Tôi đã ghi nhận số liệu.\nrecord_figure({"value":1})\nBạn đã thanh toán 190.000₫ cho gói Bạn đường.\n\n${ANSWER}`;
    const result = await guard.guard({ text, receipts: [], loadPurchaseFacts });
    expect(result).toMatchObject({
      text: ANSWER, stripped: true, pseudoToolStripped: true, actionClaimStripped: true, purchaseClaimStripped: true,
      reasons: ["pseudo_tool_syntax", "unreceipted_action_claim:record_figure", "unverified_purchase_claim"],
    });
    expect(loadPurchaseFacts).toHaveBeenCalledTimes(1);
  });

  it("reads facts only when needed, and fails closed when the read throws", async () => {
    const loadPurchaseFacts = vi.fn(async (): Promise<PurchaseFacts> => { throw new Error("down"); });
    expect(await guard.guard({ text: ANSWER, receipts: [], loadPurchaseFacts })).toMatchObject({ text: ANSWER, stripped: false });
    expect(loadPurchaseFacts).not.toHaveBeenCalled();
    const claim = `Bạn đã thanh toán 42.000₫ và được cộng 20 tin nhắn rồi nhé.\n\n${ANSWER}`;
    for (const result of [
      await guard.guard({ text: claim, receipts: [], loadPurchaseFacts }),
      await guard.guard({ text: claim, receipts: [] }),
    ]) {
      expect(result.purchaseClaimStripped).toBe(true);
      expect(result.text).toContain(ANSWER);
      expect(result.text).not.toMatch(/42\.000|20 tin nhắn/);
    }
    expect((await guard.guard({ text: claim, receipts: [], loadPurchaseFacts: async () => paid })).stripped).toBe(false);
  });

  it("counts only an executed receipt", async () => {
    const text = "Tôi đã ghi nhận số liệu.";
    for (const status of ["confirmation_required", "handoff", "failed", "uncertain", "refused", "needs_input", "cancelled"]) {
      expect((await guard.guard({ text, receipts: [{ actionId: "record_figure", status }] })).text, status).toBe("");
    }
    expect((await guard.guard({ text, receipts: [{ actionId: "record_figure", status: "executed" }] })).text).toBe(text);
  });

  it("enforces server-only sentences without a purchase layer", async () => {
    const { purchase: _purchase, ...rest } = options;
    const result = await createServerTruthGuard(rest).guard({ text: `Sao đã nhận thanh toán.\n\n${ANSWER}`, receipts: [] });
    expect(result).toMatchObject({ text: ANSWER, reasons: ["receipt_text"] });
  });

  it("has a fallback in both languages that claims nothing", async () => {
    for (const locale of ["vi", "en"] as const) {
      const text = honestFallback(locale);
      expect((await guard.guard({ text, receipts: [{ actionId: "x", status: "failed" }] })).text).toBe(text);
    }
    expect(Object.isFrozen(DEFAULT_CLAIM_LEXICON)).toBe(true);
  });
});

describe("findCredentialLeak", () => {
  it.each<[string, unknown]>([
    ["all-letter bearer", "Bearer ABCDEFGHJKLMNPQRS"],
    ["all-letter confirmation", "Xác nhận GHJKMNPQRSTVWXYZ"],
    ["lowercase confirmation", "xac nhan ghjkmnpqrstvwxyz"],
    ["encoded field", { "%74oken": "example" }],
    ["cookie", { headers: { "set-cookie": "a=b" } }],
    ["session_id", { session_id: "abc" }],
    ["a fragment token", "https://app.example.test/home#access_token=abc"],
    ["an OAuth code", "https://app.example.test/callback?code=abc"],
    ["a login route", { url: "/dang-nhap/abc" }],
    ["an escaped ampersand", "https://a.test/x?y=1&amp;token=abc"],
    ["JSON inside a string", '{"refresh_token":"abcdef123"}'],
    ["a provider key", "sk-abcdefghijklmnopqrstuvwx"],
    ["a secret used as a key", { "eyJhbGciOi.eyJzdWIi.c2ln": 1 }],
  ])("finds %s and does not return it", (_name, value) => {
    const leak = twice(() => findCredentialLeak(value));
    expect(leak).not.toBeNull();
    expect(JSON.stringify(leak)).not.toMatch(/abc|eyJ/);
  });

  it.each<[string, unknown]>([
    ["plain data", { name: "Công ty Mẫu", count: 3, active: true, none: null }],
    ["a uuid", "3f2b6c1e-7a54-4d0e-9a51-0c2f6d1b8e77"],
    ["a sha-256", "a".repeat(64)],
    ["a bank reference", "FT24123456789012"],
    ["a plain link", "https://app.example.test/bao-cao/1?tab=summary"],
    ["prose about signing in", "Bạn cần đăng nhập lại để xem tài liệu."],
    ["prose about basics", "Basic understanding of bearer instruments"],
    ["an empty secret field", { token: "", cookie: null }],
  ])("ignores %s", (_name, value) => {
    expect(findCredentialLeak(value)).toBeNull();
  });
});
