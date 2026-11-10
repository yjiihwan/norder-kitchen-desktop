// v0.4.11 육안 검증 — 집 배달 1건·헬스장(센터) 수령 1건 스티커 미리보기 PNG(80mm·58mm, HTML 미리보기 + 이미지(래스터) 인쇄 복원).
// 실행: npx electron tools/render_home_sticker.js [출력폴더]
const { app, nativeImage } = require("electron");
const path = require("path");
const fs = require("fs");
const { buildReceiptLines, renderReceiptHtml } = require("../src/receipt");
const { buildEscposRaster, emulateRaster } = require("../src/escpos");
const { renderPreviewPng, renderRasterBitmap, dotsOf } = require("../src/printing");
const sampleOrder = require("../src/sample-order");

const outDir = path.resolve(process.argv[2] || path.join(__dirname, "..", "preview_out", "home_sticker"));
fs.mkdirSync(outDir, { recursive: true });

// 서버(norder_app staging shelfDropQr.ts receiptPayload)가 집 배달 때 보내는 모양 그대로
const homeAddress = "서울특별시 송파구 올림픽로 300, 롯데월드타워 101동 1203호 (신천동)";
const cases = {
  home: sampleOrder({
    orderNo: "20261110-HOME-0001", pickupCode: "7312",
    centerName: "[집 배달] 김*수 님", centerAddress: homeAddress, centerPhone: "010-1234-5678",
    receiveMode: "home", receiveNote: "* 고객 주소로 직접 전달 (센터 아님)",
    destination: { mode: "home", name: "김*수", phone: "010-1234-5678", postalCode: "05551", address: homeAddress },
    amounts: { itemsKrw: 36000, discountKrw: 0, deliveryFeeKrw: 3000, totalKrw: 39000 },
  }),
  center: sampleOrder({ orderNo: "20261110-CNTR-0001", pickupCode: "4821" }),
};

function rasterToPng(d) {
  const bgra = Buffer.alloc(d.widthDots * d.height * 4, 0xff);
  for (let y = 0; y < d.height; y++) for (let x = 0; x < d.widthDots; x++) {
    if (d.data[y * d.rowBytes + (x >> 3)] & (0x80 >> (x & 7))) { const o = (y * d.widthDots + x) * 4; bgra[o] = bgra[o + 1] = bgra[o + 2] = 0; }
  }
  return nativeImage.createFromBitmap(bgra, { width: d.widthDots, height: d.height }).toPNG();
}

app.on("window-all-closed", () => {});
app.whenReady().then(async () => {
  try {
    for (const [name, payload] of Object.entries(cases)) {
      for (const [mm, cols] of [[80, 48], [58, 32]]) {
        const lines = buildReceiptLines(payload, cols);
        fs.writeFileSync(path.join(outDir, `${name}_${mm}mm_lines.txt`), lines.map((l) => l.hr ? "-".repeat(cols) : l.kvLeft != null ? `${l.kvLeft} | ${l.kvRight}` : l.qr ? "[QR]" : l.text ?? "").join("\n"));
        const f = path.join(outDir, `${name}_html_${mm}mm.png`);
        await renderPreviewPng(renderReceiptHtml(lines, mm), mm, f); console.log("saved", f);
        const dots = dotsOf(mm);
        const raster = await renderRasterBitmap(renderReceiptHtml(lines, mm, { pxWidth: dots }), dots);
        const dec = emulateRaster(buildEscposRaster(raster));
        if (!dec.data.equals(raster.data)) throw new Error(`래스터 라운드트립 불일치 ${name} ${mm}`);
        const rf = path.join(outDir, `${name}_raster_${mm}mm.png`);
        fs.writeFileSync(rf, rasterToPng(dec)); console.log("saved", rf);
      }
    }
    console.log("DONE");
    app.exit(0);
  } catch (e) { console.error("FAIL", e); app.exit(1); }
});
