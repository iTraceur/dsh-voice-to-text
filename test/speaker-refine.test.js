import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REJUDGE_MIN_SECONDS, computeCentroids, limitSpeakers, mergeOverSplitClusters, rejudgeSegmentsByEmbedding, refineSpeakers } from '../src/shared/speaker-refine.js';

/**
 * 构造平行的 turns 与 embeddings：每行是 [起始秒, 结束秒, 说话人, 声纹向量]。
 * 向量统一用低维（2D/3D）手工可算的方向，余弦值可精确推导。
 */
const voicerows = (...rows) => ({
  turns: rows.map(([s, e, spk]) => ({ start: s, end: e, speaker: spk })),
  embeddings: rows.map(([, , , v]) => v),
});

/* ───────────────────────── computeCentroids ───────────────────────── */

test('computeCentroids 按长段归一化均值求质心，短段与无效向量不参与', () => {
  const { turns, embeddings } = voicerows(
    [0, 3, 'A', [1, 0]],
    [3, 6, 'A', [0, 1]],
    [6, 6.5, 'A', [0.7071, -0.7071]], // 0.5s：短段不锚定质心
    [6.5, 9.5, 'B', [0.6, 0.8]],
    [9.5, 12, 'B', null], // 无向量：跳过
    [12, 15, 'C', [0, 0]], // 零向量：归一化失败，跳过
  );
  const cents = computeCentroids(turns, embeddings);
  // C 的所有段都不合格 → 整个说话人缺席
  assert.equal(cents.size, 2);
  // A 质心 = normalize([1,0] + [0,1]) = [1/√2, 1/√2]
  const a = cents.get('A');
  assert.ok(Math.abs(a[0] - Math.SQRT1_2) < 1e-9 && Math.abs(a[1] - Math.SQRT1_2) < 1e-9);
  // B 质心 = normalize(normalize([0.6,0.8])) = [0.6, 0.8]（单位向量均值方向不变）
  const b = cents.get('B');
  assert.ok(Math.abs(b[0] - 0.6) < 1e-9 && Math.abs(b[1] - 0.8) < 1e-9);
});

test('computeCentroids 时长恰好等于 minSeconds 的段参与锚定', () => {
  // 排除条件是严格小于：2s >= 默认门槛 2s，仍然锚定
  const cents = computeCentroids([{ start: 0, end: 2, speaker: 'A' }], [[3, 0]]);
  assert.deepEqual(cents.get('A'), [1, 0]);
});

test('computeCentroids 全部段过短或向量无效时返回空 Map', () => {
  const turns = [{ start: 0, end: 1, speaker: 'A' }, { start: 1, end: 2, speaker: 'B' }];
  assert.equal(computeCentroids(turns, [[1, 0], [0, 1]]).size, 0);
  assert.equal(computeCentroids([{ start: 0, end: 3, speaker: 'A' }], [null]).size, 0);
});

test('computeCentroids 接受 Float32Array 向量并尊重自定义 minSeconds', () => {
  const cents = computeCentroids(
    [{ start: 0, end: 1, speaker: 'A' }],
    [new Float32Array([2, 0])],
    { minSeconds: 1 },
  );
  assert.deepEqual(cents.get('A'), [1, 0]);
});

/* ───────────────────────── refineSpeakers ───────────────────────── */

