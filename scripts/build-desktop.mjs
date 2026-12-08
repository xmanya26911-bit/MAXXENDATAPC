import { execSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import zlib from 'zlib';

const root = process.cwd();
const versionCode = Number(process.env.APP_VERSION_CODE || 100);
const versionName = String(process.env.APP_VERSION_NAME || '1.0.0').trim();

function run(cmd) {
  console.log(`> ${cmd}`);
  execSync(cmd, { stdio: 'inherit', cwd: root });
}

function buildSinglePngIco(pngBuf) {
  // Valid Vista+ ICO container wrapping a 256x256 PNG
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type 1 = icon
  header.writeUInt16LE(1, 4); // count = 1

  const entry = Buffer.alloc(16);
  entry.writeUInt8(0, 0); // 0 means 256px
  entry.writeUInt8(0, 1); // 0 means 256px
  entry.writeUInt8(0, 2); // color palette
  entry.writeUInt8(0, 3); // reserved
  entry.writeUInt16LE(1, 4); // color planes
  entry.writeUInt16LE(32, 6); // bpp
  entry.writeUInt32LE(pngBuf.length, 8);
  entry.writeUInt32LE(22, 12); // offset

  return Buffer.concat([header, entry, pngBuf]);
}

function assertValidPng(buf, label) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(sig)) {
    throw new Error(`${label} is not a valid PNG signature`);
  }
  let pos = 8;
  let sawIend = false;
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
    if (pos + 12 + len > buf.length) {
      throw new Error(`${label} truncated at chunk ${type}`);
    }
    const crcExpected = buf.readUInt32BE(pos + 8 + len);
    const crcActual = zlib.crc32(buf.subarray(pos + 4, pos + 8 + len)) >>> 0;
    if (crcActual !== crcExpected) {
      throw new Error(`${label} corrupt CRC in ${type} chunk`);
    }
    if (type === 'IEND') {
      sawIend = true;
      break;
    }
    pos += 12 + len;
  }
  if (!sawIend) {
    throw new Error(`${label} missing IEND chunk`);
  }
}

// 1. Prepare crisp multi-size MAXXEN icon for Windows (.ico + .png)
const buildDir = path.join(root, 'build');
fs.mkdirSync(buildDir, { recursive: true });
const srcIconPng = path.join(root, 'public', 'maxxen-icon.png');
const srcIconSvg = path.join(root, 'public', 'maxxen-icon.svg');
const dstIconPng = path.join(buildDir, 'icon.png');
const dstIconIco = path.join(buildDir, 'icon.ico');

if (fs.existsSync(srcIconSvg)) {
  const svgTxt = fs.readFileSync(srcIconSvg, 'utf8');
  const m = /data:image\/png;base64,([A-Za-z0-9+/=]+)/.exec(svgTxt);
  if (m) {
    const decoded = Buffer.from(m[1], 'base64');
    assertValidPng(decoded, 'public/maxxen-icon.svg');
    fs.writeFileSync(srcIconPng, decoded);
  }
} else if (!fs.existsSync(srcIconPng)) {
  throw new Error('Missing public/maxxen-icon.svg and public/maxxen-icon.png');
}

if (fs.existsSync(srcIconPng)) {
  const rawPng = fs.readFileSync(srcIconPng);
  assertValidPng(rawPng, 'public/maxxen-icon.png');
  fs.copyFileSync(srcIconPng, dstIconPng);
  let generatedMultiIco = false;
  for (const pyBin of ['python3', 'python', 'py']) {
    try {
      execSync(
        `${pyBin} -c "from PIL import Image; img = Image.open(r'${srcIconPng}').convert('RGBA'); img.save(r'${dstIconPng}'); img.save(r'${dstIconIco}', format='ICO', sizes=[(16,16),(24,24),(32,32),(48,48),(64,64),(128,128),(256,256)])"`,
        { stdio: 'ignore' }
      );
      if (fs.existsSync(dstIconIco) && fs.statSync(dstIconIco).size > 500) {
        generatedMultiIco = true;
        break;
      }
    } catch {
      // try next python candidate
    }
  }
  if (!generatedMultiIco) {
    fs.writeFileSync(dstIconIco, buildSinglePngIco(rawPng));
  }
}

// 2. Clean previous build artifacts
fs.rmSync(path.join(root, 'dist-server'), { recursive: true, force: true });
fs.rmSync(path.join(root, 'release'), { recursive: true, force: true });
fs.mkdirSync(path.join(root, 'dist-server'), { recursive: true });

// 3. Build frontend SPA & bundle Express vault server to CommonJS
run('npm run build');
run(
  'npx esbuild server.ts --bundle --platform=node --format=cjs --outfile=dist-server/server.cjs --external:vite'
);

// 4. Write build metadata read at runtime by PcOtaUpdaterManager
fs.writeFileSync(
  path.join(root, 'dist-server', 'build-meta.json'),
  JSON.stringify(
    {
      platform: 'pc',
      versionCode,
      versionName,
      builtAt: new Date().toISOString(),
    },
    null,
    2
  )
);

// 5. Package single-file portable Windows MAXXENDATA.exe via electron-builder
run(
  `npx electron-builder --win portable --x64 --publish never -c.extraMetadata.version=${versionName}`
);

// 6. Emit SHA-256 & OTA metadata next to the generated .exe
const releaseDir = path.join(root, 'release');
const exeFiles = fs
  .readdirSync(releaseDir)
  .filter((f) => f.toLowerCase().endsWith('.exe'));

if (exeFiles.length === 0) {
  throw new Error('electron-builder finished without producing a .exe artifact in release/.');
}

const exeName = exeFiles[0];
const exePath = path.join(releaseDir, exeName);
const exeBytes = fs.readFileSync(exePath);
const sha256 = crypto.createHash('sha256').update(exeBytes).digest('hex');

const meta = {
  platform: 'pc',
  versionCode,
  versionName,
  sha256,
  sizeBytes: exeBytes.length,
  commitSha: process.env.GITHUB_SHA || '',
  releaseNotes: (process.env.RELEASE_NOTES || '').trim(),
  exeName,
};

fs.writeFileSync(
  path.join(releaseDir, 'release-meta-pc.json'),
  JSON.stringify(meta, null, 2)
);

console.log(`Built ${exeName} (${exeBytes.length} bytes) | SHA-256: ${sha256}`);