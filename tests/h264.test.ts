import { describe, expect, test } from 'bun:test';
import { H264AnnexBParser, type VideoAccessUnit } from '../server/utils/h264';

function nal(type: number, payload: number[]): Buffer {
  return Buffer.from([0, 0, 0, 1, 0x60 | type, ...payload]);
}

const SPS = nal(7, [0x42, 0x00, 0x1f, 0xaa, 0xbb]);
const PPS = nal(8, [0xce, 0x3c, 0x80]);
const IDR_FIRST_SLICE = nal(5, [0x88, 0x84, 0x21]);
const IDR_MORE_SLICES = nal(5, [0x1a, 0x84, 0x21]);
const SLICE_FIRST = nal(1, [0x9a, 0x01, 0x02]);
const SLICE_MORE = nal(1, [0x0a, 0x01, 0x02]);
const SEI = nal(6, [0x05, 0x01, 0xaa]);

function parseAll(chunks: Buffer[]): VideoAccessUnit[] {
  const units: VideoAccessUnit[] = [];
  const parser = new H264AnnexBParser((unit) => units.push(unit));
  for (const chunk of chunks) parser.push(chunk);
  parser.flush();
  return units;
}

function splitEvery(buffer: Buffer, size: number): Buffer[] {
  const chunks: Buffer[] = [];
  for (let i = 0; i < buffer.length; i += size) chunks.push(buffer.subarray(i, i + size));
  return chunks;
}

describe('H264AnnexBParser', () => {
  test('emits one access unit per frame, marks IDR keys, and derives the avc1 codec from SPS', () => {
    const stream = Buffer.concat([SPS, PPS, IDR_FIRST_SLICE, SLICE_FIRST, SPS, PPS, IDR_FIRST_SLICE]);
    for (const chunkSize of [1, 2, 5, stream.length]) {
      const units = parseAll(splitEvery(stream, chunkSize));
      expect(units).toHaveLength(3);
      expect(units[0]!.key).toBe(true);
      expect(units[0]!.codec).toBe('avc1.42001f');
      expect(units[1]!.key).toBe(false);
      expect(units[1]!.codec).toBeNull();
      expect(units[2]!.key).toBe(true);
      expect(units[2]!.codec).toBe('avc1.42001f');
      expect([...units[0]!.data.subarray(0, 5)]).toEqual([0, 0, 1, 0x67, 0x42]);
    }
  });

  test('keeps multi-slice pictures in one access unit', () => {
    const units = parseAll([Buffer.concat([SPS, PPS, IDR_FIRST_SLICE, IDR_MORE_SLICES]), SLICE_FIRST, SLICE_MORE]);
    expect(units).toHaveLength(2);
    expect(units[0]!.key).toBe(true);
    // IDR first slice + continuation slice are both in the first unit.
    expect(units[0]!.data.length).toBeGreaterThanOrEqual(SPS.length + PPS.length + IDR_FIRST_SLICE.length + IDR_MORE_SLICES.length - 2);
    expect(units[1]!.key).toBe(false);
  });

  test('puts SEI after a picture into the next access unit and emits buffered frames on flush', () => {
    const units = parseAll([Buffer.concat([SPS, PPS, IDR_FIRST_SLICE, SEI])]);
    expect(units).toHaveLength(1);
    expect(units[0]!.key).toBe(true);

    const buffered = parseAll([Buffer.concat([SPS, PPS, IDR_FIRST_SLICE])]);
    expect(buffered).toHaveLength(1);
  });

  test('ignores garbage before the first start code', () => {
    const units = parseAll([Buffer.concat([Buffer.from('junk-bytes'), SPS, PPS, IDR_FIRST_SLICE])]);
    expect(units).toHaveLength(1);
    expect(units[0]!.codec).toBe('avc1.42001f');
  });
});
