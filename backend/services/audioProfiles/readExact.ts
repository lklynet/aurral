import { readSync } from "node:fs";

export function readExact(fd: number, buf: Buffer, len: number, offset: number) {
  let got = 0;
  while (got < len) {
    const n = readSync(fd, buf, got, len - got, offset + got);
    if (n <= 0) break;
    got += n;
  }
  return got;
}
