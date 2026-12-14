import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guessLanguage, alignSegmentsToTurns, buildChunks, buildUnits, charTimeMap, filterHallucinations, groupSpeakerTurns, groupWords, mergeAdjacentSentences, normalizeTurns, renumberSpeakers, sentencesFromWords, smoothTimestamps, smoothTurns, syntheticTimestamps, wordsFromTokens } from '../src/shared/align.js';

const vad = (...pairs) => pairs.map(([start, end]) => ({ start, end }));

test('normalizeTurns sorts, clamps and drops empty turns', () => {
  const out = normalizeTurns([{ start: 5, end: 3, speaker: 'spk_1' }, { start: 1, end: 4, speaker: 'spk_1' }, { start: 0, end: 2, speaker: 'spk_0' }]);
  assert.deepEqual(out, [{ start: 0, end: 2, speaker: 'spk_0' }, { start: 1, end: 4, speaker: 'spk_1' }]);
});

test('buildUnits without turns yields one speaker and padded slices', () => {
  const units = buildUnits(vad([0.5, 3], [10, 12]), [], { maxSeconds: 20, padSeconds: 0.2, minSeconds: 0.3, mergeGapSeconds: 0.5, durationSeconds: 15 });
  assert.equal(units.length, 2);
  assert.deepEqual(units[0], { start: 0.5, end: 3, sliceStart: 0.3, sliceEnd: 3.2, speaker: 'spk_0' });
  assert.equal(units[1].sliceEnd, 12.2);
  assert.ok(units.every((u) => u.speaker === 'spk_0'));
});

test('buildUnits keeps VAD speech that no turn covers, under the nearest speaker', () => {
  const turns = [{ start: 5, end: 10, speaker: 'spk_1' }, { start: 12, end: 30, speaker: 'spk_2' }];
  assert.equal(buildUnits(vad([1, 2]), turns)[0].speaker, 'spk_1'); // before every turn → next speaker
  assert.equal(buildUnits(vad([10.4, 11.4]), turns)[0].speaker, 'spk_1'); // between turns → previous speaker
  assert.equal(buildUnits(vad([40, 41]), turns)[0].speaker, 'spk_2'); // after every turn → previous speaker
});

test('buildUnits merges same-speaker pieces across short gaps and keeps speakers apart', () => {
  const turns = [{ start: 0, end: 5, speaker: 'spk_0' }, { start: 5, end: 10, speaker: 'spk_1' }];
  const units = buildUnits(vad([0, 1], [1.3, 2], [2.2, 4.5], [5.5, 8], [8.2, 9.5]), turns, { padSeconds: 0.5, mergeGapSeconds: 0.5, minSeconds: 0.3 });
  assert.equal(units.length, 2);
  assert.equal(units[0].speaker, 'spk_0');
  assert.equal(units[0].start, 0);
  assert.equal(units[0].end, 4.5);
  // padding never crosses into the other speaker's turn
  assert.equal(units[0].sliceEnd, 4.5);
  assert.equal(units[1].sliceStart, 5.5);
  assert.equal(units[1].speaker, 'spk_1');
});

test('buildUnits splits over-long groups at the widest silence', () => {
  const units = buildUnits(vad([0, 15], [15.4, 30], [30.4, 31]), [], { maxSeconds: 20, minSeconds: 0.3, padSeconds: 0 });
  assert.equal(units.length, 2);
  assert.ok(units.every((u) => u.end - u.start <= 20.01));
  assert.equal(units[0].end, 15);
  assert.equal(units[1].start, 15.4);
});

test('alignSegmentsToTurns picks the dominant speaker and flags straddling sentences', () => {
  const turns = [{ start: 0, end: 10, speaker: 'spk_0' }, { start: 10, end: 20, speaker: 'spk_1' }];
  const out = alignSegmentsToTurns([{ start: 1, end: 4, text: 'a' }, { start: 8, end: 12, text: 'b' }, { start: 9, end: 11, text: 'c' }, { start: 30, end: 31, text: 'far' }], turns);
  assert.equal(out[0].speaker, 'spk_0');
  assert.equal(out[0].ambiguous, false);
  assert.equal(out[1].speaker, 'spk_0');
  assert.equal(out[1].ambiguous, true); // 2 s in each turn → second/total = 0.5 ≥ 0.4
  assert.equal(out[2].ambiguous, true);
  assert.equal(out[3].speaker, 'spk_1'); // nearest turn by distance
});

