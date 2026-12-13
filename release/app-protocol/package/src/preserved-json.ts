/**
 * Strict preserved-JSON scanner shared by signed wire verifiers (`atum.app-launch/1`,
 * `atum.app-launch/2`, `atum.app-lifecycle/1`, `atum.app-lifecycle/2`).
 *
 * Rejects UTF-8 BOMs, invalid UTF-8, duplicate object keys, non-integer numbers,
 * integers outside JS safe-integer range, and trailing data without NFC-normalizing
 * or reserializing the signed representation.
 */
export class JsonFrameScanner {
  private offset = 0;
  private readonly text: string;

  constructor(text: string) { this.text = text; }

  scan(): void {
    if (this.text.startsWith("\uFEFF")) throw new SyntaxError("UTF-8 BOM is forbidden");
    this.value();
    this.whitespace();
    if (this.offset !== this.text.length) throw new SyntaxError("trailing JSON data");
  }

  private whitespace(): void {
    while (/[\t\n\r ]/u.test(this.text[this.offset] ?? "")) this.offset += 1;
  }

  private value(): void {
    this.whitespace();
    const next = this.text[this.offset];
    if (next === "{") return this.object();
    if (next === "[") return this.array();
    if (next === '"') { this.string(); return; }
    const literal = /^(?:true|false|null)/u.exec(this.text.slice(this.offset));
    if (literal) { this.offset += literal[0].length; return; }
    const number = /^-?(?:0|[1-9]\d*)/u.exec(this.text.slice(this.offset));
    if (number) {
      this.offset += number[0].length;
      const following = this.text[this.offset];
      if (following === "." || following === "e" || following === "E" || /\d/u.test(following ?? "")) {
        throw new SyntaxError("numbers must be canonical decimal integers");
      }
      if (!Number.isSafeInteger(Number(number[0]))) throw new SyntaxError("integer exceeds interoperable range");
      return;
    }
    throw new SyntaxError(`invalid JSON value at byte ${this.offset}`);
  }

  private object(): void {
    this.offset += 1;
    this.whitespace();
    const keys = new Set<string>();
    if (this.text[this.offset] === "}") { this.offset += 1; return; }
    while (true) {
      this.whitespace();
      const key = this.string();
      if (keys.has(key)) throw new SyntaxError(`duplicate JSON key: ${key}`);
      keys.add(key);
      this.whitespace();
      if (this.text[this.offset] !== ":") throw new SyntaxError("object key missing colon");
      this.offset += 1;
      this.value();
      this.whitespace();
      if (this.text[this.offset] === "}") { this.offset += 1; return; }
      if (this.text[this.offset] !== ",") throw new SyntaxError("object member missing comma");
      this.offset += 1;
    }
  }

  private array(): void {
    this.offset += 1;
    this.whitespace();
    if (this.text[this.offset] === "]") { this.offset += 1; return; }
    while (true) {
      this.value();
      this.whitespace();
      if (this.text[this.offset] === "]") { this.offset += 1; return; }
      if (this.text[this.offset] !== ",") throw new SyntaxError("array value missing comma");
      this.offset += 1;
    }
  }

  private string(): string {
    const start = this.offset;
    if (this.text[this.offset] !== '"') throw new SyntaxError("object key must be a string");
    this.offset += 1;
    while (this.offset < this.text.length) {
      const character = this.text[this.offset]!;
      if (character === '"') {
        this.offset += 1;
        return JSON.parse(this.text.slice(start, this.offset)) as string;
      }
      if (character === "\\") {
        this.offset += 1;
        if (this.text[this.offset] === "u") this.offset += 4;
      }
      this.offset += 1;
    }
    throw new SyntaxError("unterminated JSON string");
  }
}

/**
 * Parse one strict JSON frame without rewriting its string bytes.
 *
 * Callers that authenticate opaque UTF-8 first can reject duplicate keys,
 * invalid UTF-8, non-integer numerics, BOMs, and trailing data without
 * NFC-normalizing or reserializing the signed representation.
 */
export function parsePreservedJsonFrame(bytes: string | Uint8Array): unknown {
  if (bytes instanceof Uint8Array && bytes.length >= 3
    && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    throw new SyntaxError("UTF-8 BOM is forbidden");
  }
  const text = typeof bytes === "string" ? bytes : new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  new JsonFrameScanner(text).scan();
  return JSON.parse(text) as unknown;
}
