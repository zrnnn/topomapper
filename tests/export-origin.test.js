import test from 'node:test';
import assert from 'node:assert/strict';
import {stlOrigin} from '../src/lib/export-origin.js';

test('STL origin fits its 80-byte header with every combination of landmark credits', () => {
  for (const credits of ['', 'Codriver', '3dmr.eu', 'Codriver and 3dmr.eu']) {
    const header = stlOrigin(1, credits);
    assert.ok(Buffer.byteLength(header) <= 80);
    assert.match(header, /Topomapper mm \(c\) zrnnn/);
    if (credits.includes('Codriver')) assert.match(header, /Codriver CC BY 4.0 3d-assets.codriver.io/);
    if (credits.includes('3dmr.eu')) assert.match(header, /3dmr.eu/);
    if (!credits) assert.ok(header.endsWith('/terms.txt'));
  }
});
