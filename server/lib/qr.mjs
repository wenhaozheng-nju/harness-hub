// Pure zero-dependency ISO/IEC 18004 QR Code encoder (Versions 1..10, Byte mode, EC levels L & M).
// Produces a boolean module matrix, compact Unicode half-block ASCII art, and crisp standalone SVG.

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeRemainder(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

const ALIGNMENT_CENTERS = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];

// Each block spec: [ecPerBlock, [[count, dataCodewords], ...]]
const VERSION_SPECS = {
  L: {
    ecFormatBits: 0b01,
    versions: [
      null,
      { ecPerBlock: 7, groups: [[1, 19]] },
      { ecPerBlock: 10, groups: [[1, 34]] },
      { ecPerBlock: 15, groups: [[1, 55]] },
      { ecPerBlock: 20, groups: [[1, 80]] },
      { ecPerBlock: 26, groups: [[1, 108]] },
      { ecPerBlock: 18, groups: [[2, 68]] },
      { ecPerBlock: 20, groups: [[2, 78]] },
      { ecPerBlock: 24, groups: [[2, 97]] },
      { ecPerBlock: 30, groups: [[2, 116]] },
      { ecPerBlock: 18, groups: [[2, 68], [2, 69]] },
    ],
  },
  M: {
    ecFormatBits: 0b00,
    versions: [
      null,
      { ecPerBlock: 10, groups: [[1, 16]] },
      { ecPerBlock: 16, groups: [[1, 28]] },
      { ecPerBlock: 26, groups: [[1, 44]] },
      { ecPerBlock: 18, groups: [[2, 32]] },
      { ecPerBlock: 24, groups: [[2, 43]] },
      { ecPerBlock: 16, groups: [[4, 27]] },
      { ecPerBlock: 18, groups: [[4, 31]] },
      { ecPerBlock: 22, groups: [[2, 38], [2, 39]] },
      { ecPerBlock: 22, groups: [[3, 36], [2, 37]] },
      { ecPerBlock: 26, groups: [[4, 43], [1, 44]] },
    ],
  },
};

function totalDataCodewords(spec) {
  let sum = 0;
  for (const [count, dataLen] of spec.groups) {
    sum += count * dataLen;
  }
  return sum;
}

function selectVersion(byteLen, ecLevel) {
  const candidates = ecLevel === "L" ? ["L"] : ["M", "L"];
  for (const level of candidates) {
    const table = VERSION_SPECS[level];
    for (let v = 1; v <= 10; v++) {
      const capBytes = totalDataCodewords(table.versions[v]);
      const countBits = v <= 9 ? 8 : 16;
      const headerBits = 4 + countBits;
      const requiredBits = headerBits + byteLen * 8;
      if (requiredBits <= capBytes * 8) {
        return { version: v, spec: table.versions[v], ecFormatBits: table.ecFormatBits, ecLevel: level };
      }
    }
  }
  throw new Error("QR payload too long for versions 1-10 (" + byteLen + " bytes)");
}

function encodeDataCodewords(bytes, version, capacityBytes) {
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  };

  // Byte mode indicator 0100
  pushBits(0b0100, 4);
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) {
    pushBits(b, 8);
  }

  const maxBits = capacityBytes * 8;
  const termLen = Math.min(4, maxBits - bits.length);
  pushBits(0, termLen);
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) {
      byte = (byte << 1) | bits[i + j];
    }
    codewords.push(byte);
  }

  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (codewords.length < capacityBytes) {
    codewords.push(padBytes[padIdx & 1]);
    padIdx++;
  }
  return codewords;
}

function interleaveBlocks(dataCodewords, spec) {
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  let maxDataLen = 0;

  for (const [count, dataLen] of spec.groups) {
    maxDataLen = Math.max(maxDataLen, dataLen);
    for (let i = 0; i < count; i++) {
      const block = dataCodewords.slice(offset, offset + dataLen);
      offset += dataLen;
      dataBlocks.push(block);
      ecBlocks.push(rsComputeRemainder(block, spec.ecPerBlock));
    }
  }

  const result = [];
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) result.push(block[i]);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const ec of ecBlocks) {
      result.push(ec[i]);
    }
  }
  return result;
}

