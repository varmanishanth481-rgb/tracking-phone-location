import assert from 'node:assert/strict';
import test from 'node:test';
import { generateQrMatrix, generateQrSvgString } from '../web/js/qr.js';

function decodeBchFormat(bits15) {
  const unmasked = bits15 ^ 0b101010000010010;
  let rem = unmasked;
  const poly = 0b10100110111;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= poly << (i - 10);
    }
  }
  return {
    syndrome: rem,
    ecLevel: (unmasked >>> 13) & 0b11,
    maskId: (unmasked >>> 10) & 0b111
  };
}

test('generateQrMatrix produces spec-valid finder, timing, dark module, and BCH format strips', () => {
  const urls = [
    'http://192.168.1.5:4173/found/find_abc123456',
    'http://192.168.1.5:4173/beacon?id=dev_1234567890abcdef&token=etb_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345'
  ];

  for (const url of urls) {
    const qr = generateQrMatrix(url);
    assert.equal(qr.size, 4 * qr.version + 17);

    // Dark module check: (4*V + 9, 8) === 1
    assert.equal(qr.modules[4 * qr.version + 9][8], 1);

    // Finder corner centers must be dark
    assert.equal(qr.modules[3][3], 1);
    assert.equal(qr.modules[3][qr.size - 4], 1);
    assert.equal(qr.modules[qr.size - 4][3], 1);

    // Timing patterns alternating
    for (let i = 8; i < qr.size - 8; i += 1) {
      assert.equal(qr.modules[6][i], i % 2 === 0 ? 1 : 0);
      assert.equal(qr.modules[i][6], i % 2 === 0 ? 1 : 0);
    }

    // Reconstruct 15-bit format info from horizontal strip and verify BCH syndrome === 0
    let horizFmt = 0;
    const hCols = [0, 1, 2, 3, 4, 5, 7, 8, qr.size - 7, qr.size - 6, qr.size - 5, qr.size - 4, qr.size - 3, qr.size - 2, qr.size - 1];
    for (const c of hCols) {
      horizFmt = (horizFmt << 1) | qr.modules[8][c];
    }
    const decoded = decodeBchFormat(horizFmt);
    assert.equal(decoded.syndrome, 0);
    assert.equal(decoded.ecLevel, 0b01); // Level L
    assert.equal(decoded.maskId, qr.mask);

    // Also verify vertical format strip matches horizontal format strip
    let vertFmt = 0;
    const vRows = [
      qr.size - 1, qr.size - 2, qr.size - 3, qr.size - 4, qr.size - 5, qr.size - 6, qr.size - 7,
      8, 7, 5, 4, 3, 2, 1, 0
    ];
    for (const r of vRows) {
      vertFmt = (vertFmt << 1) | qr.modules[r][8];
    }
    assert.equal(vertFmt, horizFmt);
  }
});

test('generateQrSvgString wraps modules in clean SVG with quiet zone', () => {
  const svg = generateQrSvgString('https://example.com/found/find_123');
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(svg.includes('shape-rendering="crispEdges"'));
  assert.ok(svg.endsWith('</svg>'));
});
