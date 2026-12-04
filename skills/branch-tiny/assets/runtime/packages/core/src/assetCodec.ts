import { encode, decode } from './pngCodec';
import { ARCHIVE_LIMIT, hashBytes } from './archives';
import { BranchError } from './model';

export const ASSET_PART_SIDE = 512;
const HEADER = 52;
export const ASSET_PART_BYTES = ASSET_PART_SIDE * ASSET_PART_SIDE * 3 - HEADER;
const MAGIC = new TextEncoder().encode('BRANCH03');
const damaged = () => new BranchError('ASSET_DAMAGED', 'An asset image changed. Reupload the original file through your AI chat.');

export function encodeAssetParts(bytes: Uint8Array) {
  if (bytes.length > ARCHIVE_LIMIT) throw new BranchError('TOO_LARGE', 'An asset exceeds 50 MiB.');
  const count = Math.max(1, Math.ceil(bytes.length / ASSET_PART_BYTES));
  return Array.from({ length: count }, (_, index) => {
    const part = bytes.subarray(index * ASSET_PART_BYTES, (index + 1) * ASSET_PART_BYTES);
    const height = Math.max(1, Math.ceil((HEADER + part.length) / (ASSET_PART_SIDE * 3)));
    const data = new Uint8Array(ASSET_PART_SIDE * height * 3);
    data.set(MAGIC); const view = new DataView(data.buffer);
    view.setUint32(8, part.length); view.setUint32(12, index); view.setUint32(16, count);
    data.set(Uint8Array.from(hashBytes(part).match(/../g)!, h => parseInt(h, 16)), 20);
    data.set(part, HEADER);
    return new Uint8Array(encode({ width: ASSET_PART_SIDE, height, channels: 3, depth: 8, data }));
  });
}

export function decodeAssetPart(png: Uint8Array) {
  // Inspect IHDR before decompression; reject oversized dimensions and PNG bombs.
  if (png.length < 33 || png.length > 2 * 1024 * 1024) throw damaged();
  const ihdr = new DataView(png.buffer, png.byteOffset, png.byteLength);
  const width = ihdr.getUint32(16), height = ihdr.getUint32(20);
  if (width < 1 || height < 1 || width > ASSET_PART_SIDE || height > ASSET_PART_SIDE) throw damaged();
  try {
    const image = decode(png, { checkCrc: true });
    if (image.depth !== 8 || ![3, 4].includes(image.channels)) throw damaged();
    const data = new Uint8Array(image.width * image.height * 3);
    for (let i = 0, j = 0; i < image.data.length; i += image.channels, j += 3) {
      data[j] = image.data[i]; data[j + 1] = image.data[i + 1]; data[j + 2] = image.data[i + 2];
      if (image.channels === 4 && image.data[i + 3] !== 255) throw damaged();
    }
    if (data.length < HEADER || MAGIC.some((value, i) => data[i] !== value)) throw damaged();
    const view = new DataView(data.buffer), length = view.getUint32(8), index = view.getUint32(12), count = view.getUint32(16);
    if (length > ASSET_PART_BYTES || length + HEADER > data.length || !count || count > Math.ceil(ARCHIVE_LIMIT / ASSET_PART_BYTES) || index >= count) throw damaged();
    const bytes = data.slice(HEADER, HEADER + length);
    if (hashBytes(bytes) !== [...data.slice(20, 52)].map(n => n.toString(16).padStart(2, '0')).join('')) throw damaged();
    return { bytes, index, count };
  } catch { throw damaged(); }
}

export function decodeAssetParts(images: Uint8Array[], expected: { size: number; sha256: string }) {
  if (expected.size > ARCHIVE_LIMIT || expected.size < 0 || images.length !== Math.max(1, Math.ceil(expected.size / ASSET_PART_BYTES))) throw damaged();
  const bytes = new Uint8Array(expected.size); let offset = 0;
  images.forEach((png, index) => {
    const part = decodeAssetPart(png);
    if (part.index !== index || part.count !== images.length || offset + part.bytes.length > bytes.length) throw damaged();
    bytes.set(part.bytes, offset); offset += part.bytes.length;
  });
  if (offset !== bytes.length || hashBytes(bytes) !== expected.sha256) throw damaged();
  return bytes;
}