test('refineSpeakers 两遍重判修正错标段并把标签重编号为 spk_N', () => {
  // 说话人 A 的声纹方向是 [1,0]，B 是 [0,1]；第 3 段声纹是纯 B 却被聚类标成了 A。
  const { turns, embeddings } = voicerows(
    [0, 3, 'A', [1, 0]],
    [3, 6, 'A', [0.8, 0.6]],
    [6, 9, 'A', [0, 1]], // 错标
    [9, 12, 'B', [0, 1]],
  );
  const out = refineSpeakers(turns, embeddings);
  // 有两个及以上有效簇时输出标签被紧凑重编号（首现顺序），错标段在第 1 遍就被改判。
  assert.deepEqual(out.speakers, ['spk_0', 'spk_0', 'spk_1', 'spk_1']);
  // 第 2 遍质心：spk_0 = normalize([1.8, 0.6]) → 与 [1,0]、[0.8,0.6] 的余弦同为 ≈0.9487；
  // spk_1 = [0,1] → 两个 B 段余弦 1。
  assert.ok(Math.abs(out.speakerConfidence[0] - 0.9487) < 1e-3);
  assert.ok(Math.abs(out.speakerConfidence[1] - 0.9487) < 1e-3);
  assert.equal(out.speakerConfidence[2], 1);
  assert.equal(out.speakerConfidence[3], 1);
});

test('refineSpeakers 差距小于 margin 时不改判也不给置信度', () => {
  // 同上一组数据：改判差距 0.336、第二名差距 0.397，在 margin 0.6 下都算声纹含糊。
  const { turns, embeddings } = voicerows(
    [0, 3, 'A', [1, 0]],
    [3, 6, 'A', [0.8, 0.6]],
    [6, 9, 'A', [0, 1]],
    [9, 12, 'B', [0, 1]],
  );
  const out = refineSpeakers(turns, embeddings, { margin: 0.6 });
  // 错标段保持聚类标签；仅第 1 段差距足够大才给出置信度。
  assert.deepEqual(out.speakers, ['spk_0', 'spk_0', 'spk_0', 'spk_1']);
  assert.ok(Math.abs(out.speakerConfidence[0] - 0.7474) < 1e-3);
  assert.equal(out.speakerConfidence[1], undefined);
  assert.equal(out.speakerConfidence[2], undefined);
  assert.equal(out.speakerConfidence[3], undefined);
});

test('refineSpeakers 无任何锚定质心时原样返回标签与 undefined 置信度', () => {
  // 全部段不足 minSeconds（默认 2s）：聚类标签原样透传，不做任何重编号。
  const short = voicerows([0, 1, 'A', [1, 0]], [1, 2, 'B', [0, 1]]);
  const out = refineSpeakers(short.turns, short.embeddings);
  assert.deepEqual(out.speakers, ['A', 'B']);
  assert.deepEqual(out.speakerConfidence, [undefined, undefined]);
  // 向量全部无效同样走这条早退路径。
  const blank = refineSpeakers([{ start: 0, end: 3, speaker: 'A' }], [null]);
  assert.deepEqual(blank, { speakers: ['A'], speakerConfidence: [undefined] });
});

test('refineSpeakers numSpeakers 救援把塌缩的单标签重新分裂', () => {
  // 聚类把整段录音塌成一个声音；声纹上明显是两个人（[1,0] 与 [0,1] 两个方向）。
  const { turns, embeddings } = voicerows(
    [0, 3, 'spk_0', [1, 0]],
    [3, 6, 'spk_0', [0.99, 0.141]],
    [6, 9, 'spk_0', [0, 1]],
    [9, 12, 'spk_0', [0.141, 0.99]],
  );
  const out = refineSpeakers(turns, embeddings, { numSpeakers: 2 });
  assert.deepEqual(out.speakers, ['spk_0', 'spk_0', 'spk_1', 'spk_1']);
  assert.ok(out.speakerConfidence.every((c) => c > 0.99));
});

test('refineSpeakers 可用向量不足时放弃分裂并保留原标签', () => {
  // 只有 1 个有效向量，无法分成 3 簇 → 放弃分裂，聚类标签保持。
  const turns = [{ start: 0, end: 3, speaker: 'spk_0' }, { start: 3, end: 6, speaker: 'spk_0' }];
  const out = refineSpeakers(turns, [[1, 0], null], { numSpeakers: 3 });
  assert.deepEqual(out.speakers, ['spk_0', 'spk_0']);
  assert.equal(out.speakerConfidence[0], 1); // 唯一质心即自身方向，余弦 1
  assert.equal(out.speakerConfidence[1], undefined); // 无向量：置信度缺席
});