function computeFormatBits(ecFormatBits, mask) {
  const data = (ecFormatBits << 3) | mask;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version) {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) {
      rem ^= 0x1f25 << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function buildFunctionTemplate(version) {
  const size = 17 + 4 * version;
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunction = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, dark) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return;
    modules[r][c] = dark ? 1 : 0;
    isFunction[r][c] = 1;
  };

  const drawFinder = (topR, leftC) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = topR + dr;
        const c = leftC + dc;
        if (r < 0 || c < 0 || r >= size || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(r, c, inOuter && (onBorder || inCenter));
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const dark = i % 2 === 0;
    setFunc(6, i, dark);
    setFunc(i, 6, dark);
  }

  // Alignment patterns
  const centers = ALIGNMENT_CENTERS[version] || [];
  for (const cr of centers) {
    for (const cc of centers) {
      const overlapsFinder =
        (cr <= 8 && cc <= 8) ||
        (cr <= 8 && cc >= size - 9) ||
        (cr >= size - 9 && cc <= 8);
      if (overlapsFinder) continue;
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFunc(cr + dr, cc + dc, dist === 0 || dist === 2);
        }
      }
    }
  }

  // Reserve format info cells + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i++) {
    setFunc(8, size - 1 - i, false);
  }
  for (let i = 0; i < 7; i++) {
    setFunc(size - 1 - i, 8, false);
  }
  setFunc(size - 8, 8, true);

  // Version info (v >= 7)
  if (version >= 7) {
    const vBits = computeVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunc(a, b, bit);
      setFunc(b, a, bit);
    }
  }

  return { size, modules, isFunction };
}

function placeCodewords(template, allCodewords) {
  const { size, modules, isFunction } = template;
  const totalBits = allCodewords.length * 8;
  let bitIndex = 0;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const row = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const col = right - dx;
        if (isFunction[row][col]) continue;
        let dark = 0;
        if (bitIndex < totalBits) {
          dark = (allCodewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1;
          bitIndex++;
        }
        modules[row][col] = dark;
      }
    }
    upward = !upward;
  }
}

