import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
// Emulate Metros synchronous require while running this isolated fixture in Node ESM.
Object.defineProperty(globalThis, 'require', { value: createRequire(import.meta.url), configurable: true });
const original = globalThis.TextDecoder;
class Utf8OnlyDecoder extends original {
  constructor(label = 'utf-8', options?: TextDecoderOptions) {
    if (!['utf-8', 'utf8'].includes(label.toLowerCase())) throw new RangeError(`Unknown encoding: ${label}`);
    super(label, options);
  }
}
globalThis.TextDecoder = Utf8OnlyDecoder;
assert.throws(() => new TextDecoder('latin1'), /Unknown encoding/);
const { encode, decode } = await import('../packages/core/src/pngCodec.native');
assert.equal(globalThis.TextDecoder, Utf8OnlyDecoder);
assert.equal(new TextDecoder().decode(new TextEncoder().encode('Roomies 🌱')), 'Roomies 🌱');
const data = Uint8Array.from({ length: 512 * 512 * 3 }, (_, i) => i % 256);
const png = encode({ width: 512, height: 512, channels: 3, depth: 8, data, text: { author: 'Roomies\xE4\xF6' } });
assert.deepEqual(decode(png, { checkCrc: true }).data, data);
assert.equal(decode(png).text.author, 'Roomies\xE4\xF6');
png[40] ^= 1;
assert.throws(() => decode(png, { checkCrc: true }));
console.log('PASS: UTF-8-only runtime starts, restores its decoder, roundtrips PNG pixels/text and rejects damaged PNG.');