test('refineSpeakers 短段不锚定质心但可被改派到声纹明确的说话人', () => {
  const { turns, embeddings } = voicerows(
    [0, 3, 'A', [1, 0]],
    [3, 6, 'B', [0, 1]],
    [6, 6.5, 'A', [0.2, 0.98]], // 0.5s：太短不锚定，但声纹明确偏 B（余弦 0.98 对 0.2）
  );
  const out = refineSpeakers(turns, embeddings);
  assert.deepEqual(out.speakers, ['spk_0', 'spk_1', 'spk_1']);
  // 短段在第 2 遍同样不锚定质心：spk_1 质心仍是纯 [0,1]，短段对它的余弦 ≈0.98。
  assert.ok(Math.abs(out.speakerConfidence[2] - 0.98) < 1e-3);
});

test('refineSpeakers 当前标签无锚定质心时保持标签但合并阶段仍会重编号', () => {
  // 'C' 的段太短（0.5s）无法锚定质心：两遍重判都保持该标签且置信度缺席；
  // 但它携带有效向量，合并阶段仍给它分配新编号 spk_1。
  const { turns, embeddings } = voicerows(
    [0, 3, 'A', [1, 0]],
    [3, 6, 'A', [0.8, 0.6]],
    [6, 6.5, 'C', [0, 1]],
  );
  const out = refineSpeakers(turns, embeddings);
  assert.deepEqual(out.speakers, ['spk_0', 'spk_0', 'spk_1']);
  assert.equal(out.speakerConfidence[2], undefined);
  assert.ok(out.speakerConfidence[0] > 0.9);
  assert.ok(out.speakerConfidence[1] > 0.9);
});

test('refineSpeakers 无有效向量的未锚定标签在输出中原样保留', () => {
  // 'C' 的向量无效：既不锚定质心也不进合并 → 标签 verbatim 保留，不参与重编号。
  const turns = [
    { start: 0, end: 3, speaker: 'A' },
    { start: 3, end: 6, speaker: 'A' },
    { start: 6, end: 9, speaker: 'C' },
  ];
  const out = refineSpeakers(turns, [[1, 0], [0.8, 0.6], null]);
  assert.deepEqual(out.speakers, ['A', 'A', 'C']);
  assert.equal(out.speakerConfidence[2], undefined);
  assert.ok(out.speakerConfidence[0] > 0.9);
});

/* ───────────────────────── mergeOverSplitClusters ───────────────────────── */

test('mergeOverSplitClusters 合并近同向的过分裂簇并紧凑重编号', () => {
  // a、b 两簇质心余弦 ≈0.988（≥0.85）→ 合并；与 c（余弦 ≈0.216）保持分离。
  const labels = ['a', 'a', 'b', 'b', 'c', 'c'];
  const embeddings = [[1, 0], [0.99, 0.141], [0.98, 0.199], [0.97, 0.242], [0, 1], [0.141, 0.99]];
  const out = mergeOverSplitClusters(labels, embeddings);
  assert.deepEqual(out, ['spk_0', 'spk_0', 'spk_0', 'spk_0', 'spk_1', 'spk_1']);
});

test('mergeOverSplitClusters 完全相同的向量簇必然合并', () => {
  const out = mergeOverSplitClusters(['p', 'q'], [[1, 0], [1, 0]]);
  assert.deepEqual(out, ['spk_0', 'spk_0']);
});

test('mergeOverSplitClusters 仅一个有效簇时原样返回输入数组', () => {
  const labels = ['solo', 'solo'];
  const out = mergeOverSplitClusters(labels, [[1, 0], null]);
  assert.equal(out, labels); // 少于 2 个有效簇：同一引用直接返回
});

