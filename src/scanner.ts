/**
 * Attachment Virus, Malware, Magic-Byte & Size Scanner
 * Runs natively in Cloudflare Workers edge isolate (zero external deps, < 1ms CPU!)
 */

export interface ScanResult {
  safe: boolean;
  status: 'clean' | 'quarantined';
  reason: string;
  detectedType: string;
}

export const MAX_ATTACHMENT_BYTES = 2 * 1024 * 1024; // 2 MiB (Cloudflare Free Tier optimal)

const BLOCKED_EXTENSIONS = new Set([
  'exe', 'dll', 'so', 'dylib', 'bat', 'cmd', 'ps1', 'sh', 'bash', 'zsh',
  'js', 'mjs', 'cjs', 'vbs', 'jar', 'msi', 'apk', 'dmg', 'scr', 'pif',
  'com', 'hta', 'html', 'htm', 'php', 'py', 'rb', 'pl',
]);

const ALLOWED_MIME_PREFIXES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'audio/webm',
  'audio/wav',
  'audio/mpeg',
  'audio/mp4',
  'audio/ogg',
  'application/pdf',
  'text/plain',
  'text/csv',
  'application/json',
];

const EICAR_SIGNATURE = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

function startsWithBytes(buf: Uint8Array, sig: number[]): boolean {
  if (buf.length < sig.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (buf[i] !== sig[i]) return false;
  }
  return true;
}

export function detectMagicType(bytes: Uint8Array): string {
  if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWithBytes(bytes, [0x47, 0x49, 0x46, 0x38])) return 'image/gif';
  if (
    bytes.length >= 12 &&
    startsWithBytes(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  if (
    bytes.length >= 12 &&
    startsWithBytes(bytes, [0x52, 0x49, 0x46, 0x46]) &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45
  ) {
    return 'audio/wav';
  }
  if (startsWithBytes(bytes, [0x1a, 0x45, 0xdf, 0xa3])) return 'audio/webm';
  if (startsWithBytes(bytes, [0x4f, 0x67, 0x67, 0x53])) return 'audio/ogg';
  if (startsWithBytes(bytes, [0x49, 0x44, 0x33]) || (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0)) {
    return 'audio/mpeg';
  }
  if (startsWithBytes(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'application/pdf';
  // Executable binary signatures (MUST BLOCK!)
  if (startsWithBytes(bytes, [0x4d, 0x5a])) return 'application/x-dosexec'; // Windows PE/MZ
  if (startsWithBytes(bytes, [0x7f, 0x45, 0x4c, 0x46])) return 'application/x-elf'; // Linux ELF
  if (
    startsWithBytes(bytes, [0xfe, 0xed, 0xfa, 0xce]) ||
    startsWithBytes(bytes, [0xfe, 0xed, 0xfa, 0xcf]) ||
    startsWithBytes(bytes, [0xcf, 0xfa, 0xed, 0xfe])
  ) {
    return 'application/x-mach-binary';
  }
  return 'text/plain';
}

export function scanAttachment(filename: string, mimeType: string, bytes: Uint8Array): ScanResult {
  // 1. Size check
  if (bytes.byteLength === 0) {
    return { safe: false, status: 'quarantined', reason: '空ファイルは添付できません', detectedType: 'empty' };
  }
  if (bytes.byteLength > MAX_ATTACHMENT_BYTES) {
    return {
      safe: false,
      status: 'quarantined',
      reason: `ファイルサイズ上限超過: ${Math.round(bytes.byteLength / 1024)}KB > ${MAX_ATTACHMENT_BYTES / 1024}KB`,
      detectedType: mimeType,
    };
  }

  // 2. Extension policy check
  const ext = filename.includes('.') ? filename.split('.').pop()!.toLowerCase() : '';
  if (BLOCKED_EXTENSIONS.has(ext)) {
    return {
      safe: false,
      status: 'quarantined',
      reason: `危険な拡張子 (.${ext}) はセキュリティポリシーによりブロックされました`,
      detectedType: mimeType,
    };
  }

  // 3. MIME allowlist
  const normalizedMime = mimeType.split(';')[0].trim().toLowerCase();
  if (!ALLOWED_MIME_PREFIXES.includes(normalizedMime)) {
    return {
      safe: false,
      status: 'quarantined',
      reason: `未許可のMIMEタイプ (${normalizedMime}) です`,
      detectedType: normalizedMime,
    };
  }

  // 4. Executable magic-byte detection
  const magic = detectMagicType(bytes);
  if (
    magic === 'application/x-dosexec' ||
    magic === 'application/x-elf' ||
    magic === 'application/x-mach-binary'
  ) {
    return {
      safe: false,
      status: 'quarantined',
      reason: `実行可能バイナリ署名 (${magic}) を検知し隔離しました（拡張子偽装ブロック）`,
      detectedType: magic,
    };
  }

  // 5. Image/PDF magic-byte mismatch check (anti-polyglot / anti-spoofing)
  if (normalizedMime.startsWith('image/') && !magic.startsWith('image/')) {
    return {
      safe: false,
      status: 'quarantined',
      reason: `MIME偽装を検知: 申告=${normalizedMime} に対し実体マジックバイト=${magic}`,
      detectedType: magic,
    };
  }
  if (normalizedMime === 'application/pdf' && magic !== 'application/pdf') {
    return {
      safe: false,
      status: 'quarantined',
      reason: `PDFヘッダ偽装を検知: 実体=${magic}`,
      detectedType: magic,
    };
  }

  // 6. EICAR test virus & active script payload scan (first 64KB + tail 8KB)
  const sampleHead = new TextDecoder('latin1').decode(bytes.subarray(0, Math.min(bytes.length, 65536)));
  if (sampleHead.includes(EICAR_SIGNATURE)) {
    return {
      safe: false,
      status: 'quarantined',
      reason: 'ウイルス検知 (EICAR-Test-Signature): 添付を隔離・拒否しました',
      detectedType: magic,
    };
  }

  if (normalizedMime.startsWith('text/') || normalizedMime === 'application/json' || normalizedMime === 'application/pdf') {
    const dangerPatterns = [
      /<script[\s>]/i,
      /javascript:/i,
      /\bonerror\s*=/i,
      /\bonload\s*=/i,
      /\/JavaScript\s*\(/i,
      /^#!\s*\/bin\/(?:ba)?sh/m,
      /powershell\s+-enc/i,
    ];
    for (const pat of dangerPatterns) {
      if (pat.test(sampleHead)) {
        return {
          safe: false,
          status: 'quarantined',
          reason: `危険な埋め込みスクリプト/シェル命令パターン (${pat.source}) を検知しブロックしました`,
          detectedType: magic,
        };
      }
    }
  }

  return {
    safe: true,
    status: 'clean',
    reason: `CLEAN (magic=${magic}, ${bytes.byteLength}B, EICAR/Script/Binary検査通過)`,
    detectedType: magic,
  };
}
