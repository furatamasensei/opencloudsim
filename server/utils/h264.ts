// Splits the raw H.264 Annex B byte stream from `idb video-stream` into access units
// that WebCodecs VideoDecoder can consume (one EncodedVideoChunk per frame).

export interface VideoAccessUnit {
  /** Annex B access unit: start codes + NAL units. */
  data: Uint8Array;
  /** True when the access unit contains an IDR slice (NAL type 5). */
  key: boolean;
  /** avc1.PPCCLL derived from the SPS in this access unit, when one is present. */
  codec: string | null;
}

function startCodeAt(buf: Buffer, index: number): boolean {
  return buf[index] === 0 && buf[index + 1] === 0 && buf[index + 2] === 1;
}

function findStartCode(buf: Buffer, from: number): number {
  for (let i = from; i + 2 < buf.length; i++) {
    if (startCodeAt(buf, i)) return i;
  }
  return -1;
}

function codecFromSps(nal: Buffer): string | null {
  // NAL layout after the 3-byte start code: [0]=0x00 [1]=0x00 [2]=0x01 [3]=header [4]=profile [5]=constraints [6]=level
  if (nal.length < 7) return null;
  const hex = [nal[4]!, nal[5]!, nal[6]!].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `avc1.${hex}`;
}

export class H264AnnexBParser {
  private buffer: Buffer = Buffer.alloc(0);
  private current: Buffer[] = [];
  private hasVcl = false;
  private key = false;

  constructor(private readonly onAccessUnit: (unit: VideoAccessUnit) => void) {}

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    this.drain();
  }

  /** Processes the last buffered NAL and emits any pending access unit (call when the stream ends). */
  flush(): void {
    if (this.buffer.length > 0) {
      const first = findStartCode(this.buffer, 0);
      if (first !== -1) {
        const nal = Buffer.from(this.buffer.subarray(first));
        this.buffer = Buffer.alloc(0);
        this.handleNal(nal);
      } else {
        this.buffer = Buffer.alloc(0);
      }
    }
    if (this.hasVcl) this.emit();
  }

  private drain(): void {
    for (;;) {
      const first = findStartCode(this.buffer, 0);
      if (first === -1) {
        // Keep the last 2 bytes in case a start code is split across chunks.
        if (this.buffer.length > 2) this.buffer = this.buffer.subarray(this.buffer.length - 2);
        return;
      }
      if (first > 0) this.buffer = this.buffer.subarray(first);
      const next = findStartCode(this.buffer, 3);
      if (next === -1) return;
      const nal = Buffer.from(this.buffer.subarray(0, next));
      this.buffer = this.buffer.subarray(next);
      this.handleNal(nal);
    }
  }

  private handleNal(nal: Buffer): void {
    if (nal.length < 4) return;
    const type = nal[3]! & 0x1f;
    const isVcl = type >= 1 && type <= 5;
    if (isVcl) {
      // first_mb_in_slice == 0 (first ue(v) bit is 1) starts a new picture; other slices continue it.
      const startsPicture = nal.length < 5 || (nal[4]! & 0x80) !== 0;
      if (this.hasVcl && startsPicture) this.emit();
      this.current.push(nal);
      this.hasVcl = true;
      if (type === 5) this.key = true;
      return;
    }
    // Parameter sets, SEI and AUD after a slice belong to the next access unit.
    if (this.hasVcl) this.emit();
    this.current.push(nal);
  }

  private emit(): void {
    if (!this.hasVcl || this.current.length === 0) {
      this.current = [];
      this.hasVcl = false;
      this.key = false;
      return;
    }
    let codec: string | null = null;
    for (const nal of this.current) {
      if ((nal[3]! & 0x1f) === 7) {
        codec = codecFromSps(nal);
        if (codec) break;
      }
    }
    const data = new Uint8Array(Buffer.concat(this.current));
    const key = this.key;
    this.current = [];
    this.hasVcl = false;
    this.key = false;
    this.onAccessUnit({ data, key, codec });
  }
}