test('mergeOverSplitClusters 无有效向量的标签原样保留不并入重编号', () => {
  // 'z' 没有可用向量：不在合并图中，保留原标签，避免把不同说话人并到同一个 spk_N。
  const out = mergeOverSplitClusters(['x', 'y', 'z'], [[1, 0], [0, 1], null]);
  assert.deepEqual(out, ['spk_0', 'spk_1', 'z']);
});

test('mergeOverSplitClusters 不相似的簇不合并、标签按首次出现重编号', () => {
  const out = mergeOverSplitClusters(['m', 'n'], [[1, 0], [0, 1]]);
  assert.deepEqual(out, ['spk_0', 'spk_1']);
});

/* ───────────────────────── limitSpeakers ───────────────────────── */

test('limitSpeakers 保留语音最长的 n 人并把其余按时间中点就近重派', () => {
  const turns = [
    { start: 0, end: 10, speaker: 'A' },
    { start: 10, end: 18, speaker: 'B' },
    { start: 18, end: 20, speaker: 'C' },
  ];
  const out = limitSpeakers(turns, 2);
  // C 只有 2s 被裁掉；其中点 19 距 B 的加权中心 14 比距 A 的 5 更近 → 并入 B。
  assert.deepEqual(out.map((t) => t.speaker), ['A', 'B', 'B']);
  assert.equal(out[0], turns[0]); // 保留的段维持原对象引用
  assert.notEqual(out[2], turns[2]); // 改派段是新对象
});

test('limitSpeakers n 不小于人数时全部保留原对象引用', () => {
  const turns = [{ start: 0, end: 2, speaker: 'A' }, { start: 3, end: 4, speaker: 'B' }];
  const out = limitSpeakers(turns, 5);
  assert.deepEqual(out.map((t) => t.speaker), ['A', 'B']);
  assert.equal(out[0], turns[0]);
  assert.equal(out[1], turns[1]);
});

test('limitSpeakers 空输入原样返回同一引用', () => {
  const turns = [];
  assert.equal(limitSpeakers(turns, 2), turns);
});

/* ───────────────────────── rejudgeSegmentsByEmbedding ───────────────────────── */

test('rejudgeSegmentsByEmbedding 短句门槛常量为 0.3 秒', () => {
  assert.equal(REJUDGE_MIN_SECONDS, 0.3);
});

test('rejudgeSegmentsByEmbedding 少于两个可用句时返回输入数组引用', () => {
  // 全部句子太短：直接返回原数组（调用方按不可变约定共享引用）。
  const allShort = [
    { start: 0, end: 0.2, speaker: 'A', text: 'a' },
    { start: 1, end: 1.2, speaker: 'B', text: 'b' },
  ];
  assert.equal(rejudgeSegmentsByEmbedding(allShort, [[1, 0], [0, 1]]), allShort);
  // 只有 1 句够长：同样返回原数组。
  const oneUsable = [
    { start: 0, end: 3, speaker: 'A', text: 'a' },
    { start: 3, end: 3.2, speaker: 'B', text: 'b' },
  ];
  assert.equal(rejudgeSegmentsByEmbedding(oneUsable, [[1, 0], [0, 1]]), oneUsable);
});

test('rejudgeSegmentsByEmbedding 短句过滤后重判合格句并保留其余字段', () => {
  const segments = [
    { start: 0, end: 3, speaker: 'A', text: '你好', words: [], ambiguous: false },
    { start: 3, end: 3.2, speaker: 'X', text: '嗯', words: [], ambiguous: true }, // 0.2s：短句不参与
    { start: 3.2, end: 6.2, speaker: 'A', text: '今天天气', words: [], ambiguous: false }, // 错标
    { start: 6.2, end: 9.2, speaker: 'B', text: '好的', words: [], ambiguous: false },
  ];
  const embeddings = [[1, 0], [0, 1], [0, 1], [0, 1]];
  const out = rejudgeSegmentsByEmbedding(segments, embeddings);
  assert.notEqual(out, segments);
  // 合格句经两遍重判并重编号；错标的索引 2 被改派到 B 簇。
  assert.deepEqual(out.map((s) => s.speaker), ['spk_0', 'X', 'spk_1', 'spk_1']);
  assert.equal(out[0].speakerConfidence, 1);
  assert.equal(out[2].speakerConfidence, 1);
  // 短句原样透传：说话人不变、无置信度字段，但仍是浅拷贝新对象。
  assert.equal(out[1].speaker, 'X');
  assert.equal('speakerConfidence' in out[1], false);
  assert.notEqual(out[1], segments[1]);
  assert.equal(out[1].text, '嗯');
  assert.equal(out[1].ambiguous, true);
});

