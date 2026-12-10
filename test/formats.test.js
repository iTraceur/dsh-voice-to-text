import test from 'node:test';
import assert from 'node:assert/strict';
import { OUTPUT_FORMATS } from '../src/shared/constants.js';
import { render, renderSrt, splitCues } from '../src/shared/formats.js';

/** Minimal segment without word timings (clause time falls back to proportional). */
function seg(text, start = 0, end = 4) {
  return /** @type {any} */ ({ start, end, text, words: undefined, speaker: undefined });
}

/** Minimal transcript: one speaker, two segments. */
function mini() {
  return /** @type {any} */ ({
    input: { name: 'a.wav', durationSeconds: 4 },
    engine: { provider: 'paraformer', model: 'paraformer-v2', diarization: null },
    segments: [
      { start: 0, end: 2, text: '你好世界', speaker: 'spk_0', words: undefined },
      { start: 2, end: 4, text: 'Hello there', speaker: 'spk_0', words: undefined },
    ],
    speakers: [{ id: 'spk_0', name: '', label: '说话人 1' }],
  });
}

test('splitCues re-inserts the space the source had between English clauses', () => {
  // 4s duration forces the clause path even with a generous width budget.
  const cues = splitCues(seg('Hello, world. This is fine.'), { maxSeconds: 2, maxLineChars: 40 });
  assert.deepEqual(cues.map((c) => c.text), ['Hello, world.', 'This is fine.']);
});

test('splitCues does not inject spaces into Chinese clause joins', () => {
  const cues = splitCues(seg('今天。明天。'), { maxSeconds: 5, maxLineChars: 40 });
  assert.deepEqual(cues.map((c) => c.text), ['今天。明天。']);
});

test('renderSrt numbers cues and formats SRT clocks', () => {
  const srt = renderSrt(mini());
  assert.match(srt, /^1\n00:00:00,000 --> 00:00:02,000\n/m);
  assert.match(srt, /^2\n00:00:02,000 --> 00:00:04,000\n/m);
  assert.ok(srt.includes('你好世界') && srt.includes('Hello there'));
});

test('renderSrt applies the speaker prefix exactly once in both template styles', () => {
  const bracket = renderSrt(mini(), { speakerPrefix: '[name]: ' });
  assert.ok(bracket.includes('[说话人 1]: 你好世界'));
  const plain = renderSrt(mini(), { speakerPrefix: 'name: ' });
  assert.ok(plain.includes('说话人 1: Hello there'));
  assert.ok(!plain.includes('说话人 1: 说话人 1'));
});

test('renderTxt honors the timestamps switch', () => {
  const t = mini();
  assert.match(render('txt', t), /^\[00:00:00\] 说话人 1: /m);
  const plain = render('txt', t, { timestamps: 'none' });
  assert.ok(!plain.includes('['));
  assert.ok(plain.includes('说话人 1: 你好世界'));
});

test('renderSrt honors an empty speaker prefix (no speaker label)', () => {
  const srt = renderSrt(mini(), { speakerPrefix: '' });
  assert.ok(srt.includes('\n你好世界\n'));
  assert.ok(!srt.includes('说话人 1'));
});

test('render dispatches every supported format with non-empty output', () => {
  const t = mini();
  for (const f of OUTPUT_FORMATS) {
    const out = render(f, t);
    assert.ok(typeof out === 'string' && out.length > 0, `format ${f} rendered empty`);
  }
  const json = JSON.parse(render('json', t));
  assert.equal(json.segments.length, 2);
});