test('wordsFromTokens joins BPE continuation pieces', () => {
  const words = wordsFromTokens(['ye@@', 'ster@@', 'day', '今', '天'], [0.0, 0.1, 0.2, 0.5, 0.6]);
  assert.deepEqual(words.map((w) => w.w), ['yesterday', '今', '天']);
  assert.equal(words[0].s, 0);
  assert.equal(words[0].e, 0.5);
});

test('groupWords keeps words together up to maxSeconds', () => {
  const words = Array.from({ length: 30 }, (_, i) => ({ w: `w${i}`, s: i * 0.4, e: i * 0.4 + 0.3 }));
  const groups = groupWords(words, { maxSeconds: 5 });
  assert.ok(groups.length >= 2);
  assert.equal(groups.flat().length, 30);
});

test('sentencesFromWords splits on punctuation and keeps word timings', () => {
  const words = [{ w: '今天', s: 0, e: 0.4 }, { w: '天气', s: 0.4, e: 0.9 }, { w: '很', s: 0.9, e: 1.1 }, { w: '好', s: 1.1, e: 1.4 }, { w: '我们', s: 1.6, e: 2.0 }, { w: '出发', s: 2.0, e: 2.5 }];
  const out = sentencesFromWords(words, '今天天气很好。我们出发。', { maxSeconds: 15 });
  assert.equal(out.length, 2);
  assert.equal(out[0].text, '今天天气很好。');
  assert.equal(out[0].start, 0);
  assert.equal(out[0].end, 1.4);
  assert.equal(out[1].text, '我们出发。');
  assert.equal(out[1].words.length, 2);
});

test('sentencesFromWords tolerates a rewritten single-character word start', () => {
  const words = [{ w: '三', s: 0, e: 0.3 }, { w: '个', s: 0.3, e: 0.5 }, { w: '人', s: 0.5, e: 0.8 }];
  const out = sentencesFromWords(words, '3个人。', { maxSeconds: 15 });
  assert.equal(out.length, 1);
  assert.equal(out[0].text, '3个人。');
  assert.equal(out[0].words.length, 3);
});

test('sentencesFromWords falls back to raw words when the punctuated text ends early', () => {
  const words = [{ w: '今天', s: 0, e: 0.4 }, { w: '天气', s: 0.4, e: 0.9 }, { w: '很', s: 0.9, e: 1.1 }, { w: '好', s: 1.1, e: 1.4 }, { w: '我们', s: 1.6, e: 2.0 }, { w: '出发', s: 2.0, e: 2.5 }];
  const out = sentencesFromWords(words, '今天天气很好。', { maxSeconds: 15 });
  assert.equal(out.length, 1);
  assert.equal(out[0].text, '今天天气很好我们出发');
  assert.equal(out[0].words.length, 6);
  assert.equal(out[0].end, 2.5);
});

test('sentencesFromWords falls back to raw words on a multi-character word-start rewrite', () => {
  const words = [{ w: '你好', s: 0, e: 0.6 }, { w: '世界', s: 0.8, e: 1.4 }];
  const out = sentencesFromWords(words, '尼好啊。', { maxSeconds: 15 });
  assert.equal(out.length, 1);
  assert.equal(out[0].text, '你好世界');
  assert.equal(out[0].words.length, 2);
  assert.equal(out[0].end, 1.4);
});

test('sentencesFromWords never drops words when the punctuated text is empty', () => {
  const words = [{ w: '你好', s: 0, e: 0.6 }, { w: '世界', s: 0.8, e: 1.4 }];
  const out = sentencesFromWords(words, '', { maxSeconds: 15 });
  assert.equal(out.length, 1);
  assert.equal(out[0].text, '你好世界');
  assert.equal(out[0].words.length, 2);
});

test('charTimeMap gives every character a time, inheriting for punctuation', () => {
  const words = [{ w: 'ab', s: 0, e: 1 }, { w: 'cd', s: 1.2, e: 2 }];
  const m = charTimeMap('ab, cd', words);
  assert.equal(m.starts.length, 6);
  assert.equal(m.starts[0], 0);
  assert.equal(m.starts[2], 1); // comma inherits the end of the previous word
  assert.equal(m.starts[4], 1.2);
  assert.equal(m.ends[5], 2);
});

