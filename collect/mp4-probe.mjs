// collect/mp4-probe.mjs — 本地视频真实分辨率（width × height）与时长（duration）快速探针。
// 优先使用零子进程的纯 JS MP4 ISO-BMFF Box（moov -> mvhd / tkhd）解析（<1ms，自动识别 90°/270° 旋转矩阵）；
// 遇到 WebM / MKV / 分片 MP4 时自动回退到本机 ffmpeg -i 元数据解析。

import { closeSync, existsSync, openSync, readSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

import { findFfmpeg } from './frames.mjs';

function readSlice(fd, position, length) {
  const buf = Buffer.alloc(length);
  const bytesRead = readSync(fd, buf, 0, length, position);
  return bytesRead === length ? buf : buf.subarray(0, bytesRead);
}

function readBoxHeader(fd, offset, fileSize) {
  if (offset + 8 > fileSize) return null;
  const head = readSlice(fd, offset, 16);
  if (head.length < 8) return null;
  const size32 = head.readUInt32BE(0);
  const type = head.subarray(4, 8).toString('ascii');
  if (size32 === 1) {
    if (head.length < 16) return null;
    const size64 = Number(head.readBigUInt64BE(8));
    if (!Number.isSafeInteger(size64) || size64 < 16) return null;
    return { type, offset, headerSize: 16, size: size64, end: Math.min(fileSize, offset + size64) };
  }
  if (size32 === 0) {
    return { type, offset, headerSize: 8, size: fileSize - offset, end: fileSize };
  }
  if (size32 < 8) return null;
  return { type, offset, headerSize: 8, size: size32, end: Math.min(fileSize, offset + size32) };
}

function parseMvhd(buf) {
  if (buf.length < 20) return null;
  const version = buf[0];
  if (version === 0) {
    if (buf.length < 20) return null;
    const timescale = buf.readUInt32BE(12);
    const duration = buf.readUInt32BE(16);
    return timescale > 0 && duration > 0 ? duration / timescale : null;
  }
  if (version === 1) {
    if (buf.length < 32) return null;
    const timescale = buf.readUInt32BE(20);
    const duration = Number(buf.readBigUInt64BE(24));
    return timescale > 0 && duration > 0 ? duration / timescale : null;
  }
  return null;
}

function parseTkhd(buf) {
  const version = buf[0];
  const matrixOffset = version === 1 ? 48 : 36;
  const widthOffset = version === 1 ? 88 : 76;
  if (buf.length < widthOffset + 8) return null;

  const rawWidth = buf.readUInt32BE(widthOffset) / 65536;
  const rawHeight = buf.readUInt32BE(widthOffset + 4) / 65536;
  if (!(rawWidth > 0 && rawHeight > 0)) return null;

  // 检查 3x3 变换矩阵 [a, b, u, c, d, v, x, y, w]：若 a≈0 且 |b|≈1 且 |c|≈1 且 d≈0，说明有 90°/270° 旋转
  const a = buf.readInt32BE(matrixOffset) / 65536;
  const b = buf.readInt32BE(matrixOffset + 4) / 65536;
  const c = buf.readInt32BE(matrixOffset + 12) / 65536;
  const d = buf.readInt32BE(matrixOffset + 16) / 65536;
  const rotated90 = Math.abs(a) < 0.01 && Math.abs(d) < 0.01 && Math.abs(b) > 0.5 && Math.abs(c) > 0.5;

  const width = Math.round(rotated90 ? rawHeight : rawWidth);
  const height = Math.round(rotated90 ? rawWidth : rawHeight);
  return width > 0 && height > 0 ? { width, height } : null;
}

export function probeMp4Boxes(filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  let fd = null;
  try {
    const fileSize = statSync(filePath).size;
    if (fileSize < 32) return null;
    fd = openSync(filePath, 'r');

    let moovBox = null;
    let cursor = 0;
    while (cursor + 8 <= fileSize) {
      const box = readBoxHeader(fd, cursor, fileSize);
      if (!box || box.end <= cursor) break;
      if (box.type === 'moov') {
        moovBox = box;
        break;
      }
      cursor = box.end;
    }
    if (!moovBox) return null;

    const moovBodySize = moovBox.end - (moovBox.offset + moovBox.headerSize);
    // moov 通常只有几十 KB~几 MB；上限保护 32MB
    if (moovBodySize <= 0 || moovBodySize > 32 * 1024 * 1024) return null;
    const moovBuf = readSlice(fd, moovBox.offset + moovBox.headerSize, moovBodySize);

    let duration = null;
    let bestWidth = null;
    let bestHeight = null;

    function walkBuffer(buf) {
      let pos = 0;
      while (pos + 8 <= buf.length) {
        let size = buf.readUInt32BE(pos);
        const type = buf.subarray(pos + 4, pos + 8).toString('ascii');
        let headLen = 8;
        if (size === 1) {
          if (pos + 16 > buf.length) break;
          size = Number(buf.readBigUInt64BE(pos + 8));
          headLen = 16;
        } else if (size === 0) {
          size = buf.length - pos;
        }
        if (!Number.isSafeInteger(size) || size < headLen || pos + size > buf.length) break;
        const body = buf.subarray(pos + headLen, pos + size);
        if (type === 'mvhd') {
          const d = parseMvhd(body);
          if (d !== null) duration = Number(d.toFixed(2));
        } else if (type === 'tkhd') {
          const dim = parseTkhd(body);
          if (dim && (bestWidth === null || dim.width * dim.height > bestWidth * bestHeight)) {
            bestWidth = dim.width;
            bestHeight = dim.height;
          }
        } else if (type === 'trak' || type === 'mdia') {
          walkBuffer(body);
        }
        pos += size;
      }
    }

    walkBuffer(moovBuf);
    if (bestWidth === null && duration === null) return null;
    return {
      width: bestWidth,
      height: bestHeight,
      duration,
      source: 'mp4-box',
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
}

export function probeWithFfmpeg(filePath, { ffmpeg = null } = {}) {
  const bin = ffmpeg || findFfmpeg();
  if (!bin || !filePath || !existsSync(filePath)) return null;
  try {
    const result = spawnSync(bin, ['-hide_banner', '-i', filePath], {
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
    });
    const text = `${result.stdout || ''}\n${result.stderr || ''}`;
    const durMatch = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
    const duration = durMatch
      ? Number((Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3])).toFixed(2))
      : null;

    const videoLine = text.split(/\r?\n/).find((line) => /Stream\s+#\d+:\d+.*Video:/i.test(line)) || '';
    const dimMatch = /(?:,\s*|\s)(\d{2,5})x(\d{2,5})(?:[\s,\[]|$)/.exec(videoLine);
    let width = dimMatch ? Number(dimMatch[1]) : null;
    let height = dimMatch ? Number(dimMatch[2]) : null;
    const rotated = /rotate\s*:\s*(?:90|270|-90|-270)\b|rotation of -?(?:90|270)\.0+ degrees/i.test(text);
    if (rotated && width && height) {
      [width, height] = [height, width];
    }
    if (width === null && duration === null) return null;
    return { width, height, duration, source: 'ffmpeg' };
  } catch {
    return null;
  }
}

export function probeVideoMetadata(filePath, { ffmpeg = null } = {}) {
  const fromBox = probeMp4Boxes(filePath);
  if (fromBox && fromBox.width && fromBox.height && fromBox.duration !== null) {
    return { ok: true, ...fromBox };
  }
  const fromFfmpeg = probeWithFfmpeg(filePath, { ffmpeg });
  if (fromFfmpeg) {
    return {
      ok: Boolean((fromFfmpeg.width && fromFfmpeg.height) || fromFfmpeg.duration !== null),
      width: fromBox?.width || fromFfmpeg.width || null,
      height: fromBox?.height || fromFfmpeg.height || null,
      duration: fromBox?.duration ?? fromFfmpeg.duration ?? null,
      source: fromFfmpeg.source,
    };
  }
  if (fromBox) {
    return {
      ok: Boolean((fromBox.width && fromBox.height) || fromBox.duration !== null),
      ...fromBox,
    };
  }
  return { ok: false, width: null, height: null, duration: null, source: 'none' };
}
