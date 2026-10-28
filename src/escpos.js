// ESC/POS 명령 빌더 — 라인 모델(receipt.js) → 감열 프린터용 바이트 버퍼.
// 한글: CP949(EUC-KR 확장) 2바이트 인코딩 + FS & (한글/한자 모드) — 국내 감열 프린터 표준.
const iconv = require("iconv-lite");
const { kvText } = require("./receipt");

const ESC = 0x1b, GS = 0x1d, FS = 0x1c, LF = 0x0a;

// CP949 에 없는 글자는 iconv 가 «?» 로 바꿔 전표가 «?시그니처?» 처럼 찍힌다 — 비슷한 글자로 미리 바꾼다.
const CP949_SUBST = {
  "«": '"', "»": '"', "‹": "'", "›": "'", "„": '"', "‟": '"', "″": '"',
  "‚": "'", "‛": "'", "′": "'", "‐": "-", "‑": "-", "‒": "-", "–": "-", "—": "-", "−": "-",
  "\u00a0": " ", "\u2007": " ", "\u202f": " ", "•": "·", "‧": "·", "∙": "·",
};
const EMOJI_PART = /[\p{Extended_Pictographic}\u{1F3FB}-\u{1F3FF}\u{1F1E6}-\u{1F1FF}\u200d\ufe0e\ufe0f\u20e3]/u;
const cp949Ok = (ch) => iconv.decode(iconv.encode(ch, "cp949"), "cp949") === ch;

/** 텍스트(CP949) 인쇄용 — 없는 글자는 비슷한 글자로, 이모지는 뺀다. 칸 폭은 늘지 않는다(2칸→1칸·0칸). */
function toCp949Safe(str) {
  const chars = Array.from(String(str ?? ""));
  let out = "";
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    if (ch.codePointAt(0) <= 0x7f || cp949Ok(ch)) { out += ch; continue; }
    if (CP949_SUBST[ch] != null) { out += CP949_SUBST[ch]; continue; }
    if (EMOJI_PART.test(ch)) {
      if (out.endsWith(" ") && chars[i + 1] === " ") i++; // «소스 · 🌶️ 핫칠리» → 공백 한 칸만
      continue;
    }
    // é·ö 등 — 한 글자만 분해(한글 음절 전체 NFD 금지)해 받침 기호를 떼어 본다
    const base = ch.normalize("NFD").replace(/\p{M}/gu, "");
    out += base && Array.from(base).every((c) => c.codePointAt(0) <= 0x7f || cp949Ok(c)) ? base : "?";
  }
  return out;
}

function buildEscpos(lines, opts = {}) {
  const cols = opts.cols || 48; // 80mm=48, 58mm=32
  const chunks = [];
  const push = (...bytes) => chunks.push(Buffer.from(bytes));

  push(ESC, 0x40);        // 초기화
  push(FS, 0x26);         // 한글 2바이트 모드 켜기
  push(ESC, 0x74, 0x00);  // 코드페이지 기본(한글 모델은 CP949 내장)

  for (const l of lines) {
    if (l.hr) {
      push(ESC, 0x61, 0x00); // 왼쪽 정렬
      push(ESC, 0x45, 0x00); // 강조 해제
      push(GS, 0x21, 0x00);  // 확대 해제 — 직전 확대체가 남아 구분선이 넘치는 것 방지
      chunks.push(iconv.encode("-".repeat(cols), "cp949"));
      push(LF);
      continue;
    }
    if (l.feed) { push(ESC, 0x64, l.feed); continue; }
    if (l.qr) {
      // 텍스트 모드 전용 — 프린터 내장 QR(GS ( k, 모델2·셀 6도트·오류정정 M). 래스터 모드는 HTML 의 그림이 찍힌다.
      const data = Buffer.from(String(l.qr.url), "ascii");
      const n = data.length + 3;
      push(ESC, 0x61, 0x01);
      push(GS, 0x28, 0x6b, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00);
      push(GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x43, 0x06);
      push(GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x45, 0x31);
      push(GS, 0x28, 0x6b, n & 0xff, (n >> 8) & 0xff, 0x31, 0x50, 0x30);
      chunks.push(data);
      push(GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x51, 0x30);
      push(LF);
      continue;
    }

    push(ESC, 0x61, l.align === "center" ? 0x01 : l.align === "right" ? 0x02 : 0x00);
    push(ESC, 0x45, l.bold ? 0x01 : 0x00);
    push(GS, 0x21, l.size === 2 ? 0x11 : 0x00); // 가로·세로 2배 | 기본
    const raw = l.kvLeft != null
      ? kvText({ ...l, kvLeft: toCp949Safe(l.kvLeft), kvRight: toCp949Safe(l.kvRight) }, cols)
      : toCp949Safe(l.text);
    chunks.push(iconv.encode(raw, "cp949"));
    push(LF);
  }

  push(GS, 0x21, 0x00);
  push(ESC, 0x45, 0x00);
  push(GS, 0x56, 0x42, 0x00); // 용지 이송 후 부분 컷
  return Buffer.concat(chunks);
}