test('buildChunks produces long single-speaker chunks', () => {
  const turns = [{ start: 0, end: 100, speaker: 'spk_0' }];
  const chunks = buildChunks(vad([0, 12], [12.5, 40], [41, 70]), turns, { maxSeconds: 30, mergeGapSeconds: 1 });
  assert.ok(chunks.length >= 2);
  assert.ok(chunks.every((c) => c.end - c.start <= 30.01));
  assert.ok(chunks.every((c) => c.start >= 0 && c.end > c.start));
});

test('filterHallucinations drops listed phrases and repeated lines', () => {
  const segs = [
    { start: 0, end: 1, text: '字幕由Amara.org社区提供' },
    { start: 1, end: 2, text: '谢谢观看' }, { start: 2, end: 3, text: '谢谢观看' }, { start: 3, end: 4, text: '谢谢观看。' }, { start: 4, end: 5, text: '谢谢观看' }, { start: 5, end: 6, text: '谢谢观看' },
    { start: 6, end: 7, text: 'hello' },
  ];
  // Phrase matching is EXACT on the punctuation-stripped text: a sentence merely containing the
  // phrase (like the Amara credit line) survives — only a segment that IS the phrase is dropped.
  const out = filterHallucinations(segs, { phrases: ['Amara.org'], repeatLimit: 4 });
  assert.deepEqual(out.map((s) => s.text), ['字幕由Amara.org社区提供', 'hello']);
});

test('smoothTimestamps removes small overlaps; renumberSpeakers numbers by first appearance', () => {
  const out = smoothTimestamps([{ start: 0, end: 2.2, text: 'a' }, { start: 2, end: 4, text: 'b' }]);
  assert.equal(out[0].end, 2.1);
  assert.equal(out[1].start, 2.1);
  const { renumber, order } = renumberSpeakers([{ speaker: 'spk_7' }, { speaker: 'spk_3' }, { speaker: 'spk_7' }]);
  assert.deepEqual(order, ['spk_7', 'spk_3']);
  assert.equal(renumber('spk_7'), 'spk_0');
  assert.equal(renumber('spk_3'), 'spk_1');
});

test('smoothTurns folds brief turns into their longer neighbour and merges runs', () => {
  const turns = [
    { start: 0, end: 3.25, speaker: 'spk_0' }, { start: 2.04, end: 2.38, speaker: 'spk_1' }, { start: 4.54, end: 9.87, speaker: 'spk_1' },
    { start: 11.1, end: 14.48, speaker: 'spk_0' }, { start: 15.69, end: 16.0, speaker: 'spk_1' }, { start: 16.1, end: 21.16, speaker: 'spk_1' },
  ];
  const out = smoothTurns(turns);
  assert.deepEqual(out, [{ start: 0, end: 3.25, speaker: 'spk_0' }, { start: 4.54, end: 9.87, speaker: 'spk_1' }, { start: 11.1, end: 14.48, speaker: 'spk_0' }, { start: 15.69, end: 21.16, speaker: 'spk_1' }]);
});

test('buildChunks never merges across a speaker boundary and respects the limit', async () => {
  const { buildChunks } = await import('../src/shared/align.js');
  const spans = [{ start: 0.17, end: 5.48 }, { start: 6.73, end: 12.23 }, { start: 13.35, end: 15.82 }, { start: 17.01, end: 22.92 }, { start: 24.97, end: 28.51 }];
  const turns = [{ start: 0.17, end: 6, speaker: 'spk_0' }, { start: 6, end: 12.9, speaker: 'spk_1' }, { start: 12.9, end: 16.5, speaker: 'spk_0' }, { start: 16.5, end: 23.8, speaker: 'spk_1' }, { start: 23.8, end: 28.51, speaker: 'spk_0' }];
  const chunks = buildChunks(spans, turns, { maxSeconds: 30, mergeGapSeconds: 1 });
  // Every turn boundary (6, 12.9, 16.5, 23.8) falls between two spans, so no two spans may be merged.
  assert.deepEqual(chunks.map((c) => [c.start, c.end]), spans.map((x) => [x.start, x.end]));
  // Without turns the spans merge until the 20 s limit is reached.
  const merged = buildChunks(spans, [], { maxSeconds: 20, mergeGapSeconds: 1.5 });
  assert.deepEqual(merged.map((c) => [c.start, c.end]), [[0.17, 15.82], [17.01, 28.51]]);
  const long = buildChunks([{ start: 0, end: 70 }], [], { maxSeconds: 30 });
  assert.deepEqual(long.map((c) => c.end - c.start), [30, 30, 10]);
});

