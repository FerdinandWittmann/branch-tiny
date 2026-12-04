import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('loads and roundtrips the native PNG codec with Expo-style UTF-8-only text decoding', async () => {
  const result = await promisify(execFile)(process.execPath,
    ['--import', 'tsx', fileURLToPath(new URL('./native-png-fixture.ts', import.meta.url))],
    { cwd: fileURLToPath(new URL('../', import.meta.url)) });
  expect(result.stdout).toContain('PASS: UTF-8-only runtime starts');
});
