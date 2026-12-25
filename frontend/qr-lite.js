/* 轻量零依赖 ISO/IEC 18004 二维码生成器（Byte 模式，EC Level M，支持 Version 1–6，最大 106 字节 UTF-8） */
(function (global) {
  'use strict';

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
    for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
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

  function rsRemainder(data, ecLen) {
    const gen = rsGeneratorPoly(ecLen);
    const buf = new Uint8Array(data.length + ecLen);
    buf.set(data, 0);
    for (let i = 0; i < data.length; i++) {
      const coef = buf[i];
      if (coef !== 0) {
        for (let j = 0; j < gen.length; j++) {
          buf[i + j] ^= gfMul(gen[j], coef);
        }
      }
    }
    return buf.slice(data.length);
  }

  // Versions 1-6, EC Level M
  const VERSIONS = [
    null,
    { size: 21, blocks: 1, dataPerBlock: 16, ecPerBlock: 10, align: [] },
    { size: 25, blocks: 1, dataPerBlock: 28, ecPerBlock: 16, align: [6, 18] },
    { size: 29, blocks: 1, dataPerBlock: 44, ecPerBlock: 26, align: [6, 22] },
    { size: 33, blocks: 2, dataPerBlock: 32, ecPerBlock: 18, align: [6, 26] },
    { size: 37, blocks: 2, dataPerBlock: 43, ecPerBlock: 24, align: [6, 30] },
    { size: 41, blocks: 4, dataPerBlock: 27, ecPerBlock: 16, align: [6, 34] },
  ];

  function toUtf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') return Array.from(new TextEncoder().encode(str));
    const encoded = unescape(encodeURIComponent(str));
    return Array.from(encoded, ch => ch.charCodeAt(0));
  }

  function buildCodewords(bytes, spec) {
    const totalData = spec.blocks * spec.dataPerBlock;
    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
    };
    pushBits(0b0100, 4); // Byte mode
    pushBits(bytes.length, 8);
    for (const b of bytes) pushBits(b, 8);
    const maxBits = totalData * 8;
    const termLen = Math.min(4, maxBits - bits.length);
    for (let i = 0; i < termLen; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);

    const dataBytes = [];
    for (let i = 0; i < bits.length; i += 8) {
      let v = 0;
      for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
      dataBytes.push(v);
    }
    const pad = [0xec, 0x11];
    let pIdx = 0;
    while (dataBytes.length < totalData) {
      dataBytes.push(pad[pIdx++ % 2]);
    }

    const dataBlocks = [];
    const ecBlocks = [];
    for (let b = 0; b < spec.blocks; b++) {
      const slice = dataBytes.slice(b * spec.dataPerBlock, (b + 1) * spec.dataPerBlock);
      dataBlocks.push(slice);
      ecBlocks.push(rsRemainder(slice, spec.ecPerBlock));
    }

    const result = [];
    for (let i = 0; i < spec.dataPerBlock; i++) {
      for (let b = 0; b < spec.blocks; b++) result.push(dataBlocks[b][i]);
    }
    for (let i = 0; i < spec.ecPerBlock; i++) {
      for (let b = 0; b < spec.blocks; b++) result.push(ecBlocks[b][i]);
    }
    return result;
  }

  function formatBitsM(mask) {
    const data = (0b00 << 3) | (mask & 7); // EC Level M = 00
    let rem = data << 10;
    for (let i = 14; i >= 10; i--) {
      if ((rem >>> i) & 1) rem ^= 0x537 << (i - 10);
    }
    return ((data << 10) | rem) ^ 0x5412;
  }

  function makeMatrix(spec, codewords) {
    const n = spec.size;
    const mod = Array.from({ length: n }, () => new Int8Array(n)); // 0=white, 1=black
    const isFn = Array.from({ length: n }, () => new Uint8Array(n));

    const setFn = (r, c, val) => {
      if (r < 0 || c < 0 || r >= n || c >= n) return;
      mod[r][c] = val ? 1 : 0;
      isFn[r][c] = 1;
    };

    const drawFinder = (r0, c0) => {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const r = r0 + dr;
          const c = c0 + dc;
          if (r < 0 || c < 0 || r >= n || c >= n) continue;
          const inBox = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
          const dark = inBox && (
            dr === 0 || dr === 6 || dc === 0 || dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4)
          );
          setFn(r, c, dark);
        }
      }
    };
    drawFinder(0, 0);
    drawFinder(0, n - 7);
    drawFinder(n - 7, 0);

    // Timing patterns
    for (let i = 8; i < n - 8; i++) {
      setFn(6, i, i % 2 === 0);
      setFn(i, 6, i % 2 === 0);
    }

    // Alignment patterns
    for (const r0 of spec.align) {
      for (const c0 of spec.align) {
        if ((r0 === 6 && c0 === 6) || (r0 === 6 && c0 === n - 7) || (r0 === n - 7 && c0 === 6)) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const dist = Math.max(Math.abs(dr), Math.abs(dc));
            setFn(r0 + dr, c0 + dc, dist !== 1);
          }
        }
      }
    }

    // Reserve format info & dark module
    for (let i = 0; i <= 8; i++) {
      if (i !== 6) {
        setFn(8, i, false);
        setFn(i, 8, false);
      }
    }
    for (let i = 0; i < 8; i++) {
      setFn(8, n - 1 - i, false);
      setFn(n - 1 - i, 8, false);
    }
    setFn(n - 8, 8, true);

    // Place data bits in zigzag
    const allBits = [];
    for (const byte of codewords) {
      for (let i = 7; i >= 0; i--) allBits.push((byte >>> i) & 1);
    }
    let bitIdx = 0;
    let upward = true;
    for (let col = n - 1; col >= 1; col -= 2) {
      if (col === 6) col = 5;
      for (let step = 0; step < n; step++) {
        const r = upward ? (n - 1 - step) : step;
        for (let dc = 0; dc < 2; dc++) {
          const c = col - dc;
          if (!isFn[r][c]) {
            mod[r][c] = bitIdx < allBits.length ? allBits[bitIdx++] : 0;
          }
        }
      }
      upward = !upward;
    }

    const maskPred = [
      (r, c) => (r + c) % 2 === 0,
      (r) => r % 2 === 0,
      (_, c) => c % 3 === 0,
      (r, c) => (r + c) % 3 === 0,
      (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
      (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
      (r, c) => ((((r * c) % 2) + ((r * c) % 3)) % 2) === 0,
      (r, c) => ((((r + c) % 2) + ((r * c) % 3)) % 2) === 0,
    ];

    const writeFormat = (grid, mask) => {
      const bits = formatBitsM(mask);
      for (let i = 0; i < 6; i++) grid[8][i] = (bits >>> (14 - i)) & 1;
      grid[8][7] = (bits >>> 8) & 1;
      grid[8][8] = (bits >>> 7) & 1;
      grid[7][8] = (bits >>> 6) & 1;
      for (let i = 0; i < 6; i++) grid[5 - i][8] = (bits >>> (5 - i)) & 1;

      for (let i = 0; i < 7; i++) grid[n - 1 - i][8] = (bits >>> (14 - i)) & 1;
      for (let i = 0; i < 8; i++) grid[8][n - 8 + i] = (bits >>> (7 - i)) & 1;
    };

    const scoreMask = grid => {
      let penalty = 0;
      for (let r = 0; r < n; r++) {
        let run = 1;
        for (let c = 1; c < n; c++) {
          if (grid[r][c] === grid[r][c - 1]) {
            run++;
            if (run === 5) penalty += 3;
            else if (run > 5) penalty += 1;
          } else {
            run = 1;
          }
        }
      }
      for (let c = 0; c < n; c++) {
        let run = 1;
        for (let r = 1; r < n; r++) {
          if (grid[r][c] === grid[r - 1][c]) {
            run++;
            if (run === 5) penalty += 3;
            else if (run > 5) penalty += 1;
          } else {
            run = 1;
          }
        }
      }
      for (let r = 0; r < n - 1; r++) {
        for (let c = 0; c < n - 1; c++) {
          const v = grid[r][c];
          if (v === grid[r][c + 1] && v === grid[r + 1][c] && v === grid[r + 1][c + 1]) penalty += 3;
        }
      }
      return penalty;
    };

    let bestGrid = null;
    let bestScore = Infinity;
    for (let m = 0; m < 8; m++) {
      const candidate = mod.map(row => Int8Array.from(row));
      const fn = maskPred[m];
      for (let r = 0; r < n; r++) {
        for (let c = 0; c < n; c++) {
          if (!isFn[r][c] && fn(r, c)) candidate[r][c] ^= 1;
        }
      }
      writeFormat(candidate, m);
      const sc = scoreMask(candidate);
      if (sc < bestScore) {
        bestScore = sc;
        bestGrid = candidate;
      }
    }
    return bestGrid;
  }

  function encodeMatrix(text) {
    const bytes = toUtf8Bytes(String(text || ''));
    let spec = null;
    for (let v = 1; v < VERSIONS.length; v++) {
      const cap = VERSIONS[v].blocks * VERSIONS[v].dataPerBlock - 2;
      if (bytes.length <= cap) {
        spec = VERSIONS[v];
        break;
      }
    }
    if (!spec) throw new Error('二维码内容过长（最多 106 字节）');
    return makeMatrix(spec, buildCodewords(bytes, spec));
  }

  function toSvg(text, { size = 200, quiet = 4, dark = '#111827', light = '#ffffff' } = {}) {
    const grid = encodeMatrix(text);
    const n = grid.length;
    const total = n + quiet * 2;
    let pathD = '';
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (grid[r][c]) {
          pathD += `M${c + quiet},${r + quiet}h1v1h-1z`;
        }
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="${size}" height="${size}" shape-rendering="crispEdges" role="img" aria-label="加入班级二维码"><rect width="${total}" height="${total}" fill="${light}"/><path d="${pathD}" fill="${dark}"/></svg>`;
  }

  global.QrLite = { encodeMatrix, toSvg };
})(typeof window !== 'undefined' ? window : globalThis);