test('guessLanguage pins only confident scripts', () => {
  assert.equal(guessLanguage('Hello everyone, welcome to the weekly project meeting. It is good to see you.'), 'en');
  assert.equal(guessLanguage('大家好，今天我们来讨论一下语音转写的开发进度。'), 'zh');
  assert.equal(guessLanguage('让我开始 with the status of the speech'), 'zh');
  assert.equal(guessLanguage('こんにちは、今日は会議を始めます。'), 'ja');
  assert.equal(guessLanguage('안녕하세요, 오늘 회의를 시작하겠습니다.'), 'ko');
  // Spanish / French keep per-unit auto detection: no English function words, no CJK.
  assert.equal(guessLanguage('Bienvenue à tous, aujourd\'hui nous allons parler du projet.'), undefined);
  assert.equal(guessLanguage('Hola a todos, vamos a empezar con la reunión de hoy.'), undefined);
  assert.equal(guessLanguage('OK.'), undefined);
});

test('syntheticTimestamps spreads tokens evenly when a build returns none', () => {
  const ts = syntheticTimestamps(['今', '天', '很', '好'], 0, 8);
  assert.equal(ts.length, 4);
  assert.equal(ts[0], 0);
  // 4 tokens of 1 char over 8s: starts at 0, 2, 4, 6.
  assert.deepEqual(ts, [0, 2, 4, 6]);
  // Mixed-length tokens weight by character count; the last token still starts before the end.
  const mixed = syntheticTimestamps(['hel@@', 'lo', '世', '界'], 10, 20); // 3+2+1+1 = 7 chars
  assert.ok(Math.abs(mixed[1] - 10 - (30 / 7)) < 1e-9 && Math.abs(mixed[2] - 10 - (50 / 7)) < 1e-9 && Math.abs(mixed[3] - 10 - (60 / 7)) < 1e-9);
  // Degenerate slices stay bounded.
  assert.deepEqual(syntheticTimestamps(['一'], 5, 5), [5]);
  assert.deepEqual(syntheticTimestamps([], 0, 9), []);
});

test('smoothTurns short-turn rule: greeting follows the temporally closer long neighbour', () => {
  // A: 0-10 (long), brief greeting 10.2-11.4 (1.2s), B: 40-50 (long). The greeting is much
  // closer to A, so it joins A even though B is the longer neighbour.
  const turns = [
    { start: 0, end: 10, speaker: 's0' },
    { start: 10.2, end: 11.4, speaker: 's1' },
    { start: 40, end: 50, speaker: 's2' },
  ];
  const out = smoothTurns(turns, { minTurnSeconds: 0.8, shortTurnSeconds: 1.5 });
  assert.equal(out.length, 2);
  assert.equal(out[0].speaker, 's0');
  assert.equal(out[0].end, 11.4);
  assert.equal(out[1].speaker, 's2');
});

test('smoothTurns short-turn rule: only trusts neighbours long enough (>= 3s)', () => {
  // A: 0-2 (short neighbour), greeting 2.2-3.4, B: 30-40 (long). Closer neighbour A is too
  // short to be trusted, so the greeting joins B.
  const turns = [
    { start: 0, end: 2, speaker: 's0' },
    { start: 2.2, end: 3.4, speaker: 's1' },
    { start: 30, end: 40, speaker: 's2' },
  ];
  const out = smoothTurns(turns, { minTurnSeconds: 0.8, shortTurnSeconds: 1.5 });
  assert.equal(out[0].speaker, 's0');
  assert.equal(out[1].speaker, 's2');
});

test('smoothTurns keeps the legacy longer-neighbour rule below minTurnSeconds', () => {
  // 0.5s turn between a 4s and a 6s neighbour takes the longer one (old behaviour).
  const turns = [
    { start: 0, end: 4, speaker: 's0' },
    { start: 4.2, end: 4.7, speaker: 's1' },
    { start: 4.9, end: 10.9, speaker: 's2' },
  ];
  const out = smoothTurns(turns, { minTurnSeconds: 0.8, shortTurnSeconds: 1.5 });
  // The brief turn joins s2 (longer neighbour); the s0 span stays separate (different speaker).
  assert.equal(out.length, 2);
  assert.equal(out[0].speaker, 's0');
  assert.equal(out[1].speaker, 's2');
  assert.equal(out[1].start, 4.2);
});