function maskPredicate(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function writeFormatBits(grid, size, ecFormatBits, mask) {
  const bits = computeFormatBits(ecFormatBits, mask);
  const getBit = (i) => (bits >>> i) & 1;

  // Copy 1: around top-left finder
  for (let i = 0; i <= 5; i++) grid[8][i] = getBit(14 - i);
  grid[8][7] = getBit(8);
  grid[8][8] = getBit(7);
  grid[7][8] = getBit(6);
  for (let i = 9; i <= 14; i++) grid[14 - i][8] = getBit(14 - i);

  // Copy 2: bottom-left vertical & top-right horizontal
  for (let i = 0; i < 7; i++) grid[size - 1 - i][8] = getBit(14 - i);
  for (let i = 0; i < 8; i++) grid[8][size - 8 + i] = getBit(7 - i);
}

function computePenalty(grid, size) {
  let penalty = 0;

  // Rule 1: runs of 5+ same color in rows and columns
  for (let r = 0; r < size; r++) {
    let runVal = grid[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (grid[r][c] === runVal) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runVal = grid[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  for (let c = 0; c < size; c++) {
    let runVal = grid[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (grid[r][c] === runVal) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runVal = grid[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = grid[r][c];
      if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 3: finder-like pattern 10111010000 or 00001011101
  const matchFinderPattern = (arr, i) => {
    const p1 =
      arr[i] === 1 && arr[i + 1] === 0 && arr[i + 2] === 1 && arr[i + 3] === 1 &&
      arr[i + 4] === 1 && arr[i + 5] === 0 && arr[i + 6] === 1 && arr[i + 7] === 0 &&
      arr[i + 8] === 0 && arr[i + 9] === 0 && arr[i + 10] === 0;
    const p2 =
      arr[i] === 0 && arr[i + 1] === 0 && arr[i + 2] === 0 && arr[i + 3] === 0 &&
      arr[i + 4] === 1 && arr[i + 5] === 0 && arr[i + 6] === 1 && arr[i + 7] === 1 &&
      arr[i + 8] === 1 && arr[i + 9] === 0 && arr[i + 10] === 1;
    return p1 || p2;
  };

  for (let r = 0; r < size; r++) {
    for (let c = 0; c <= size - 11; c++) {
      if (matchFinderPattern(grid[r], c)) penalty += 40;
    }
  }
  const colBuf = new Uint8Array(size);
  for (let c = 0; c < size; c++) {
    for (let r = 0; r < size; r++) colBuf[r] = grid[r][c];
    for (let r = 0; r <= size - 11; r++) {
      if (matchFinderPattern(colBuf, r)) penalty += 40;
    }
  }

  // Rule 4: dark ratio balance
  let darkCount = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      darkCount += grid[r][c];
    }
  }
  const pct = (darkCount * 100) / (size * size);
  const k = Math.floor(Math.abs(pct - 50) / 5);
  penalty += k * 10;

  return penalty;
}

export function generateQrMatrix(text, { ecLevel = "M" } = {}) {
  const payload = String(text ?? "");
  const bytes = Buffer.from(payload, "utf8");
  const level = ecLevel === "L" ? "L" : "M";
  const { version, spec, ecFormatBits, ecLevel: resolvedLevel } = selectVersion(bytes.length, level);

  const capacityBytes = totalDataCodewords(spec);
  const dataCodewords = encodeDataCodewords(bytes, version, capacityBytes);
  const allCodewords = interleaveBlocks(dataCodewords, spec);

  const template = buildFunctionTemplate(version);
  placeCodewords(template, allCodewords);

  let bestMask = 0;
  let bestScore = Infinity;
  let bestGrid = null;

  for (let mask = 0; mask < 8; mask++) {
    const grid = template.modules.map((row) => Uint8Array.from(row));
    for (let r = 0; r < template.size; r++) {
      for (let c = 0; c < template.size; c++) {
        if (!template.isFunction[r][c] && maskPredicate(mask, r, c)) {
          grid[r][c] ^= 1;
        }
      }
    }
    writeFormatBits(grid, template.size, ecFormatBits, mask);
    const score = computePenalty(grid, template.size);
    if (score < bestScore) {
      bestScore = score;
      bestMask = mask;
      bestGrid = grid;
    }
  }

  const matrix = bestGrid.map((row) => Array.from(row, (v) => v === 1));
  return { matrix, size: template.size, version, mask: bestMask, ecLevel: resolvedLevel };
}

export function renderQrAscii(matrix, { quietZone = 2, invert = false } = {}) {
  const size = matrix.length;
  const total = size + quietZone * 2;
  const isDark = (r, c) => {
    const mr = r - quietZone;
    const mc = c - quietZone;
    const bit = mr >= 0 && mc >= 0 && mr < size && mc < size ? Boolean(matrix[mr][mc]) : false;
    return invert ? !bit : bit;
  };

  const lines = [];
  for (let r = 0; r < total; r += 2) {
    let line = "";
    for (let c = 0; c < total; c++) {
      const top = isDark(r, c);
      const bottom = r + 1 < total ? isDark(r + 1, c) : invert;
      if (top && bottom) line += "█";
      else if (top && !bottom) line += "▀";
      else if (!top && bottom) line += "▄";
      else line += " ";
    }
    lines.push(line);
  }
  return lines.join("\n");
}

export function renderQrSvg(
  matrix,
  { quietZone = 4, moduleSize = 6, fg = "#111827", bg = "#ffffff" } = {}
) {
  const size = matrix.length;
  const dim = (size + quietZone * 2) * moduleSize;
  const paths = [];

  for (let r = 0; r < size; r++) {
    const row = matrix[r];
    let c = 0;
    while (c < size) {
      if (!row[c]) {
        c++;
        continue;
      }
      const start = c;
      while (c < size && row[c]) c++;
      const x = (start + quietZone) * moduleSize;
      const y = (r + quietZone) * moduleSize;
      const w = (c - start) * moduleSize;
      paths.push("M" + x + " " + y + "h" + w + "v" + moduleSize + "h-" + w + "z");
    }
  }

  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' +
    dim +
    " " +
    dim +
    '" width="' +
    dim +
    '" height="' +
    dim +
    '" role="img" aria-label="QR Code" shape-rendering="crispEdges">' +
    '<rect width="100%" height="100%" fill="' +
    bg +
    '"/>' +
    '<path fill="' +
    fg +
    '" d="' +
    paths.join("") +
    '"/>' +
    "</svg>"
  );
}

export function generateQr(text, opts = {}) {
  const { matrix, size, version, mask, ecLevel } = generateQrMatrix(text, opts);
  return {
    text: String(text ?? ""),
    version,
    size,
    mask,
    ecLevel,
    matrix,
    ascii: renderQrAscii(matrix, opts),
    svg: renderQrSvg(matrix, opts),
  };
}
