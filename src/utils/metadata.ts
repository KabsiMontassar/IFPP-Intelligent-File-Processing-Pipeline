import path from 'path';

const MIME_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.xml': 'application/xml',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.tiff': 'image/tiff',
  '.mp4': 'video/mp4',
  '.avi': 'video/x-msvideo',
  '.mov': 'video/quicktime',
  '.wmv': 'video/x-ms-wmv',
  '.flv': 'video/x-flv',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.flac': 'audio/flac',
};

/** From the extension, because the type that a client announces can be missing or false. */
export const mimeTypeOf = (fileName: string): string =>
  MIME_TYPES[path.extname(fileName).toLowerCase()] || 'application/octet-stream';

// PostgreSQL refuses the null character, in text and in JSON
const clean = (text: string): string => text.replace(/\u0000/g, '');

export const toJson = (value: unknown): string =>
  JSON.stringify(value, (_key, item) => (typeof item === 'string' ? clean(item) : item));

/** Turns what Apache Tika reports into a row of file_metadata. A key that repeats comes as a list. */
export function toMetadataRow(metadata: Record<string, any>, text: string): Record<string, any> {
  const read = (...keys: string[]): string | undefined => {
    const value = keys.map((key) => metadata[key]).find((found) => found !== undefined);
    return value === undefined ? undefined : clean(String(Array.isArray(value) ? value.join(', ') : value));
  };
  const count = (...keys: string[]): number | undefined => {
    const value = parseInt(read(...keys) ?? '', 10);
    return Number.isNaN(value) ? undefined : value;
  };
  const date = (key: string): Date | undefined => {
    const value = new Date(read(key) ?? '');
    return Number.isNaN(value.getTime()) ? undefined : value;
  };
  const extracted = clean(text).trim();
  return {
    content_type: read('Content-Type')?.slice(0, 100),
    encoding: read('Content-Encoding')?.slice(0, 50),
    language: read('dc:language', 'language')?.slice(0, 10),
    title: read('dc:title', 'title'),
    author: read('dc:creator', 'Author')?.slice(0, 255),
    description: read('dc:description'),
    created_date: date('dcterms:created'),
    modified_date: date('dcterms:modified'),
    page_count: count('xmpTPg:NPages', 'meta:page-count'),
    word_count: extracted ? extracted.split(/\s+/).length : undefined,
    character_count: extracted.length || undefined,
    extracted_text: extracted || undefined,
    metadata_json: toJson(metadata),
  };
}
