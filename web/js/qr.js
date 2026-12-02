/**
 * Pure-JS ISO-18004 QR Code Generator (Byte mode, ECC Level L, Versions 1-10).
 * Zero external dependencies so Lock-Screen Recovery QR cards work offline.
 */

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(ecCount) {
  let poly = [1];
  for (let i = 0; i < ecCount; i += 1) {
    const next = new Array(poly.length + 1).fill(0);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(dataBytes, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const res = new Uint8Array(dataBytes.length + ecCount);
  res.set(dataBytes);
  for (let i = 0; i < dataBytes.length; i += 1) {
    const factor = res[i];
    if (factor !== 0) {
      for (let j = 0; j < gen.length; j += 1) {
        res[i + j] ^= gfMul(gen[j], factor);
      }
    }
  }
  return res.slice(dataBytes.length);
}

// Level L tables for Versions 1-10 (max byte-mode capacity up to 271 bytes)
const VERSION_SPECS = [
  null,
  { size: 21, totalData: 19, blocks: [[1, 19, 7]], align: [] },
  { size: 25, totalData: 34, blocks: [[1, 34, 10]], align: [6, 18] },
  { size: 29, totalData: 55, blocks: [[1, 55, 15]], align: [6, 22] },
  { size: 33, totalData: 80, blocks: [[1, 80, 20]], align: [6, 26] },
  { size: 37, totalData: 108, blocks: [[1, 108, 26]], align: [6, 30] },
  { size: 41, totalData: 136, blocks: [[2, 68, 18]], align: [6, 34] },
  { size: 45, totalData: 156, blocks: [[2, 78, 20]], align: [6, 22, 38] },
  { size: 49, totalData: 194, blocks: [[2, 97, 24]], align: [6, 24, 42] },
  { size: 53, totalData: 232, blocks: [[2, 116, 30]], align: [6, 26, 46] },
  { size: 57, totalData: 274, blocks: [[2, 68, 18], [2, 69, 18]], align: [6, 28, 50] }
];

function selectVersion(byteLength) {
  for (let v = 1; v < VERSION_SPECS.length; v += 1) {
    const countBits = v <= 9 ? 8 : 16;
    const overheadBits = 4 + countBits;
    const capacityBytes = Math.floor((VERSION_SPECS[v].totalData * 8 - overheadBits) / 8);
    if (byteLength <= capacityBytes) {
      return v;
    }
  }
  throw new Error('QR payload exceeds supported Version 10 capacity (271 bytes).');
}

function encodeDataCodewords(bytes, version) {
  const spec = VERSION_SPECS[version];
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >>> i) & 1);
    }
  };

  // Byte mode indicator (0100) + character count
  pushBits(0b0100, 4);
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) {
    pushBits(b, 8);
  }

  const maxBits = spec.totalData * 8;
  const terminator = Math.min(4, maxBits - bits.length);
  pushBits(0, terminator);
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j += 1) {
      byte = (byte << 1) | bits[i + j];
    }
    codewords.push(byte);
  }

  const pads = [0xec, 0x11];
  let padIdx = 0;
  while (codewords.length < spec.totalData) {
    codewords.push(pads[padIdx % 2]);
    padIdx += 1;
  }
  return new Uint8Array(codewords);
}

function interleaveCodewords(dataCodewords, spec) {
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;

  for (const [count, dataLen, ecLen] of spec.blocks) {
    for (let i = 0; i < count; i += 1) {
      const slice = dataCodewords.slice(offset, offset + dataLen);
      offset += dataLen;
      dataBlocks.push(slice);
      ecBlocks.push(rsComputeEc(slice, ecLen));
    }
  }

  const result = [];
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const blk of dataBlocks) {
      if (i < blk.length) result.push(blk[i]);
    }
  }
  const maxEcLen = Math.max(...ecBlocks.map((b) => b.length));
  for (let i = 0; i < maxEcLen; i += 1) {
    for (const blk of ecBlocks) {
      if (i < blk.length) result.push(blk[i]);
    }
  }
  return result;
}

function bchFormatBits(mask) {
  // Level L EC indicator = 01
  const data = (0b01 << 3) | (mask & 0b111);
  let rem = data << 10;
  const poly = 0b10100110111;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= poly << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0b101010000010010;
}

