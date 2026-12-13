import { describe, expect, it } from 'vitest';
import { JOB_RESULT_FIELD_LIMIT, compactJobResult } from './workerApiBody';

const big = (n: number) => 'x'.repeat(n);

describe('compactJobResult', () => {
  it('leaves an ordinary result exactly as it was', () => {
    const payload = { status: 'succeeded', summary: 'ok', patch: 'diff --git a b', fileOps: [{ op: 'upsert', path: 'a.md', content: 'hello' }] };
    expect(compactJobResult(payload)).toEqual(payload);
  });

  it('replaces the heavy copies of the diff with a note and marks the result as compacted', () => {
    const payload = {
      status: 'succeeded',
      patch: big(JOB_RESULT_FIELD_LIMIT + 10),
      patchBase64: big(JOB_RESULT_FIELD_LIMIT * 2),
      fileOps: [
        { op: 'upsert', path: 'video.mp4', contentBase64: big(JOB_RESULT_FIELD_LIMIT + 1), encoding: 'base64' },
        { op: 'upsert', path: 'notes.md', content: 'small' },
        { op: 'delete', path: 'old.png' },
      ],
    };
    const out = compactJobResult(payload) as any;
    expect(out.patch).toMatch(/^\[omitted: \d+ bytes/);
    expect(out.patchBase64).toMatch(/omitted/);
    expect(out.fileOps[0]).toMatchObject({ op: 'upsert', path: 'video.mp4', encoding: 'base64' });
    expect(out.fileOps[0].contentBase64).toMatch(/omitted/);
    expect(out.fileOps[1].content).toBe('small');
    expect(out.fileOps[2]).toEqual({ op: 'delete', path: 'old.png' });
    expect(out.resultCompacted).toBe(true);
    expect(out.status).toBe('succeeded');
    // the result that killed two proposals was ~290 MB of JSON; what is stored now is a few hundred bytes
    expect(JSON.stringify(out).length).toBeLessThan(2000);
    // and the caller's object is not mutated: the diff row is built from the original
    expect(payload.patch.length).toBeGreaterThan(JOB_RESULT_FIELD_LIMIT);
  });

  it('survives a result that is not an object', () => {
    expect(compactJobResult(null)).toEqual({});
    expect(compactJobResult('x')).toEqual({});
  });
});
