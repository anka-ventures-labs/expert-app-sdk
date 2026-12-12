export async function readBoundedBody(
  request: Request,
  maximum: number,
): Promise<Uint8Array | null> {
  const declaredLength = request.headers.get("content-length");
  if (/^\d+$/.test(declaredLength ?? "")) {
    const parsedLength = Number(declaredLength);
    if (!Number.isSafeInteger(parsedLength) || parsedLength > maximum) {
      return null;
    }
  }

  if (request.body === null) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;

  while (true) {
    const item = await reader.read();
    if (item.done) break;
    length += item.value.byteLength;
    if (length > maximum) {
      void reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(item.value);
  }

  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}
