// Prepares the resources for the Windows desktop build:
// 1. draws the Anvil icon set into src-tauri/icons (pure Node, no binary files in git)
// 2. copies the built Anvil backend and a Windows Node.js runtime into src-tauri/server
// Windows only for step 2 (the step runs on the windows-latest CI job). The icon step
// runs on every platform.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { unzipSync } from "fflate";

const NODE_VERSION = "v22.12.0";
const root = path.resolve(import.meta.dirname, "..");
const outDir = path.join(root, "src-tauri", "server");
const iconsDir = path.join(root, "src-tauri", "icons");

// ---------- icon drawing (256 x 256 design space) ----------

const BG = [11, 12, 14];
const TEAL = [110, 231, 200];

function inRoundRect(x, y, x0, y0, x1, y1, r) {
  if (x < x0 || x > x1 || y < y0 || y > y1) return false;
  const cx = Math.min(Math.max(x, x0 + r), x1 - r);
  const cy = Math.min(Math.max(y, y0 + r), y1 - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

// Convex polygon test: all edge cross products have the same sign.
function inPoly(x, y, points) {
  let sign = 0;
  for (let i = 0; i < points.length; i++) {
    const [x1, y1] = points[i];
    const [x2, y2] = points[(i + 1) % points.length];
    const cross = (x2 - x1) * (y - y1) - (y2 - y1) * (x - x1);
    if (cross === 0) continue;
    const side = cross > 0 ? 1 : -1;
    if (sign === 0) sign = side;
    else if (side !== sign) return false;
  }
  return true;
}

// Anvil silhouette: horn on the left, flat top face, narrow waist, wide foot.
function inAnvil(x, y) {
  if (inRoundRect(x, y, 40, 72, 216, 108, 9)) return true;
  if (inPoly(x, y, [[42, 72], [8, 94], [42, 108]])) return true;
  if (inPoly(x, y, [[102, 108], [154, 108], [142, 150], [114, 150]])) return true;
  if (inPoly(x, y, [[84, 150], [172, 150], [198, 196], [58, 196]])) return true;
  if (inRoundRect(x, y, 46, 196, 210, 220, 7)) return true;
  return false;
}

const iconRgba = (size) => {
  const out = new Uint8Array(size * size * 4);
  const ss = 4;
  const scale = 256 / size;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let bgCover = 0;
      let anvilCover = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const x = (px + (sx + 0.5) / ss) * scale;
          const y = (py + (sy + 0.5) / ss) * scale;
          if (inRoundRect(x, y, 0, 0, 256, 256, 54)) {
            bgCover++;
            if (inAnvil(x, y)) anvilCover++;
          }
        }
      }
      const total = ss * ss;
      const bg = bgCover / total;
      const mix = bgCover > 0 ? anvilCover / bgCover : 0;
      const o = (py * size + px) * 4;
      out[o] = Math.round(BG[0] + (TEAL[0] - BG[0]) * mix);
      out[o + 1] = Math.round(BG[1] + (TEAL[1] - BG[1]) * mix);
      out[o + 2] = Math.round(BG[2] + (TEAL[2] - BG[2]) * mix);
      out[o + 3] = Math.round(bg * 255);
    }
  }
  return out;
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, crc]);
}

