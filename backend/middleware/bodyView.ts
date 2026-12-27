export const asBodyView = (buf: Buffer): Uint8Array<ArrayBuffer> =>
  buf.buffer instanceof ArrayBuffer
    ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength)
    : new Uint8Array(buf);
