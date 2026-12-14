import { describe, expect, it } from 'vitest';
import { pickPrefetchFiles, PREFETCH_FILE_MAX_BYTES, PREFETCH_MAX_FILES } from './attachmentPrefetch';

const row = (id: string, sizeBytes: number) => ({ id, fileName: `${id}.bin`, mimeType: null, sizeBytes, sha256: null }) as any;

describe('pickPrefetchFiles', () => {
  it('skips empty and oversized files and puts small ones first', () => {
    const picked = pickPrefetchFiles([row('big', PREFETCH_FILE_MAX_BYTES + 1), row('zero', 0), row('b', 20), row('a', 10)]);
    expect(picked.map((f) => f.attachmentId)).toEqual(['a', 'b']);
  });

  it('caps the number of files', () => {
    const rows = Array.from({ length: PREFETCH_MAX_FILES + 5 }, (_, i) => row(`f${i}`, 1 + i));
    expect(pickPrefetchFiles(rows)).toHaveLength(PREFETCH_MAX_FILES);
  });
});