test('smoothTurns shortTurnSeconds: 0 disables all short-turn smoothing', () => {
  // The 0.5s turn is exactly what the legacy rule would reassign, but with shortTurnSeconds 0
  // (len >= 0 is always true) every turn keeps its original speaker untouched.
  const turns = [
    { start: 0, end: 4, speaker: 's0' },
    { start: 4.2, end: 4.7, speaker: 's1' },
    { start: 4.9, end: 10.9, speaker: 's2' },
  ];
  const out = smoothTurns(turns, { minTurnSeconds: 0.8, shortTurnSeconds: 0 });
  assert.equal(out.length, 3);
  assert.deepEqual(out.map((t) => t.speaker), ['s0', 's1', 's2']);
});

test('smoothTurns short-turn rule: a containing neighbour wins via gp = -1', () => {
  // The greeting sits inside the 8s A turn: gp is clamped to -1 (contained), so A is the closer
  // neighbour and wins — even though B is longer (the legacy longer-neighbour rule would pick B).
  const turns = [
    { start: 0, end: 8, speaker: 's0' },
    { start: 2, end: 3, speaker: 's1' },
    { start: 9, end: 20, speaker: 's2' },
  ];
  const out = smoothTurns(turns, { minTurnSeconds: 0.8, shortTurnSeconds: 1.5 });
  assert.equal(out.length, 2);
  assert.equal(out[0].speaker, 's0');
  assert.equal(out[0].end, 8);
  assert.equal(out[1].speaker, 's2');
});

// —— mergeAdjacent 内核之 mergeAdjacentSentences(句子完整性合并)——

test('mergeAdjacentSentences 合并同 speaker 的断句片段并拼接文本', () => {
  const out = mergeAdjacentSentences([
    { start: 0, end: 2, speaker: 'spk_0', text: '今天天气' },
    { start: 2.5, end: 3.5, speaker: 'spk_0', text: '真的很好' },
  ]);
  // 文本直接拼接,end 取两段最大值;两段都无置信度 → 结果不携带该键
  assert.deepEqual(out, [{ start: 0, end: 3.5, speaker: 'spk_0', text: '今天天气真的很好' }]);
  // 后段完全落在前段之内:end 仍取 max(前段 end)
  const nested = mergeAdjacentSentences([
    { start: 0, end: 2, speaker: 'spk_0', text: '今天天气' },
    { start: 1.5, end: 1.9, speaker: 'spk_0', text: '真的很好' },
  ]);
  assert.equal(nested[0].end, 2);
});

test('mergeAdjacentSentences 在句末标点后停止合并,分号与逗号不拦截', () => {
  const speaker = 'spk_0';
  const stopped = mergeAdjacentSentences([
    { start: 0, end: 1, speaker, text: '今天天气很好。' },
    { start: 1, end: 2, speaker, text: '我们出发' },
  ]);
  assert.deepEqual(stopped.map((s) => s.text), ['今天天气很好。', '我们出发']);
  // 闭引号跟在句末标点之后同样拦截(MERGE_END 的收尾字符类)
  const quoted = mergeAdjacentSentences([
    { start: 0, end: 1, speaker, text: '他说：“很好。”' },
    { start: 1, end: 2, speaker, text: '我们出发' },
  ]);
  assert.deepEqual(quoted.map((s) => s.text), ['他说：“很好。”', '我们出发']);
  // 分号读作同一句内的停顿,不拦截
  const semicolon = mergeAdjacentSentences([
    { start: 0, end: 1, speaker, text: '先说这里；' },
    { start: 1, end: 2, speaker, text: '接着说' },
  ]);
  assert.deepEqual(semicolon.map((s) => s.text), ['先说这里；接着说']);
  // 逗号同理
  const comma = mergeAdjacentSentences([
    { start: 0, end: 1, speaker, text: '今天天气很好，' },
    { start: 1, end: 2, speaker, text: '我们出发' },
  ]);
  assert.deepEqual(comma.map((s) => s.text), ['今天天气很好，我们出发']);
});

test('mergeAdjacentSentences 的 gap 边界为 0.8 秒', () => {
  const atLimit = mergeAdjacentSentences([
    { start: 0, end: 1, speaker: 'spk_0', text: '前半句' },
    { start: 1.8, end: 2.8, speaker: 'spk_0', text: '后半句' },
  ]);
  assert.equal(atLimit.length, 1); // gap 恰为 0.8(≤)仍合并
  const overLimit = mergeAdjacentSentences([
    { start: 0, end: 1, speaker: 'spk_0', text: '前半句' },
    { start: 1.81, end: 2.81, speaker: 'spk_0', text: '后半句' },
  ]);
  assert.equal(overLimit.length, 2); // gap 超过 0.8 → 不合并
});