test('rejudgeSegmentsByEmbedding maxSpeakers 钳制超额说话人并丢弃改派句的置信度', () => {
  // 3D 正交方向：A=[1,0,0]、B=[0,1,0]、C=[0,0,1]；最后一句声纹是 C 却被聚类标成 B。
  const segments = [
    { start: 0, end: 4, speaker: 'A', text: '一' },
    { start: 4, end: 7, speaker: 'A', text: '二' },
    { start: 7, end: 10, speaker: 'B', text: '三' },
    { start: 10, end: 13, speaker: 'B', text: '四' },
    { start: 13, end: 16, speaker: 'C', text: '五' },
    { start: 16, end: 19, speaker: 'C', text: '六' },
    { start: 19, end: 22, speaker: 'B', text: '七' }, // 错标
  ];
  const embeddings = [
    [1, 0, 0], [1, 0, 0],
    [0, 1, 0], [0, 1, 0],
    [0, 0, 1], [0, 0, 1],
    [0, 0, 1],
  ];
  const out = rejudgeSegmentsByEmbedding(segments, embeddings, { maxSpeakers: 2 });
  // 声纹重判出 3 簇：spk_0（7s）、spk_1（6s）、spk_2（9s）；钳制保留语音最长的 spk_2 与 spk_0，
  // spk_1 的两句按时间中点就近并入（索引 2 → spk_0，索引 3 → spk_2）。
  assert.deepEqual(out.map((s) => s.speaker), ['spk_0', 'spk_0', 'spk_0', 'spk_2', 'spk_2', 'spk_2', 'spk_2']);
  assert.equal(out[0].speakerConfidence, 1);
  assert.equal(out[4].speakerConfidence, 1);
  // 被钳制改派的句不再展示置信度：旧置信度描述的是改派前的说话人，不再是新证据。
  assert.equal('speakerConfidence' in out[2], false);
  assert.equal('speakerConfidence' in out[3], false);
});

test('rejudgeSegmentsByEmbedding numSpeakers 传递给底层把塌缩标签重新分裂', () => {
  const segments = [
    { start: 0, end: 3, speaker: 'A', text: 'a' },
    { start: 3, end: 6, speaker: 'A', text: 'b' },
    { start: 6, end: 9, speaker: 'A', text: 'c' },
    { start: 9, end: 12, speaker: 'A', text: 'd' },
  ];
  const embeddings = [[1, 0], [0.99, 0.141], [0, 1], [0.141, 0.99]];
  const out = rejudgeSegmentsByEmbedding(segments, embeddings, { numSpeakers: 2 });
  assert.deepEqual(out.map((s) => s.speaker), ['spk_0', 'spk_0', 'spk_1', 'spk_1']);
  assert.ok(out.every((s) => s.speakerConfidence > 0.99));
});

test('rejudgeSegmentsByEmbedding 自定义 minSeconds 覆盖默认阈值', () => {
  const segments = [
    { start: 0, end: 3, speaker: 'A', text: 'a' },
    { start: 3, end: 3.5, speaker: 'B', text: 'b' }, // 0.5s：默认 0.3 下合格，minSeconds 1 下被过滤
  ];
  // 只剩 1 句可用 → 原样返回同一引用。
  const out = rejudgeSegmentsByEmbedding(segments, [[1, 0], [0, 1]], { minSeconds: 1 });
  assert.equal(out, segments);
});
