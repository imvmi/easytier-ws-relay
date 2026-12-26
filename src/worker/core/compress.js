import zlib from 'zlib';
import { MAX_DECOMPRESSED_BYTES } from './constants.js';

const hasZlib = !!(zlib && typeof zlib.gzipSync === 'function' && typeof zlib.gunzipSync === 'function');

export function gzipMaybe(data) {
  if (hasZlib) {
    return zlib.gzipSync(data);
  }
  console.warn('zlib.gzipSync unavailable; returning original data');
  return data;
}

export function gunzipMaybe(data) {
  if (hasZlib) {
    // maxOutputLength bounds a decompression bomb: a tiny gzip payload can otherwise
    // inflate ~1000x and OOM/block the isolate. gunzipSync throws if the cap is exceeded,
    // and callers drop the packet on throw.
    return zlib.gunzipSync(data, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
  }
  console.warn('zlib.gunzipSync unavailable; returning original data');
  return data;
}

export function isCompressionAvailable() {
  return hasZlib;
}