test('mergeAdjacentSentences 超 7 秒的合并结果在逗号处重切并保留 speaker 与词级时间', () => {
  const out = mergeAdjacentSentences([
    { start: 0, end: 4, speaker: 'spk_0', text: '第一段话很长，', words: [{ w: '第一段话', s: 0, e: 2 }, { w: '很长', s: 2, e: 4 }] },
    { start: 4, end: 8, speaker: 'spk_0', text: '第二段话也很长', words: [{ w: '第二段话', s: 4, e: 6 }, { w: '也很长', s: 6, e: 8 }] },
  ]);
  // 合并后 8 秒 > maxSeconds 7:经 shortenSentence 在 CLAUSE_END(逗号)处按字符比例重切,
  // 词级时间按归属落回各段(piece1 [0,4) 拿前两词,piece2 [4,8) 拿后两词)
  assert.deepEqual(out, [
    { start: 0, end: 4, text: '第一段话很长，', speaker: 'spk_0', words: [{ w: '第一段话', s: 0, e: 2 }, { w: '很长', s: 2, e: 4 }] },
    { start: 4, end: 8, text: '第二段话也很长', speaker: 'spk_0', words: [{ w: '第二段话', s: 4, e: 6 }, { w: '也很长', s: 6, e: 8 }] },
  ]);
});

test('mergeAdjacentSentences 合并后取最弱置信度', () => {
  const weakerRight = mergeAdjacentSentences([
    { start: 0, end: 1, speaker: 'spk_0', text: '前半', speakerConfidence: 0.9 },
    { start: 1, end: 2, speaker: 'spk_0', text: '后半', speakerConfidence: 0.4 },
  ]);
  assert.equal(weakerRight[0].speakerConfidence, 0.4);
  const weakerLeft = mergeAdjacentSentences([
    { start: 0, end: 1, speaker: 'spk_0', text: '前半', speakerConfidence: 0.4 },
    { start: 1, end: 2, speaker: 'spk_0', text: '后半', speakerConfidence: 0.9 },
  ]);
  assert.equal(weakerLeft[0].speakerConfidence, 0.4);
  // 链式合并持续取最弱:0.9+0.4 → 0.4,再并入 0.5 仍是 0.4
  const chained = mergeAdjacentSentences([
    { start: 0, end: 1, speaker: 'spk_0', text: '前半', speakerConfidence: 0.9 },
    { start: 1, end: 2, speaker: 'spk_0', text: '后半', speakerConfidence: 0.4 },
    { start: 2, end: 3, speaker: 'spk_0', text: '收尾', speakerConfidence: 0.5 },
  ]);
  assert.equal(chained[0].speakerConfidence, 0.4);
  // 两段都未知 → 合并结果不携带该键(undefined 不是 0)
  const none = mergeAdjacentSentences([
    { start: 0, end: 1, speaker: 'spk_0', text: '前半' },
    { start: 1, end: 2, speaker: 'spk_0', text: '后半' },
  ]);
  assert.equal('speakerConfidence' in none[0], false);
});

test('mergeAdjacentSentences 不合并 ambiguous 段且标记保留', () => {
  const leftAmbiguous = mergeAdjacentSentences([
    { start: 0, end: 1, speaker: 'spk_0', text: '前半', ambiguous: true },
    { start: 1, end: 2, speaker: 'spk_0', text: '后半' },
  ]);
  assert.equal(leftAmbiguous.length, 2);
  assert.equal(leftAmbiguous[0].ambiguous, true);
  const rightAmbiguous = mergeAdjacentSentences([
    { start: 0, end: 1, speaker: 'spk_0', text: '前半' },
    { start: 1, end: 2, speaker: 'spk_0', text: '后半', ambiguous: true },
  ]);
  assert.equal(rightAmbiguous.length, 2);
  assert.equal(rightAmbiguous[1].ambiguous, true);
});

