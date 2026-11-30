// Renders the app icons (three price bars on navy) as PNG and SVG without dependencies.
import { mkdirSync, writeFileSync } from "node:fs";
import { crc32, deflateSync } from "node:zlib";

const OUT_DIR = new URL("../public/icons/", import.meta.url);
const NAVY = [0x17, 0x21, 0x3a];
const BARS = [
  { x: 0.2, height: 0.24, color: [0x2f, 0xb5, 0x97] },
  { x: 0.42, height: 0.38, color: [0xe6, 0xad, 0x3a] },
  { x: 0.64, height: 0.52, color: [0xe2, 0x60, 0x7a] },
];
const BAR_WIDTH = 0.16;
const BAR_BOTTOM = 0.76;
const CORNER = 0.22;

function insideRoundedRect(x, y, left, top, right, bottom, radius) {
  if (x < left || x > right || y < top || y > bottom) return false;
  const cx = Math.min(Math.max(x, left + radius), right - radius);
  const cy = Math.min(Math.max(y, top + radius), bottom - radius);
  return (x - cx) ** 2 + (y - cy) ** 2 <= radius ** 2;
}

/** Returns the RGBA colour at unit coordinates, or null when transparent. */
function sample(x, y, { rounded, scale, monochrome }) {
  // Content is scaled around the centre (maskable icons keep a safe zone).
  const u = (x - 0.5) / scale + 0.5;
  const v = (y - 0.5) / scale + 0.5;
  for (const bar of BARS) {
    if (insideRoundedRect(u, v, bar.x, BAR_BOTTOM - bar.height, bar.x + BAR_WIDTH, BAR_BOTTOM, 0.025)) {
      return monochrome ? [255, 255, 255] : bar.color;
    }
  }
  if (monochrome) return null;
  if (rounded && !insideRoundedRect(x, y, 0, 0, 1, 1, CORNER)) return null;
  return NAVY;
}

function render(size, options) {
  const samples = 4;
  const rows = [];
  for (let py = 0; py < size; py++) {
    const row = Buffer.alloc(1 + size * 4);
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const color = sample((px + (sx + 0.5) / samples) / size, (py + (sy + 0.5) / samples) / size, options);
          if (color) {
            r += color[0];
            g += color[1];
            b += color[2];
            a += 1;
          }
        }
      }
      const offset = 1 + px * 4;
      if (a > 0) {
        row[offset] = Math.round(r / a);
        row[offset + 1] = Math.round(g / a);
        row[offset + 2] = Math.round(b / a);
      }
      row[offset + 3] = Math.round((a / samples ** 2) * 255);
    }
    rows.push(row);
  }
  return encodePng(size, Buffer.concat(rows));
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function encodePng(size, raw) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function svg() {
  const hex = (color) => `#${color.map((c) => c.toString(16).padStart(2, "0")).join("")}`;
  const bars = BARS.map(
    (bar) =>
      `<rect x="${bar.x * 100}" y="${(BAR_BOTTOM - bar.height) * 100}" width="${BAR_WIDTH * 100}" height="${bar.height * 100}" rx="2.5" fill="${hex(bar.color)}"/>`,
  ).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="${CORNER * 100}" fill="${hex(NAVY)}"/>${bars}</svg>\n`;
}

mkdirSync(OUT_DIR, { recursive: true });
const icons = {
  "icon-192.png": render(192, { rounded: true, scale: 1 }),
  "icon-512.png": render(512, { rounded: true, scale: 1 }),
  "icon-maskable-512.png": render(512, { rounded: false, scale: 0.8 }),
  "apple-touch-icon.png": render(180, { rounded: false, scale: 1 }),
  "badge-96.png": render(96, { rounded: false, scale: 1.2, monochrome: true }),
};
for (const [name, data] of Object.entries(icons)) writeFileSync(new URL(name, OUT_DIR), data);
writeFileSync(new URL("icon.svg", OUT_DIR), svg());
console.log(`Wrote ${Object.keys(icons).length + 1} icons to public/icons`);