function encodePng(size, rgba) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + y * size * 4, size * 4).copy(raw, y * (size * 4 + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", Buffer.from(deflateSync(raw, { level: 9 }))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// ICO container with PNG-compressed images (Windows Vista and later).
function encodeIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  const dir = Buffer.alloc(16 * images.length);
  let offset = 6 + 16 * images.length;
  images.forEach(({ size, png }, i) => {
    const o = i * 16;
    dir.writeUInt8(size >= 256 ? 0 : size, o);
    dir.writeUInt8(size >= 256 ? 0 : size, o + 1);
    dir.writeUInt8(0, o + 2);
    dir.writeUInt8(0, o + 3);
    dir.writeUInt16LE(1, o + 4);
    dir.writeUInt16LE(32, o + 6);
    dir.writeUInt32LE(png.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += png.length;
  });
  return Buffer.concat([header, dir, ...images.map((image) => image.png)]);
}

function writeIcons() {
  fs.mkdirSync(iconsDir, { recursive: true });
  const png32 = encodePng(32, iconRgba(32));
  const png128 = encodePng(128, iconRgba(128));
  const png256 = encodePng(256, iconRgba(256));
  fs.writeFileSync(path.join(iconsDir, "32x32.png"), png32);
  fs.writeFileSync(path.join(iconsDir, "128x128.png"), png128);
  fs.writeFileSync(path.join(iconsDir, "128x128@2x.png"), png256);
  fs.writeFileSync(
    path.join(iconsDir, "icon.ico"),
    encodeIco([
      { size: 32, png: png32 },
      { size: 128, png: png128 },
      { size: 256, png: png256 },
    ]),
  );
  console.log("bundle-server: wrote icons to", iconsDir);
}

writeIcons();

// ---------- backend + node.exe staging (Windows only) ----------

if (process.platform !== "win32") {
  console.log("bundle-server: Windows backend staging skipped on", process.platform);
  process.exit(0);
}

const copy = (from, to) => fs.cpSync(from, to, { recursive: true });

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

// 1. Built server code, built UI and package.json.
copy(path.join(root, "dist-server"), path.join(outDir, "dist-server"));
copy(path.join(root, "web", "dist"), path.join(outDir, "web", "dist"));
// Project templates must sit inside the bundled server folder (server/templates):
// the server resolves them from its own code path, not from the install folder.
copy(path.join(root, "templates"), path.join(outDir, "templates"));
fs.copyFileSync(path.join(root, "package.json"), path.join(outDir, "package.json"));

// 2. Production dependencies only, installed in a clean folder.
const stage = fs.mkdtempSync(path.join(os.tmpdir(), "anvil-prod-"));
fs.copyFileSync(path.join(root, "package.json"), path.join(stage, "package.json"));
fs.copyFileSync(path.join(root, "package-lock.json"), path.join(stage, "package-lock.json"));
console.log("bundle-server: installing production dependencies");
execFileSync("npm", ["ci", "--omit=dev", "--no-audit", "--no-fund", "--loglevel=error"], {
  cwd: stage,
  stdio: "inherit",
  shell: true,
});
copy(path.join(stage, "node_modules"), path.join(outDir, "node_modules"));
fs.rmSync(stage, { recursive: true, force: true });
fs.rmSync(path.join(outDir, "node_modules", ".bin"), { recursive: true, force: true });

// 3. node.exe for Windows x64.
console.log(`bundle-server: downloading Node.js ${NODE_VERSION} for Windows x64`);
const url = `https://nodejs.org/dist/${NODE_VERSION}/node-${NODE_VERSION}-win-x64.zip`;
const response = await fetch(url);
if (!response.ok) throw new Error(`Could not download ${url}: ${response.status}`);
const entries = unzipSync(new Uint8Array(await response.arrayBuffer()));
const nodeKey = Object.keys(entries).find((name) => name.endsWith("/node.exe") || name === "node.exe");
if (!nodeKey) throw new Error("node.exe not found in the Node.js zip");
fs.writeFileSync(path.join(outDir, "node.exe"), entries[nodeKey]);

// 4. The bundled server must carry every project template file, compared as a full list.
function templateList(root) {
  const out = [];
  const walk = (dir, prefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(dir, entry.name), rel);
      else if (entry.isFile()) out.push(rel);
    }
  };
  walk(root, "");
  return out.sort();
}
const shipped = templateList(path.join(root, "templates"));
const bundled = fs.existsSync(path.join(outDir, "templates")) ? templateList(path.join(outDir, "templates")) : [];
if (shipped.length < 19 || shipped.join("\n") !== bundled.join("\n")) {
  const missing = shipped.filter((rel) => !bundled.includes(rel));
  const extra = bundled.filter((rel) => !shipped.includes(rel));
  throw new Error(
    `bundle-server: bundled templates differ from the repo templates (shipped ${shipped.length}, bundled ${bundled.length}; missing: ${missing.join(", ") || "none"}; extra: ${extra.join(", ") || "none"})`,
  );
}
console.log(`bundle-server: all ${shipped.length} template files are in server/templates`);
console.log("bundle-server: wrote", outDir);
