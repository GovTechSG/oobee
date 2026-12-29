import { S3Client, PutObjectCommand, PutObjectCommandInput } from '@aws-sdk/client-s3';
import fs from 'fs';
import path from 'path';
import mime from 'mime-types';
import { consoleLogger } from '../logs.js';

const REGION = process.env.AWS_REGION || 'ap-southeast-1';
const s3Client = new S3Client({ region: REGION });

// S3 user metadata is sent over REST as x-amz-meta-* HTTP headers.
// To avoid request-header validation failures in the Node/AWS SDK path,
// normalize to printable ASCII before attaching metadata values.
const sanitizeS3MetadataValue = (value: string): string => {
  return value
    .normalize('NFKD') // e.g. "é" -> "e" + combining accent, "Ａ" -> "A"
    .replace(/[\u0300-\u036f]/g, '') // e.g. remove the combining accent from the decomposed "é"
    .replace(/[^\x20-\x7E]+/g, ' ') // e.g. "公益金" or emoji -> " "
    .replace(/\s+/g, ' ') // e.g. "Community   Chest \n" -> "Community Chest "
    .trim(); // e.g. " Homepage | Community Chest " -> "Homepage | Community Chest"
};

// asgard-0013 (2026-10-09 scan): siteName is the scanned page's <title>, so it
// is attacker-controlled. Drop HTML metacharacters and cap the length, so a
// consumer that renders S3 metadata without escaping can't be handed markup.
// "&" becomes "and" to keep titles like "Arts & Culture" readable.
//
// asgard-0007 (2026-10-09 re-scan): normalize BEFORE stripping metacharacters.
// NFKD decomposes fullwidth/compatibility Unicode (e.g. "＜" U+FF1C -> "<",
// "＞" U+FF1E -> ">", "＂" U+FF02 -> '"') into their ASCII equivalents. The
// previous order stripped <>"'` first, then normalized — so a title using
// fullwidth variants sailed through the strip untouched and only became a
// literal <script> etc. afterward, inside sanitizeS3MetadataValue. Running
// sanitizeS3MetadataValue (which normalizes) first means every ASCII
// metacharacter, including ones produced by decomposition, is stripped by
// the second pass below.
const stripSiteNameMetachars = (value: string): string =>
  value
    .replace(/&/g, ' and ')
    .replace(/[<>"'`]/g, '')
    .replace(/\s+/g, ' ') // collapse whitespace introduced by " and " / the strip above
    .trim();

// Max UTF-8 bytes of a non-Latin site name before base64 (~400 ASCII chars
// after encoding), keeping well inside S3's 2 KB total user-metadata limit.
const SITE_NAME_MAX_UTF8_BYTES = 300;

const truncateUtf8 = (value: string, maxBytes: number): string => {
  let out = '';
  let bytes = 0;
  for (const ch of value) {
    // iterate by code point so a multi-byte char is never split
    const len = Buffer.byteLength(ch, 'utf8');
    if (bytes + len > maxBytes) break;
    out += ch;
    bytes += len;
  }
  return out;
};

// Titles in non-Latin scripts (CJK, Thai, Devanagari, Tamil, Arabic, ...) have
// no ASCII transliteration and would collapse to empty under the ASCII-only
// sanitizer. For those, emit an RFC 2047 encoded-word (=?UTF-8?B?<base64>?=):
// pure ASCII (header-safe, no HTML metacharacters possible), and the same
// format S3 itself uses when returning non-ASCII metadata, so consumers can
// decode it with any standard MIME header decoder.
export const sanitizeSiteNameMetadata = (value: string): string => {
  const raw = String(value ?? '');
  const ascii = stripSiteNameMetachars(sanitizeS3MetadataValue(raw)).slice(0, 256);

  const decomposed = raw.normalize('NFKD').replace(/\p{M}/gu, '');
  const losesLettersInAscii = /[^\x00-\x7F]/.test(decomposed.replace(/[^\p{L}\p{N}]/gu, ''));
  if (!losesLettersInAscii) return ascii;

  // NFKC folds fullwidth "＜" etc. to ASCII before the metachar strip
  // (asgard-0007), while keeping CJK and other scripts composed.
  const unicode = truncateUtf8(
    stripSiteNameMetachars(raw.normalize('NFKC').replace(/[\p{C}]/gu, ' ')),
    SITE_NAME_MAX_UTF8_BYTES,
  );
  if (!unicode) return ascii;
  return `=?UTF-8?B?${Buffer.from(unicode, 'utf8').toString('base64')}?=`;
};

export interface UploadedFileInfo {
  filename: string;
  s3Path: string;
  uploadedUrl: string;
}

export interface ScanMetadata {
  scanId: string;
  userId: string;
  email: string;
  messageId?: string;
  amplitudeUserId?: string;
  deviceId?: string;
  orgId?: string;
  userRole?: string;
  siteName?: string;
  durationExceeded?: string;
}

export const uploadFileToS3 = async (
  localFilePath: string,
  s3Key: string,
  metadata?: Record<string, string>,
): Promise<string> => {
  // asgard-0008 (2026-10-10 re-scan): fs.readFileSync loaded the entire file
  // into memory before upload. Report artifacts (summary.html, report.csv,
  // zip bundles) can be large, and with `uploadFolderToS3` previously firing
  // every file upload concurrently via Promise.all, a scan with many/large
  // files could hold several full file buffers in memory simultaneously.
  // Stream the file instead — @aws-sdk/client-s3's PutObjectCommand accepts
  // a Node Readable as Body and streams it to S3 without buffering the
  // whole file in process memory.
  const fileStream = fs.createReadStream(localFilePath);
  const detectedType = mime.lookup(localFilePath) || 'application/octet-stream';
  // Captured page DOMs are raw scanned-site markup; served as text/html from
  // the report origin they would run the scanned site's scripts there.
  const isCapturedMarkup =
    /(^|\/)pageDOMs\//.test(s3Key) && /(html|xml|svg)/i.test(String(detectedType));
  const contentType = isCapturedMarkup ? 'text/plain; charset=utf-8' : detectedType;
  const { size: contentLength } = fs.statSync(localFilePath);

  const uploadParams: PutObjectCommandInput = {
    Bucket: process.env.S3_BUCKET_NAME,
    Key: s3Key,
    Body: fileStream,
    ContentType: contentType,
    ...(isCapturedMarkup && { ContentDisposition: 'attachment' }),
    ContentLength: contentLength,
    ...(metadata && { Metadata: metadata }),
  };

  const command = new PutObjectCommand(uploadParams);
  await s3Client.send(command);

  const uploadedUrl = process.env.CLOUDFRONT_BASE_URL
    ? `${process.env.CLOUDFRONT_BASE_URL}/${s3Key}`
    : `https://${process.env.S3_BUCKET_NAME}.s3.${REGION}.amazonaws.com/${s3Key}`;

  return uploadedUrl;
};


function getAllFiles(dir: string, rootDir: string): string[] {
  const entries = fs.readdirSync(dir, { withFileTypes: true });

  return entries.reduce((files: string[], entry) => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      return files.concat(getAllFiles(fullPath, rootDir));
    }
    const relativePath = path.relative(rootDir, fullPath);
    return files.concat(relativePath);
  }, []);
}

