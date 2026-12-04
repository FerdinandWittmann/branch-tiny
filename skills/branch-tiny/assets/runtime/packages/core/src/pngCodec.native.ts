// fast-png eagerly creates a Latin-1 decoder; Expo's native decoder supports UTF-8
// only. Supply that one encoding while loading the codec, then restore the native
// constructor. Other app code keeps Expo's decoder and its streaming behavior.
const nativeDecoder = globalThis.TextDecoder;
const windows1252 = [0x20ac, 0x81, 0x201a, 0x192, 0x201e, 0x2026, 0x2020, 0x2021,
  0x2c6, 0x2030, 0x160, 0x2039, 0x152, 0x8d, 0x17d, 0x8f,
  0x90, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
  0x2dc, 0x2122, 0x161, 0x203a, 0x153, 0x9d, 0x17e, 0x178];
let codec: typeof import('fast-png');
try {
  try { new nativeDecoder('latin1'); }
  catch {
    globalThis.TextDecoder = class extends nativeDecoder {
      private readonly latin1: boolean;
      constructor(label = 'utf-8', options?: TextDecoderOptions) {
        const latin1 = label.trim().toLowerCase() === 'latin1';
        super(latin1 ? 'utf-8' : label, options);
        this.latin1 = latin1;
      }
      get encoding() { return this.latin1 ? 'windows-1252' : super.encoding; }
      decode(input?: AllowSharedBufferSource, options?: TextDecodeOptions) {
        if (!this.latin1) return super.decode(input, options);
        if (!input) return '';
        const bytes = ArrayBuffer.isView(input)
          ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
          : new Uint8Array(input);
        let text = '';
        for (const byte of bytes) text += String.fromCharCode(byte >= 0x80 && byte <= 0x9f ? windows1252[byte - 0x80] : byte);
        return text;
      }
    };
  }
  // Metro loads this synchronously, retaining the decoder instance inside fast-png.
  codec = require('fast-png');
} finally { globalThis.TextDecoder = nativeDecoder; }
export const encode = codec.encode;
export const decode = codec.decode;