function golayVersionBits(version) {
  let rem = version << 12;
  const poly = 0b1111100100101;
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= poly << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function createMatrix(size) {
  return {
    size,
    modules: Array.from({ length: size }, () => new Uint8Array(size)),
    reserved: Array.from({ length: size }, () => new Uint8Array(size))
  };
}

function setModule(mat, r, c, dark, reserve = true) {
  if (r < 0 || r >= mat.size || c < 0 || c >= mat.size) return;
  mat.modules[r][c] = dark ? 1 : 0;
  if (reserve) mat.reserved[r][c] = 1;
}

function placeFinder(mat, top, left) {
  for (let dr = -1; dr <= 7; dr += 1) {
    for (let dc = -1; dc <= 7; dc += 1) {
      const r = top + dr;
      const c = left + dc;
      if (r < 0 || r >= mat.size || c < 0 || c >= mat.size) continue;
      const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
      const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
      const inInner = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
      setModule(mat, r, c, inOuter && (onBorder || inInner), true);
    }
  }
}

function placeAlignment(mat, centerR, centerC) {
  for (let dr = -2; dr <= 2; dr += 1) {
    for (let dc = -2; dc <= 2; dc += 1) {
      const dark = Math.abs(dr) === 2 || Math.abs(dc) === 2 || (dr === 0 && dc === 0);
      setModule(mat, centerR + dr, centerC + dc, dark, true);
    }
  }
}

function placeFunctionPatterns(mat, version, spec) {
  const s = mat.size;
  placeFinder(mat, 0, 0);
  placeFinder(mat, 0, s - 7);
  placeFinder(mat, s - 7, 0);

  // Timing patterns
  for (let i = 8; i < s - 8; i += 1) {
    setModule(mat, 6, i, i % 2 === 0, true);
    setModule(mat, i, 6, i % 2 === 0, true);
  }

  // Alignment patterns
  for (const r of spec.align) {
    for (const c of spec.align) {
      const overlapsTopLeft = r <= 8 && c <= 8;
      const overlapsTopRight = r <= 8 && c >= s - 8;
      const overlapsBottomLeft = r >= s - 8 && c <= 8;
      if (!overlapsTopLeft && !overlapsTopRight && !overlapsBottomLeft) {
        placeAlignment(mat, r, c);
      }
    }
  }

  // Reserve format info strips & set dark module
  for (let i = 0; i < 9; i += 1) {
    if (i !== 6) {
      mat.reserved[8][i] = 1;
      mat.reserved[i][8] = 1;
    }
  }
  for (let i = 0; i < 8; i += 1) {
    mat.reserved[8][s - 1 - i] = 1;
    mat.reserved[s - 1 - i][8] = 1;
  }
  setModule(mat, 4 * version + 9, 8, true, true);

  // Version info blocks for V7+
  if (version >= 7) {
    const vBits = golayVersionBits(version);
    for (let i = 0; i < 18; i += 1) {
      const bit = Boolean((vBits >>> i) & 1);
      const r = Math.floor(i / 3);
      const c = s - 11 + (i % 3);
      setModule(mat, r, c, bit, true);
      setModule(mat, c, r, bit, true);
    }
  }
}

function placeCodewordsAndMask(mat, codewords, maskId) {
  const s = mat.size;
  const bits = [];
  for (const cw of codewords) {
    for (let b = 7; b >= 0; b -= 1) {
      bits.push((cw >>> b) & 1);
    }
  }

  const maskFn = [
    (r, c) => (r + c) % 2 === 0,
    (r) => r % 2 === 0,
    (_r, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
  ][maskId];

  let bitIdx = 0;
  let upward = true;
  for (let col = s - 1; col > 0; col -= 2) {
    if (col === 6) col -= 1;
    for (let step = 0; step < s; step += 1) {
      const r = upward ? s - 1 - step : step;
      for (let dx = 0; dx < 2; dx += 1) {
        const c = col - dx;
        if (mat.reserved[r][c]) continue;
        const dataBit = bitIdx < bits.length ? bits[bitIdx] : 0;
        bitIdx += 1;
        const dark = Boolean(dataBit) !== maskFn(r, c);
        mat.modules[r][c] = dark ? 1 : 0;
      }
    }
    upward = !upward;
  }

  // Write 15-bit format info (i = 0 is MSB b14, i = 14 is LSB b0)
  const fmt = bchFormatBits(maskId);
  for (let i = 0; i < 15; i += 1) {
    const bit = Boolean((fmt >>> (14 - i)) & 1);
    // Horizontal strip (row 8)
    if (i < 6) mat.modules[8][i] = bit ? 1 : 0;
    else if (i === 6) mat.modules[8][7] = bit ? 1 : 0;
    else if (i === 7) mat.modules[8][8] = bit ? 1 : 0;
    if (i >= 7) mat.modules[8][s - 15 + i] = bit ? 1 : 0;

    // Vertical strip (col 8)
    if (i < 7) mat.modules[s - 1 - i][8] = bit ? 1 : 0;
    else if (i === 8) mat.modules[7][8] = bit ? 1 : 0;
    else if (i >= 9) mat.modules[14 - i][8] = bit ? 1 : 0;
  }
}

function evaluatePenalty(modules) {
  const s = modules.length;
  let penalty = 0;

  // Rule 1: runs of 5+ same-color modules
  for (let r = 0; r < s; r += 1) {
    let rowRun = 1;
    let colRun = 1;
    for (let i = 1; i < s; i += 1) {
      if (modules[r][i] === modules[r][i - 1]) rowRun += 1;
      else {
        if (rowRun >= 5) penalty += 3 + (rowRun - 5);
        rowRun = 1;
      }
      if (modules[i][r] === modules[i - 1][r]) colRun += 1;
      else {
        if (colRun >= 5) penalty += 3 + (colRun - 5);
        colRun = 1;
      }
    }
    if (rowRun >= 5) penalty += 3 + (rowRun - 5);
    if (colRun >= 5) penalty += 3 + (colRun - 5);
  }

  // Rule 2: 2x2 blocks
  for (let r = 0; r < s - 1; r += 1) {
    for (let c = 0; c < s - 1; c += 1) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 4: dark ratio balance
  let darkCount = 0;
  for (let r = 0; r < s; r += 1) {
    for (let c = 0; c < s; c += 1) {
      darkCount += modules[r][c];
    }
  }
  const pct = (darkCount * 100) / (s * s);
  const k = Math.floor(Math.abs(pct - 50) / 5);
  penalty += k * 10;

  return penalty;
}

/**
 * Generates an ISO-18004 QR matrix for arbitrary UTF-8 text.
 */
export function generateQrMatrix(text) {
  const bytes = new TextEncoder().encode(String(text));
  const version = selectVersion(bytes.length);
  const spec = VERSION_SPECS[version];
  const dataCodewords = encodeDataCodewords(bytes, version);
  const finalStream = interleaveCodewords(dataCodewords, spec);

  let bestMatrix = null;
  let bestPenalty = Infinity;
  let bestMask = 0;

  for (let mask = 0; mask < 8; mask += 1) {
    const mat = createMatrix(spec.size);
    placeFunctionPatterns(mat, version, spec);
    placeCodewordsAndMask(mat, finalStream, mask);
    const penalty = evaluatePenalty(mat.modules);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMatrix = mat.modules;
      bestMask = mask;
    }
  }

  return {
    version,
    mask: bestMask,
    size: spec.size,
    modules: bestMatrix
  };
}

/**
 * Builds an accessible crisp SVG element string for embedding QR cards.
 */
export function generateQrSvgString(text, { quietZone = 4, darkColor = '#0f172a', lightColor = '#ffffff' } = {}) {
  const { size, modules } = generateQrMatrix(text);
  const full = size + quietZone * 2;
  const rects = [];
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r][c]) {
        rects.push(`<rect x="${c + quietZone}" y="${r + quietZone}" width="1" height="1" fill="${darkColor}"/>`);
      }
    }
  }
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${full} ${full}" role="img" aria-label="Recovery QR code" shape-rendering="crispEdges">`,
    `<rect width="${full}" height="${full}" fill="${lightColor}"/>`,
    rects.join(''),
    `</svg>`
  ].join('');
}
