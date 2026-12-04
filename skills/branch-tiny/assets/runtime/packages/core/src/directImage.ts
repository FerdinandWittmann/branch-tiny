import { BranchError } from './model';

/** Identify Google's usable stored raster without rendering or re-encoding it. */
export function inspectDirectImage(bytes: Uint8Array): { mimeType: 'image/png' | 'image/jpeg'; width: number; height: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let width = 0, height = 0, mimeType: 'image/png' | 'image/jpeg';
  if (bytes.length >= 33 && [137,80,78,71,13,10,26,10].every((v,i) => bytes[i] === v)) {
    if (view.getUint32(8) !== 13 || String.fromCharCode(...bytes.subarray(12,16)) !== 'IHDR') throw new BranchError('ASSET_DAMAGED', 'Invalid stored PNG header.');
    mimeType = 'image/png'; width = view.getUint32(16); height = view.getUint32(20);
  } else if (bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216) {
    mimeType = 'image/jpeg'; let position = 2;
    while (position + 4 <= bytes.length) {
      if (bytes[position++] !== 255) break;
      while (position < bytes.length && bytes[position] === 255) position++;
      if (position + 3 > bytes.length) break;
      const marker = bytes[position++];
      if (marker === 217 || marker === 218) break;
      if (marker === 1 || marker >= 208 && marker <= 215) continue;
      const length = view.getUint16(position);
      if (length < 2 || position + length > bytes.length) break;
      if ([192,193,194,195,197,198,199,201,202,203,205,206,207].includes(marker) && length >= 8) { height = view.getUint16(position + 3); width = view.getUint16(position + 5); break; }
      position += length;
    }
  } else throw new BranchError('ASSET_DAMAGED', 'Google did not store a JPEG or PNG image.');
  if (!width || !height || width * height > 25_000_000) throw new BranchError('TOO_LARGE', 'A direct image must contain at most 25 million pixels.');
  return { mimeType, width, height };
}