test('mergeAdjacentSentences 拼接 words 且英文单词间补空格', () => {
  const both = mergeAdjacentSentences([
    { start: 0, end: 1, speaker: 'spk_0', text: 'hello', words: [{ w: 'hello', s: 0, e: 1 }] },
    { start: 1.2, end: 2, speaker: 'spk_0', text: 'world', words: [{ w: 'world', s: 1.2, e: 2 }] },
  ]);
  // 两侧都是字母数字 → 连接处补空格;words 按顺序拼接
  assert.equal(both[0].text, 'hello world');
  assert.deepEqual(both[0].words, [{ w: 'hello', s: 0, e: 1 }, { w: 'world', s: 1.2, e: 2 }]);
  assert.equal(both[0].end, 2);
  // 只有一方带 words:缺的一侧按空列表拼入
  const oneSide = mergeAdjacentSentences([
    { start: 3, end: 4, speaker: 'spk_1', text: '前半' },
    { start: 4, end: 5, speaker: 'spk_1', text: '后半', words: [{ w: '后半', s: 4, e: 5 }] },
  ]);
  assert.deepEqual(oneSide[0], { start: 3, end: 5, speaker: 'spk_1', text: '前半后半', words: [{ w: '后半', s: 4, e: 5 }] });
});

// —— 两个适配在同一输入下的行为差异 ———

test('对比:句末标点下 mergeAdjacentSentences 拆开而 groupSpeakerTurns 合并', () => {
  const segs = [
    { start: 0, end: 2, speaker: 'spk_0', text: '今天天气很好。' },
    { start: 2.5, end: 3.5, speaker: 'spk_0', text: '我们出发吧。' },
  ];
  // 句子合并:前段以句号收尾 → 停止
  assert.deepEqual(mergeAdjacentSentences(segs).map((s) => s.text), ['今天天气很好。', '我们出发吧。']);
  // 说话人分组:不查标点 → 合成一个块
  assert.deepEqual(groupSpeakerTurns(segs), [
    { start: 0, end: 3.5, speaker: 'spk_0', text: '今天天气很好。我们出发吧。' },
  ]);
});

test('对比:12 秒长块 groupSpeakerTurns 整块保留而 mergeAdjacentSentences 重切', () => {
  const segs = [
    { start: 0, end: 5, speaker: 'spk_0', text: '前半句很长，有停顿，' },
    { start: 5, end: 12, speaker: 'spk_0', text: '后半句也不短' },
  ];
  // 说话人分组:并集恰 12 秒(≤ maxSeconds 12),不重切 → 整块保留
  assert.deepEqual(groupSpeakerTurns(segs), [
    { start: 0, end: 12, speaker: 'spk_0', text: '前半句很长，有停顿，后半句也不短' },
  ]);
  // 句子合并:同样合并但 12 秒 > 7 → 在两处逗号按字符比例切成三段
  assert.deepEqual(mergeAdjacentSentences(segs), [
    { start: 0, end: 4.5, text: '前半句很长，', speaker: 'spk_0' },
    { start: 4.5, end: 7.5, text: '有停顿，', speaker: 'spk_0' },
    { start: 7.5, end: 12, text: '后半句也不短', speaker: 'spk_0' },
  ]);
});

test('对比:超 maxSeconds 时 groupSpeakerTurns 拒绝合并而 mergeAdjacentSentences 均分重切', () => {
  const segs = [
    { start: 0, end: 6, speaker: 'spk_0', text: '前半部分' },
    { start: 6.2, end: 13, speaker: 'spk_0', text: '后半部分' },
  ];
  // 说话人分组:resplit=false,并集 13 秒 > 12 → 直接拒绝合并,原样保留
  assert.deepEqual(groupSpeakerTurns(segs), [
    { start: 0, end: 6, speaker: 'spk_0', text: '前半部分' },
    { start: 6.2, end: 13, speaker: 'spk_0', text: '后半部分' },
  ]);
  // 句子合并:先合并成 13 秒,无逗号 → 按字符数均分为两段(n=2,每段 4 字)
  assert.deepEqual(mergeAdjacentSentences(segs), [
    { start: 0, end: 6.5, text: '前半部分', speaker: 'spk_0' },
    { start: 6.5, end: 13, text: '后半部分', speaker: 'spk_0' },
  ]);
});

