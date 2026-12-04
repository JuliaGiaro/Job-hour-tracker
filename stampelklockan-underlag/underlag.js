// Fills in the paper form "Underlag timbank/komptid" (underlag.pdf) with one month of
// over/under time, ready to print on A4. The form itself is not changed: values are added
// on top, in the form's own embedded font (Aptos Narrow, the same as the dates) and size,
// on the same baselines as the dates. Only Komptimme and Kompmin are filled in; name,
// month, Sjuk, Semester, Kommentar, Summa and the signatures are left for pen.
// Loaded only when you press the button, so the rest of the app never depends on it.

import { PDFDocument, PDFName, PDFHexString, rgb, pushGraphicsState, popGraphicsState,
  beginText, endText, setFontAndSize, moveText, showText, setFillingGrayscaleColor }
  from "./lib/pdf-lib.esm.min.js";

// Measured from underlag.pdf (points, from the top of the page).
const PAGE_HEIGHT = 841.68;
const BASELINES = [144.86, 164.3, 183.77, 203.21, 222.65, 242.09, 261.53, 280.97, 300.41,
  319.85, 339.29, 358.75, 378.19, 397.63, 417.07, 436.51, 455.95, 475.39, 494.83, 514.3,
  533.74, 553.18, 572.62, 592.06, 611.5, 630.94, 650.38, 669.82, 689.28, 708.72, 728.16];
const COL_HOURS = (224.8 + 325.3) / 2;     // centre of "Komptimme +/-"
const COL_MINUTES = (325.3 + 411.9) / 2;   // centre of "Kompmin +/-"
const SIZE = 14.04;                        // same size as the dates

// The embedded regular font has digits and "-" but no "+", so "+" is drawn to match:
// same advance as a digit, same stroke as the font's "-" (font units, 2048 per em).
const UPM = 2048;
const PLUS = { adv: 1038, x0: 95, x1: 943, y0: 243, y1: 1091, cx: 519, cy: 667, stroke: 141 };

/**
 * values: { [dayOfMonth]: minutes over (+) or under (-) eight hours }. Missing or 0 = empty row.
 * Returns the filled PDF as bytes.
 */
export async function fillUnderlag(templateBytes, values) {
  const pdf = await PDFDocument.load(templateBytes);
  const page = pdf.getPage(0);

  // Find the form's own regular Aptos Narrow font and its character widths.
  const fonts = page.node.Resources().lookup(PDFName.of("Font"));
  let fontKey = null, fontDict = null;
  for (const [key, ref] of fonts.entries()) {
    const f = pdf.context.lookup(ref);
    const base = f.lookup(PDFName.of("BaseFont")).decodeText();
    if (/Aptos.?Narrow/i.test(base) && !/Bold/i.test(base)) { fontKey = key; fontDict = f; break; }
  }
  if (!fontKey) throw new Error("Hittade inte formulärets typsnitt i underlag.pdf");
  const firstChar = fontDict.lookup(PDFName.of("FirstChar")).asNumber();
  const widths = fontDict.lookup(PDFName.of("Widths")).asArray().map(w => pdf.context.lookup(w).asNumber());
  const charWidth = ch => widths[ch.charCodeAt(0) - firstChar] / 1000 * SIZE;
  const plusWidth = PLUS.adv / UPM * SIZE;

  // Keep whatever the original page does to the graphics state from affecting our additions.
  page.translateContent(0, 0);

  const u = SIZE / UPM;
  function drawValue(text, centreX, row) {
    if (!text) return;
    const sign = text[0], digits = text.slice(1);
    const signWidth = sign === "+" ? plusWidth : charWidth("-");
    const total = signWidth + [...digits].reduce((w, c) => w + charWidth(c), 0);
    const x = centreX - total / 2;
    const y = PAGE_HEIGHT - BASELINES[row - 1];
    if (sign === "+") {
      page.drawRectangle({ x: x + PLUS.x0 * u, y: y + (PLUS.cy - PLUS.stroke / 2) * u,
        width: (PLUS.x1 - PLUS.x0) * u, height: PLUS.stroke * u, color: rgb(0, 0, 0) });
      page.drawRectangle({ x: x + (PLUS.cx - PLUS.stroke / 2) * u, y: y + PLUS.y0 * u,
        width: PLUS.stroke * u, height: (PLUS.y1 - PLUS.y0) * u, color: rgb(0, 0, 0) });
    }
    const str = sign === "+" ? digits : text;
    const hex = [...str].map(c => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
    page.pushOperators(
      pushGraphicsState(), setFillingGrayscaleColor(0), beginText(),
      setFontAndSize(fontKey, SIZE), moveText(sign === "+" ? x + plusWidth : x, y),
      showText(PDFHexString.of(hex)), endText(), popGraphicsState());
  }

  for (let day = 1; day <= 31; day++) {
    const m = Math.round(values[day] || 0);
    if (!m) continue;
    const sign = m > 0 ? "+" : "-", abs = Math.abs(m);
    const hours = Math.floor(abs / 60), mins = abs % 60;
    if (hours) drawValue(sign + hours, COL_HOURS, day);
    if (mins) drawValue(sign + String(mins).padStart(2, "0"), COL_MINUTES, day);
  }
  return pdf.save();
}
