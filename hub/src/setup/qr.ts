import qrcode from "qrcode-generator";

/** A QR code as an SVG string (black on white, scales to its box). */
export function qrSvg(text: string): string {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({ cellSize: 6, margin: 2, scalable: true });
}
