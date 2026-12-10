// Bounded output capture: keeps the first half and the most recent half of a stream up to a byte cap.
// Providers print the session start first and the final envelope and usage last, so both ends matter.
import { StringDecoder } from "node:string_decoder";

const NEWLINE = 0x0a;

/** Bytes after the first partial line of a tail cut. */
function wholeLines(tail: Buffer): Buffer {
  const at = tail.indexOf(NEWLINE);
  if (at >= 0) return tail.subarray(at + 1);
  let start = 0;
  while (start < tail.length && ((tail[start] ?? 0) & 0xc0) === 0x80) start++;
  return tail.subarray(start);
}

export class Bounded {
  private readonly headCap: number;
  private readonly tailCap: number;
  private head: Buffer[] = [];
  private headSize = 0;
  private tail: Buffer[] = [];
  private tailSize = 0;
  private total = 0;

  constructor(cap: number) {
    this.headCap = Math.floor(cap / 2);
    this.tailCap = cap - this.headCap;
  }

  get truncated(): boolean {
    return this.total > this.headCap + this.tailCap;
  }

  add(chunk: Buffer): void {
    this.total += chunk.length;
    const room = Math.max(0, this.headCap - this.headSize);
    if (room > 0) {
      const kept = chunk.subarray(0, room);
      this.head.push(kept);
      this.headSize += kept.length;
    }
    this.pushTail(chunk.subarray(room));
  }

  private pushTail(rest: Buffer): void {
    if (rest.length === 0 || this.tailCap === 0) return;
    if (rest.length >= this.tailCap) {
      this.tail = [rest.subarray(rest.length - this.tailCap)];
      this.tailSize = this.tailCap;
      return;
    }
    this.tail.push(rest);
    this.tailSize += rest.length;
    while (this.tailSize > this.tailCap) {
      const first = this.tail[0];
      if (!first) break;
      const excess = this.tailSize - this.tailCap;
      if (first.length <= excess) {
        this.tail.shift();
        this.tailSize -= first.length;
      } else {
        this.tail[0] = first.subarray(excess);
        this.tailSize -= excess;
      }
    }
  }

  text(): string {
    if (!this.truncated) return new StringDecoder("utf8").write(Buffer.concat([...this.head, ...this.tail]));
    const head = new StringDecoder("utf8").write(Buffer.concat(this.head));
    const tail = wholeLines(Buffer.concat(this.tail));
    const omitted = this.total - Buffer.byteLength(head) - tail.length;
    const separator = head === "" || head.endsWith("\n") ? "" : "\n";
    return `${head}${separator}[ginkgo: ${omitted} bytes of output omitted]\n${new StringDecoder("utf8").write(tail)}`;
  }
}