/**
 * 미니 에뮬레이터 — 우리가 만든 버퍼를 다시 파싱해 «프린터가 찍을 텍스트»를 복원한다.
 * 실물 프린터 없이 CP949 인코딩·정렬·확대를 육안 검증하는 용도(검증 게이트).
 */
function emulate(buf, cols = 48) {
  const out = [];
  let i = 0, align = "left", bold = false, size = 1, text = Buffer.alloc(0);
  const flush = () => {
    const decoded = iconv.decode(text, "cp949");
    out.push({ text: decoded, align, bold, size });
    text = Buffer.alloc(0);
  };
  while (i < buf.length) {
    const b = buf[i];
    if (b === ESC) {
      const c = buf[i + 1];
      if (c === 0x40) { i += 2; continue; }
      if (c === 0x61) { align = buf[i + 2] === 1 ? "center" : buf[i + 2] === 2 ? "right" : "left"; i += 3; continue; }
      if (c === 0x45) { bold = buf[i + 2] === 1; i += 3; continue; }
      if (c === 0x64) { for (let k = 0; k < buf[i + 2]; k++) out.push({ text: "", align, bold, size: 1 }); i += 3; continue; }
      if (c === 0x74) { i += 3; continue; }
      i += 2; continue;
    }
    if (b === GS) {
      const c = buf[i + 1];
      if (c === 0x21) { size = buf[i + 2] === 0x11 ? 2 : 1; i += 3; continue; }
      if (c === 0x56) { i += 4; continue; } // 컷
      if (c === 0x28 && buf[i + 2] === 0x6b) { // GS ( k — QR 저장·인쇄
        const len = buf[i + 3] + buf[i + 4] * 256;
        if (buf[i + 6] === 0x50) out.push({ text: `[QR] ${buf.slice(i + 8, i + 5 + len).toString("ascii")}`, align, bold, size: 1 });
        i += 5 + len; continue;
      }
      i += 2; continue;
    }
    if (b === FS) { i += 2; continue; }
    if (b === LF) { flush(); i += 1; continue; }
    // 텍스트 바이트 — 다음 제어문자 전까지 모은다
    let j = i;
    while (j < buf.length && ![ESC, GS, FS, LF].includes(buf[j])) j++;
    text = Buffer.concat([text, buf.slice(i, j)]);
    i = j;
  }
  return { lines: out, cols };
}

// ── 래스터(이미지) 인쇄 — 기종 호환 기본 경로 ─────────────────
// 한글 폰트·코드페이지를 프린터 펌웨어에 기대지 않고, 전표를 1bpp 비트맵으로
// 렌더해 GS v 0 로 픽셀 그대로 보낸다. ESC/POS 감열 프린터 공통 명령이라
// 국산/수입산 어느 기종이든 동일하게 찍힌다.
const RASTER_BAND_ROWS = 256; // 저가 기종의 수신 버퍼 한계 대비 밴드 분할

// 느린 COM 단자(9600bps면 80mm 전표 한 장이 약 90KB·90초)용 — 전표의 절반 가까이가 빈 줄이고,
// 글자 줄도 오른쪽이 비어 있는 경우가 많다. 빈 줄은 «용지 이송(ESC J)»으로 건너뛰고,
// 글자 줄 묶음은 오른쪽 빈 바이트를 잘라 보낸다(왼쪽 정렬이라 인쇄 결과는 같다).
const BLANK_RUN_MIN = 4;
function pushCompactBands(push, chunks, { height, rowBytes, data }) {
  const usedBytes = (y) => {
    for (let x = rowBytes - 1; x >= 0; x--) if (data[y * rowBytes + x]) return x + 1;
    return 0;
  };
  const used = Array.from({ length: height }, (_, y) => usedBytes(y));
  let y = 0;
  while (y < height) {
    let end = y;
    while (end < height && used[end] === 0) end++;
    if (end - y >= BLANK_RUN_MIN || end === height) {
      for (let left = end - y; left > 0; left -= 255) push(ESC, 0x4a, Math.min(255, left));
      y = end;
      continue;
    }
    // 글자 묶음 — 빈 줄이 BLANK_RUN_MIN 줄 이상 이어지기 전까지(짧은 빈 줄은 묶음 안에 포함)
    end = y;
    let blank = 0;
    while (end < height && end - y < RASTER_BAND_ROWS) {
      blank = used[end] === 0 ? blank + 1 : 0;
      end++;
      if (blank >= BLANK_RUN_MIN) { end -= blank; break; }
    }
    const rows = end - y;
    const xB = Math.max(1, ...used.slice(y, end));
    push(GS, 0x76, 0x30, 0x00, xB & 0xff, (xB >> 8) & 0xff, rows & 0xff, (rows >> 8) & 0xff);
    const band = Buffer.alloc(xB * rows);
    for (let r = 0; r < rows; r++) data.copy(band, r * xB, (y + r) * rowBytes, (y + r) * rowBytes + xB);
    chunks.push(band);
    y = end;
  }
}