test('groupSpeakerTurns 的 gap 边界为 2 秒,跨 speaker 与 ambiguous 不合并', () => {
  const atLimit = groupSpeakerTurns([
    { start: 0, end: 2, speaker: 'spk_0', text: '第一句。' },
    { start: 4, end: 5, speaker: 'spk_0', text: '第二句。' },
  ]);
  assert.equal(atLimit.length, 1); // gap 恰为 2(≤)仍合并,句末标点不拦截
  const overLimit = groupSpeakerTurns([
    { start: 0, end: 2, speaker: 'spk_0', text: '第一句。' },
    { start: 4.1, end: 5.1, speaker: 'spk_0', text: '第二句。' },
  ]);
  assert.equal(overLimit.length, 2);
  const crossSpeaker = groupSpeakerTurns([
    { start: 0, end: 2, speaker: 'spk_0', text: '我的话' },
    { start: 2, end: 3, speaker: 'spk_1', text: '你的话' },
  ]);
  assert.equal(crossSpeaker.length, 2); // 跨 speaker 永不合并且原样保留
  const ambiguous = groupSpeakerTurns([
    { start: 0, end: 2, speaker: 'spk_0', text: '存疑的一段', ambiguous: true },
    { start: 2, end: 3, speaker: 'spk_0', text: '下一段' },
  ]);
  assert.equal(ambiguous.length, 2); // ambiguous 段不合并且标记保留
  assert.equal(ambiguous[0].ambiguous, true);
});

// —— filterHallucinations 补充语义(整段截断/按 speaker 计数/归一化匹配)———

test('filterHallucinations 连续重复达 repeatLimit 时丢弃整段 run', () => {
  const segs = (n) => [
    { start: 0, end: 1, speaker: 'spk_0', text: '开头' },
    ...Array.from({ length: n }, (_, i) => ({ start: 1 + i, end: 2 + i, speaker: 'spk_0', text: '循环' })),
    { start: 1 + n, end: 2 + n, speaker: 'spk_0', text: '结尾' },
  ];
  // 三连重复触发上限:连同先前已 push 进输出的两条一起截断(out.length = runStart),只留 run 前后内容
  assert.deepEqual(filterHallucinations(segs(3), { repeatLimit: 3 }).map((s) => s.text), ['开头', '结尾']);
  // 只有两条时不触发(limit 3),原样保留
  assert.deepEqual(filterHallucinations(segs(2), { repeatLimit: 3 }).map((s) => s.text), ['开头', '循环', '循环', '结尾']);
  // repeatLimit 有下限 2:传 0 也按 2 处理,两条重复即整段截断
  assert.deepEqual(filterHallucinations(segs(2), { repeatLimit: 0 }).map((s) => s.text), ['开头', '结尾']);
});

test('filterHallucinations 重复计数按 speaker 区分', () => {
  const sameText = (speaker, i) => ({ start: i, end: i + 1, speaker, text: '一样的话' });
  // run key 含 speaker:两个 speaker 交替说同一句话不算重复
  const alternating = [sameText('spk_0', 0), sameText('spk_1', 1), sameText('spk_0', 2), sameText('spk_1', 3)];
  assert.equal(filterHallucinations(alternating, { repeatLimit: 3 }).length, 4);
  // 同一 speaker 四连重复(limit 3):第三次触发截断,run 内全部丢弃,后续新内容保留
  const sameSpeaker = Array.from({ length: 4 }, (_, i) => sameText('spk_0', i));
  const withTail = sameSpeaker.concat([{ start: 4, end: 5, speaker: 'spk_0', text: '结尾' }]);
  assert.deepEqual(filterHallucinations(withTail, { repeatLimit: 3 }).map((s) => s.text), ['结尾']);
});

test('filterHallucinations 短语归一化后精确匹配,纯标点段丢弃并重置计数', () => {
  const segs = [
    { start: 0, end: 1, speaker: 'spk_0', text: '请 订阅！' }, // 短语归一化(去空白/标点)后与该段相等 → 丢弃
    { start: 1, end: 2, speaker: 'spk_0', text: '请订阅一下' }, // 仅包含短语、不相等 → 保留
    { start: 2, end: 3, speaker: 'spk_0', text: '。。。' }, // 纯标点段 → 丢弃
    { start: 3, end: 4, speaker: 'spk_0', text: '谢谢观看' },
    { start: 4, end: 5, speaker: 'spk_0', text: '谢谢观看' },
  ];
  // 纯标点段重置了重复计数,所以两条相同文本在 limit 3 下都保留
  assert.deepEqual(filterHallucinations(segs, { phrases: ['请 订阅！'], repeatLimit: 3 }).map((s) => s.text), ['请订阅一下', '谢谢观看', '谢谢观看']);
});