export const uploadFolderToS3 = async (
  localFolderPath: string,
  s3Prefix: string,
  scanMetadata: ScanMetadata,
): Promise<UploadedFileInfo[]> => {
  const uploadedFiles: UploadedFileInfo[] = [];
  const files = getAllFiles(localFolderPath, localFolderPath);
  const allowedFileExtRegex = /\.(html|csv|pdf|zip)$/;

  const metadata: Record<string, string> = {
    scanid: sanitizeS3MetadataValue(scanMetadata.scanId),
    userid: sanitizeS3MetadataValue(scanMetadata.userId),
    useremail: sanitizeS3MetadataValue(scanMetadata.email),
  };

  // Add optional metadata fields if present
  if (scanMetadata.messageId) {
    metadata.messageid = sanitizeS3MetadataValue(scanMetadata.messageId);
  }
  if (scanMetadata.amplitudeUserId) {
    metadata.amplitudeuserid = sanitizeS3MetadataValue(scanMetadata.amplitudeUserId);
  }
  if (scanMetadata.deviceId) {
    metadata.deviceid = sanitizeS3MetadataValue(scanMetadata.deviceId);
  }
  if (scanMetadata.orgId) {
    metadata.orgid = sanitizeS3MetadataValue(scanMetadata.orgId);
  }
  if (scanMetadata.userRole) {
    metadata.userrole = sanitizeS3MetadataValue(scanMetadata.userRole);
  }
  if (scanMetadata.siteName) {
    metadata.sitename = sanitizeSiteNameMetadata(scanMetadata.siteName);
  }
  if (scanMetadata.durationExceeded !== undefined) {
    metadata.durationexceeded = sanitizeS3MetadataValue(scanMetadata.durationExceeded);
  }

  consoleLogger.info(`Uploading ${files.length} files to S3...`);

  // asgard-0008 (2026-10-10 re-scan): files.map(...) + Promise.all fired every
  // file's upload concurrently with no cap. Scans producing hundreds of
  // screenshots/DOM captures could open hundreds of simultaneous S3 PUT
  // streams, exhausting file descriptors and outbound connections. Upload in
  // bounded-size batches instead; each batch completes before the next
  // starts, same as pdfScanFunc's chunked `pMap`-style processing elsewhere
  // in this codebase.
  const S3_UPLOAD_CONCURRENCY = 5;

  const uploadOne = async (relativePath: string): Promise<UploadedFileInfo | null> => {
    const fullPath = path.join(localFolderPath, relativePath);
    const s3Path = `${s3Prefix}/${relativePath.replace(/\\/g, '/')}`;

    try {
      const uploadedUrl = await uploadFileToS3(fullPath, s3Path, metadata);

      consoleLogger.info(`Uploaded: ${relativePath}`);

      if (allowedFileExtRegex.test(relativePath)) {
        return {
          filename: relativePath,
          s3Path,
          uploadedUrl,
        };
      }
      return null;
    } catch (err) {
      const e = err as Error;
      consoleLogger.error(`Failed to upload ${relativePath}: ${e.message}`);
      throw new Error(`Failed to upload files to S3: ${e.message}`);
    }
  };

  for (let i = 0; i < files.length; i += S3_UPLOAD_CONCURRENCY) {
    const batch = files.slice(i, i + S3_UPLOAD_CONCURRENCY);
    // eslint-disable-next-line no-await-in-loop
    const results = await Promise.all(batch.map(uploadOne));
    uploadedFiles.push(...results.filter((file): file is UploadedFileInfo => file !== null));
  }

  consoleLogger.info(`Successfully uploaded ${uploadedFiles.length} files to S3 at ${s3Prefix}`);

  return uploadedFiles;
};