function buildEscposRaster(raster, opts = {}) {
  const { widthDots, height, rowBytes, data } = raster;
  if (!data || data.length !== rowBytes * height) {
    throw new Error(`래스터 크기 불일치: ${data ? data.length : 0} ≠ ${rowBytes}x${height}`);
  }
  const chunks = [];
  const push = (...bytes) => chunks.push(Buffer.from(bytes));

  push(ESC, 0x40);       // 초기화
  push(ESC, 0x61, 0x00); // 왼쪽 정렬 — 비트맵이 이미 전체 폭

  if (opts.compact) pushCompactBands(push, chunks, raster);
  else for (let y = 0; y < height; y += RASTER_BAND_ROWS) {
    const rows = Math.min(RASTER_BAND_ROWS, height - y);
    // GS v 0 m xL xH yL yH — m=0 원본 크기
    push(GS, 0x76, 0x30, 0x00,
      rowBytes & 0xff, (rowBytes >> 8) & 0xff,
      rows & 0xff, (rows >> 8) & 0xff);
    chunks.push(data.subarray(y * rowBytes, (y + rows) * rowBytes));
  }

  push(ESC, 0x64, opts.feed ?? 3); // 용지 이송
  push(GS, 0x56, 0x42, 0x00);      // 부분 컷
  return Buffer.concat(chunks);
}

/** 래스터 버퍼 역파싱 — 밴드를 재조립해 원본 비트맵을 복원한다(검증 게이트). */
function emulateRaster(buf, opts = {}) {
  let i = 0, rowBytes = null, feed = 0, cut = false, init = false, compact = false;
  const bands = []; // { xB, rows, data } | { skip }
  while (i < buf.length) {
    const b = buf[i];
    if (b === ESC) {
      const c = buf[i + 1];
      if (c === 0x40) { init = true; i += 2; continue; }
      if (c === 0x61 || c === 0x64) { if (c === 0x64) feed = buf[i + 2]; i += 3; continue; }
      if (c === 0x4a) { compact = true; bands.push({ skip: buf[i + 2] }); i += 3; continue; }
      i += 2; continue;
    }
    if (b === GS) {
      const c = buf[i + 1];
      if (c === 0x76 && buf[i + 2] === 0x30) {
        const xB = buf[i + 4] | (buf[i + 5] << 8);
        const rows = buf[i + 6] | (buf[i + 7] << 8);
        bands.push({ xB, rows, data: buf.subarray(i + 8, i + 8 + xB * rows) });
        i += 8 + xB * rows; continue;
      }
      if (c === 0x56) { cut = true; i += 4; continue; }
      i += 2; continue;
    }
    i += 1;
  }
  const widths = bands.filter((b) => b.data).map((b) => b.xB);
  if (!compact && new Set(widths).size > 1 && !opts.rowBytes) throw new Error("밴드 간 폭 불일치");
  // 압축 모드는 밴드마다 폭이 다르다 — 가장 넓은 폭(opts.rowBytes 우선)에 맞춰 왼쪽 정렬로 복원
  rowBytes = opts.rowBytes || (widths.length ? Math.max(...widths) : null);
  const rowsOut = [];
  for (const b of bands) {
    if (b.skip != null) { for (let k = 0; k < b.skip; k++) rowsOut.push(Buffer.alloc(rowBytes || 0)); continue; }
    for (let r = 0; r < b.rows; r++) {
      const row = Buffer.alloc(rowBytes);
      b.data.copy(row, 0, r * b.xB, (r + 1) * b.xB);
      rowsOut.push(row);
    }
  }
  const data = Buffer.concat(rowsOut);
  return {
    init, feed, cut, rowBytes: rowBytes || 0,
    widthDots: (rowBytes || 0) * 8,
    height: rowBytes ? data.length / rowBytes : 0,
    data,
  };
}

module.exports = { buildEscpos, toCp949Safe, emulate, buildEscposRaster, emulateRaster, RASTER_BAND_ROWS };