export const isS3UploadEnabled = (): boolean => {
  return !!(
    process.env.S3_BUCKET_NAME &&
    process.env.OOBEE_SCAN_ID &&
    process.env.OOBEE_USER_ID &&
    process.env.OOBEE_USER_EMAIL
  );
};

export const getS3MetadataFromEnv = (
  siteName: string | undefined,
  durationExceeded: boolean,
): ScanMetadata | null => {
  const scanId = process.env.OOBEE_SCAN_ID;
  const userId = process.env.OOBEE_USER_ID;
  const email = process.env.OOBEE_USER_EMAIL;

  if (!scanId || !userId || !email) {
    return null;
  }

  return {
    scanId,
    userId,
    email,
    messageId: process.env.OOBEE_MESSAGE_ID,
    amplitudeUserId: process.env.OOBEE_AMPLITUDE_USER_ID,
    deviceId: process.env.OOBEE_DEVICE_ID,
    orgId: process.env.OOBEE_ORG_ID,
    userRole: process.env.OOBEE_USER_ROLE,
    siteName,
    durationExceeded: durationExceeded ? 'true' : undefined,
  };
};

export const getS3UploadPrefix = (): string | null => {
  const scanId = process.env.OOBEE_SCAN_ID;
  const userId = process.env.OOBEE_USER_ID;

  if (!scanId || !userId) {
    return null;
  }

  return `users/${userId}/scans/${scanId}`;
};
