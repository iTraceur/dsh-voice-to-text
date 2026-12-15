import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile, access } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { buildTranscript } from '../src/shared/transcript.js';
import { SttError } from '../src/host/errors.js';
import { PHASE_RANGE, Pipeline, diarizationParams, fileExists, parseStoredJson, phasePercent, rediarizeRecovery, speakerForSpan } from '../src/host/pipeline.js';

const config = { diarization: { threshold: 0.7, minSpeakers: 1, maxSpeakers: 10, embeddingModel: 'auto' } };

test('diarizationParams prefers rediarize overrides over global defaults', () => {
  const p = diarizationParams({ diarization: { threshold: 0.75, numSpeakers: 2 } }, config);
  assert.equal(p.threshold, 0.75);
  assert.equal(p.numSpeakers, 2);
  // Per-run explicit speakerCount still wins over the persisted override.
  const q = diarizationParams({ diarization: { numSpeakers: 2 }, request: { speakerCount: 3 } }, config);
  assert.equal(q.numSpeakers, 3);
  // No override → plain defaults, count auto.
  const r = diarizationParams({ request: {} }, config);
  assert.equal(r.threshold, 0.7);
  assert.equal(r.numSpeakers, undefined);
});

/* ───────────────────────── rediarize failure recovery ───────────────────────── */

const rediarConfig = { diarization: { enabled: true, threshold: 0.5, maxSpeakers: 10, embeddingModel: 'auto' } };

/**
 * Minimal fixture: a job with its wav/alignment/transcript on disk; the models store always fails,
 * so `rediarize` exercises the real failure path (runDiarization → ensureModels → status throws).
 * @param {{ failUpdateAt?: number }} [opts] failUpdateAt: make the n-th store.update call throw
 */
async function rediarizeFixture({ failUpdateAt } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'stt-rediarize-'));
  const jobDir = join(root, 'j1');
  await mkdir(jobDir, { recursive: true });
  await writeFile(join(jobDir, 'audio-16k.wav'), '');
  await writeFile(join(jobDir, 'alignment.json'), JSON.stringify({ path: 'B', unitSpeakers: [] }));
  await writeFile(join(jobDir, 'transcript.json'), JSON.stringify({ segments: [] }));
  /** @type {any} */
  let record = {
    // Matches what service.rediarize guarantees before it calls pipeline.rediarize: only a done
    // job may re-split (job/invalid-state otherwise), and it flips the record to 'diarizing'
    // (state: 'diarizing', queued progress) in the same update that sets rediarizing: true.
    id: 'j1', provider: 'cloud-x', state: 'diarizing', cancelRequested: true,
    progress: { phase: 'queued', percent: 0 }, request: { language: 'zh', diarization: true },
  };
  let updateCalls = 0;
  const store = {
    get: async () => ({ ...record }),
    file: (/** @type {string} */ id, ...parts) => join(root, id, ...parts),
    update: async (/** @type {string} */ _id, /** @type {(r: any) => any} */ mutate) => {
      updateCalls += 1;
      if (updateCalls === failUpdateAt) throw new Error('store down');
      record = mutate({ ...record });
      return { ...record };
    },
  };
  const models = { status: async () => { throw new SttError('model/not-found', 'boom'); } };
  const pipeline = new Pipeline({
    dataRoot: root, store, models, engine: {}, config: rediarConfig, spawn: async () => {},
    providers: new Map([['cloud-x', { kind: 'cloud-x' }]]), resolveFfmpeg: async () => 'ffmpeg',
    secrets: {}, log: () => {}, onChange: () => {},
  });
  return { pipeline, record: () => record, root };
}

test('rediarize failure keeps the job done with the transcript intact and rethrows', async () => {
  const { pipeline, record, root } = await rediarizeFixture();
  try {
    await assert.rejects(pipeline.rediarize('j1', {}), (/** @type {any} */ e) => e.code === 'model/not-found');
    assert.equal(record().state, 'done');
    assert.equal(record().cancelRequested, false);
    assert.equal(record().error, null);
    assert.equal(record().lastDiarizeError.code, 'model/not-found');
    assert.equal(record().progress.phase, 'done');
    assert.equal(record().progress.percent, 100);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rediarize fails cleanly when alignment.json is missing (strict read)', async () => {
  // Local diarisation persists alignment.json unconditionally, so a missing file means the
  // job directory is inconsistent: the re-split must fail with a proper error and the
  // recovery path must keep the finished job usable (M7: no silent fallback to path-B logic).
  const { pipeline, record, root } = await rediarizeFixture();
  try {
    const fs = await import('node:fs/promises');
    await fs.unlink(join(root, 'j1', 'alignment.json'));
    await assert.rejects(pipeline.rediarize('j1', {}), (/** @type {any} */ e) => e.code === 'internal/error');
    assert.equal(record().state, 'done');
    assert.equal(record().lastDiarizeError.code, 'internal/error');
    assert.equal(record().progress.phase, 'done');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rediarize still reports the real error when persisting the failure state throws', async () => {
  // The recovery write is the 2nd store.update call (phase → localDiarize throws → recover).
  const { pipeline, root } = await rediarizeFixture({ failUpdateAt: 2 });
  try {
    await assert.rejects(pipeline.rediarize('j1', {}), (/** @type {any} */ e) => e.code === 'model/not-found');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/* ═══════════════════ 纯函数：进度映射、恢复映射、说话人归属 ═══════════════════ */

test('phasePercent 将阶段内比例映射为百分比并钳制越界', () => {
  assert.deepEqual(PHASE_RANGE.transcribing, [35, 92]);
  assert.deepEqual(PHASE_RANGE.done, [100, 100]);
  assert.equal(phasePercent('transcribing', 0), 35);
  assert.equal(phasePercent('transcribing', 0.5), 64); // round(35 + 57 * 0.5)
  assert.equal(phasePercent('transcribing', 1), 92);
  assert.equal(phasePercent('transcribing', -1), 35); // 比例下溢钳制到阶段起点
  assert.equal(phasePercent('transcribing', 2), 92); // 比例上溢钳制到阶段终点
  assert.equal(phasePercent('unknown-phase', 0.5), 0); // 未知阶段按 [0,0] 处理
});

test('rediarizeRecovery 仅把 diarizing 状态恢复为 done 并记录失败', () => {
  const err = { code: 'model/not-found', message: 'boom', details: { hint: 'x' } };
  const r = { state: 'diarizing', cancelRequested: true, error: { code: 'old' }, progress: { phase: 'diarizing', percent: 30 }, extra: 1 };
  const out = rediarizeRecovery(err)(r);
  assert.equal(out.state, 'done');
  assert.equal(out.cancelRequested, false);
  assert.deepEqual(out.progress, { phase: 'done', percent: 100 });
  assert.equal(out.error, null);
  assert.deepEqual(out.lastDiarizeError, { code: 'model/not-found', message: 'boom', details: { hint: 'x' } });
  assert.equal(out.extra, 1); // 其余字段原样保留
  // 错误无 details 时诊断对象不带 details 键
  const slim = rediarizeRecovery({ code: 'x', message: 'y' })(r);
  assert.deepEqual(slim.lastDiarizeError, { code: 'x', message: 'y' });
  // 非 diarizing 状态：幂等，原样返回同一引用
  const done = { state: 'done' };
  assert.equal(rediarizeRecovery(err)(done), done);
});

test('rediarizeRecovery 不把取消记录成 lastDiarizeError（取消不是失败，保留原有横幅）', () => {
  const r = { state: 'diarizing', cancelRequested: true, lastDiarizeError: { code: 'old', message: '旧横幅' } };
  const out = rediarizeRecovery({ code: 'job/cancelled', message: 'cancelled by user' })(r);
  assert.equal(out.state, 'done');
  assert.equal(out.cancelRequested, false);
  assert.deepEqual(out.lastDiarizeError, { code: 'old', message: '旧横幅' });
  // 无旧横幅时也不产生该键
  const bare = rediarizeRecovery({ code: 'job/cancelled', message: 'x' })({ state: 'diarizing' });
  assert.equal('lastDiarizeError' in bare, false);
});

test('speakerForSpan 取重叠最大的轮次，零重叠回退时间最近轮次', () => {
  const turns = [
    { start: 0, end: 10, speaker: 'spk_0', speakerConfidence: 0.8 },
    { start: 10, end: 20, speaker: 'spk_1' },
  ];
  // 明显重叠：取重叠更大者；目标轮次无置信度时不带 speakerConfidence 键
  const over = speakerForSpan({ start: 9, end: 13 }, turns);
  assert.equal(over.speaker, 'spk_1');
  assert.ok(!('speakerConfidence' in over));
  // 平局（各重叠 2s）：严格大于才替换 → 保持先出现的轮次并透传其置信度
  const tie = speakerForSpan({ start: 8, end: 12 }, turns);
  assert.equal(tie.speaker, 'spk_0');
  assert.equal(tie.speakerConfidence, 0.8);
  // 零重叠：中点距离最近者获胜
  assert.equal(speakerForSpan({ start: 100, end: 101 }, turns).speaker, 'spk_1');
  assert.equal(speakerForSpan({ start: -10, end: -9 }, turns).speaker, 'spk_0');
  // 无轮次：默认 spk_0（不再注入幻影说话人），无置信度
  assert.deepEqual(speakerForSpan({ start: 0, end: 1 }, []), { speaker: 'spk_0' });
});

test('parseStoredJson 区分缺失与损坏文件，fileExists 判断存在性', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stt-parse-'));
  try {
    const good = join(root, 'good.json');
    await writeFile(good, '{"a":1}');
    assert.deepEqual(await parseStoredJson(good, 'alignment.json'), { a: 1 });
    // 缺失文件：internal/error，消息指明缺的是什么
    await assert.rejects(parseStoredJson(join(root, 'nope.json'), 'alignment.json'),
      (/** @type {any} */ e) => e.code === 'internal/error' && e.message === 'alignment.json is missing for this job');
    // 损坏 JSON：internal/error，消息含文件名与解析器原因
    const bad = join(root, 'bad.json');
    await writeFile(bad, '{oops');
    await assert.rejects(parseStoredJson(bad, 'transcript.json'),
      (/** @type {any} */ e) => e.code === 'internal/error' && e.message.includes('transcript.json is not valid JSON'));
    // fileExists 是 exists 的导出别名
    assert.equal(await fileExists(good), true);
    assert.equal(await fileExists(join(root, 'nope.json')), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('diarizationParams 对请求人数与覆盖人数按 maxSpeakers 封顶', () => {
  const cfg = { diarization: { threshold: 0.5, maxSpeakers: 10, embeddingModel: 'auto', shortTurnSeconds: 1.5 } };
  // request.speakerCount 是硬约束：超过 maxSpeakers 时 numSpeakers/maxSpeakers 都被封顶
  const capped = diarizationParams({ request: { speakerCount: 99 } }, cfg);
  assert.equal(capped.numSpeakers, 10);
  assert.equal(capped.maxSpeakers, 10);
  // 再分片留下的覆盖值同样封顶，但 maxSpeakers 保持全局上限；embedding/threshold/短轮次按覆盖优先
  const ov = diarizationParams({ diarization: { numSpeakers: 99, embedding: 'zh-v2', threshold: 0.6 }, request: {} }, cfg);
  assert.equal(ov.numSpeakers, 10);
  assert.equal(ov.maxSpeakers, 10);
  assert.equal(ov.embedding, 'zh-v2');
  assert.equal(ov.threshold, 0.6);
  assert.equal(ov.shortTurnSeconds, 1.5);
});

/* ═══════════════════ Pipeline.merge：句段合并/过滤/重编号内核 ═══════════════════ */

/** 仅服务 merge() 的最小 Pipeline：merge 只读 config.filters 与 config.merging。 */
function mergePipeline(/** @type {any} */ cfg) {
  return new Pipeline({
    dataRoot: '', store: {}, models: {}, engine: {}, config: cfg,
    spawn: async () => {}, providers: new Map(), resolveFfmpeg: async () => 'ffmpeg',
    secrets: {}, log: () => {}, onChange: () => {},
  });
}

const mergeConfig = { filters: { hallucinationPhrases: [], repeatLimit: 4 }, merging: {} };

test('merge 默认以 0.8 秒间隙合并同说话人未完句（开关可关）', () => {
  const p = mergePipeline(mergeConfig);
  const raw = [
    { start: 0, end: 1, text: '你好', speaker: 'spk_0' },
    { start: 1.5, end: 2.5, text: '世界', speaker: 'spk_0' }, // 间隙 0.5 ≤ 0.8 且前句无句末标点 → 合并
    { start: 3.5, end: 4.5, text: '结束了。', speaker: 'spk_0' }, // 间隙 1.0 > 0.8 → 保持独立
  ];
  const out = p.merge(raw, [], undefined, {});
  assert.equal(out.length, 2);
  assert.equal(out[0].text, '你好世界');
  assert.equal(out[0].start, 0);
  assert.equal(out[0].end, 2.5);
  assert.equal(out[1].text, '结束了。');
  // id 重编号为 1..n
  assert.deepEqual(out.map((s) => s.id), [1, 2]);
  // merging.enabled=false 时跳过合并，碎片原样保留
  const off = mergePipeline({ ...mergeConfig, merging: { enabled: false } });
  assert.deepEqual(off.merge(raw.slice(0, 2), [], undefined, {}).map((s) => s.text), ['你好', '世界']);
});

test('merge A1 路径按 provider 的 fragmentGapSeconds 放宽合并间隙', () => {
  const p = mergePipeline(mergeConfig);
  const raw = [
    { start: 0, end: 1, text: '你好', speaker: 'spk_0' },
    { start: 2, end: 3, text: '世界', speaker: 'spk_0' }, // 间隙 1.0：本地 0.8 不合并，dashscope 1.2 合并
  ];
  // 本地路径（path 非 A1）：默认 0.8s，1.0s 间隙不合并
  assert.equal(p.merge(raw, [], 'A', {}).length, 2);
  // dashscope 声明 fragmentGapSeconds: 1.2 → 1.0s 间隙合并
  const cloud = p.merge(raw, [], 'A1', { fragmentGapSeconds: 1.2 });
  assert.equal(cloud.length, 1);
  assert.equal(cloud[0].text, '你好世界');
  assert.equal(cloud[0].end, 3);
  // 未声明该能力字段时（任何路径）一律回落默认 0.8——放宽由声明驱动
  assert.equal(p.merge(raw, [], 'A1', {}).length, 2);
  // 声明更宽的间隙按声明放宽（取 max），但超过声明值的间隙仍不合并
  const wide = [...raw, { start: 5.6, end: 6, text: '世界之外', speaker: 'spk_0' }];
  assert.equal(p.merge(wide, [], 'A1', { fragmentGapSeconds: 2.5 }).length, 2);
});

test('merge 过滤幻觉短语、纯标点空段与超限重复段', () => {
  const p = mergePipeline({ filters: { hallucinationPhrases: ['谢谢观看'], repeatLimit: 4 }, merging: {} });
  const raw = [
    { start: 0, end: 1, text: '谢谢观看', speaker: 'spk_0' }, // 幻觉短语 → 删
    { start: 1, end: 3, text: '今天天气好', speaker: 'spk_0' },
    { start: 3, end: 4, text: '同一句', speaker: 'spk_1' },
    { start: 4, end: 5, text: '同一句', speaker: 'spk_1' },
    { start: 5, end: 6, text: '同一句', speaker: 'spk_1' },
    { start: 6, end: 7, text: '同一句', speaker: 'spk_1' }, // 同说话人同文本连说 4 次 → 整个 run 回滚删除
    { start: 7, end: 8, text: '。。。', speaker: 'spk_1' }, // 纯标点 → 空段删除
  ];
  const out = p.merge(raw, [], undefined, {});
  assert.equal(out.length, 1);
  assert.equal(out[0].text, '今天天气好');
  // 全部被过滤时输出空数组
  assert.deepEqual(p.merge([{ start: 0, end: 1, text: '谢谢观看', speaker: 'spk_0' }], [], undefined, {}), []);
});

test('merge 按首次出现重编号说话人并保留 ambiguous 标记', () => {
  const p = mergePipeline(mergeConfig);
  const raw = [
    { start: 0, end: 1, text: '甲', speaker: 'B' },
    { start: 1, end: 2, text: '乙', speaker: 'A' },
    { start: 2, end: 3, text: '丙', speaker: 'A', ambiguous: true }, // 与乙同说话人零间隙，但 ambiguous 阻止合并
    { start: 3, end: 4, text: '丁', speaker: 'B' },
    { start: 4, end: 5, text: '戊', speaker: 'A' }, // 与丙之间隔着丁，不合并
  ];
  const out = p.merge(raw, [], undefined, {});
  assert.equal(out.length, 5);
  // 说话人按首次出现重编号：B → spk_0，A → spk_1
  assert.deepEqual(out.map((s) => s.speaker), ['spk_0', 'spk_1', 'spk_1', 'spk_0', 'spk_1']);
  assert.deepEqual(out.map((s) => s.id), [1, 2, 3, 4, 5]);
  // ambiguous 段保留标记，明确归属的段不携带该键
  assert.equal(out[2].ambiguous, true);
  assert.ok(!('ambiguous' in out[0]));
});

test('merge 在 path B 下用轮次对齐标注说话人', () => {
  const p = mergePipeline(mergeConfig);
  const turns = [
    { start: 0, end: 10, speaker: 'spk_0' },
    { start: 10, end: 20, speaker: 'spk_1' },
  ];
  const raw = [
    { start: 1, end: 4, text: 'a' }, // 完全落在 spk_0 轮次内
    { start: 8, end: 12, text: 'b' }, // 跨越轮次边界 → ambiguous
    { start: 30, end: 31, text: 'far' }, // 覆盖不到任何轮次 → 时间最近的轮次
  ];
  const out = p.merge(raw, turns, 'B', {});
  assert.equal(out[0].speaker, 'spk_0');
  assert.ok(!('ambiguous' in out[0])); // 明确归属不带 ambiguous
  assert.equal(out[1].speaker, 'spk_0'); // 两侧各 2s，主导比例打平取先者
  assert.equal(out[1].ambiguous, true);
  assert.equal(out[2].speaker, 'spk_1');
});

test('merge 对词级时间戳中 ≥1s 的段内停顿拆句', () => {
  const p = mergePipeline(mergeConfig);
  const raw = [{
    start: 0, end: 2.6, text: '今天，我们出发。', speaker: 'spk_0',
    words: [{ w: '今天', s: 0, e: 0.5 }, { w: '我们', s: 1.6, e: 2.1 }, { w: '出发', s: 2.1, e: 2.6 }],
  }];
  const out = p.merge(raw, [], undefined, {});
  // 词间停顿 1.1s ≥ 1.0：在'我们'起点前切句，原文按字符切点保留标点
  assert.equal(out.length, 2);
  assert.equal(out[0].text, '今天，');
  assert.equal(out[0].start, 0);
  assert.equal(out[0].end, 0.5);
  assert.deepEqual(out[0].words, [{ w: '今天', s: 0, e: 0.5 }]);
  assert.equal(out[1].text, '我们出发。');
  assert.equal(out[1].start, 1.6);
  assert.equal(out[1].end, 2.6); // 拆出的两句间隙 1.1s 超过默认 0.8s，不会被粘回
});

/* ═══════════════════ rejudgeSegmentSpeakers / rejudgeAndGroup：声纹重判 ═══════════════════ */

/**
 * rejudge fixture：模型目录可编程（status 捕获调用），引擎 /embed 可注入 embeddings 向量。
 * @param {{ debug?: boolean, modelError?: Error, embeddings?: number[][] }} [opts]
 */
async function rejudgeFixture({ debug = false, modelError, embeddings } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'stt-rejudge-'));
  await mkdir(join(root, 'j1'), { recursive: true });
  /** @type {[string, string][]} */
  const statusCalls = [];
  const models = {
    status: async (/** @type {string} */ kind, /** @type {string} */ id) => {
      statusCalls.push([kind, id]);
      if (modelError) throw modelError;
      return { dir: '/fake/emb', installed: true };
    },
    ensure: async () => { throw new Error('ensure should not run when installed'); },
  };
  /** @type {{ path: string, body: any }[]} */
  const embedRequests = [];
  const engine = {
    request: async (/** @type {string} */ path, /** @type {any} */ body) => {
      embedRequests.push({ path, body });
      return { embeddings: body.spans.map((/** @type {any} */ _, i) => (embeddings ? embeddings[i] : [0, 1])) };
    },
  };
  const config = { threads: 2, debug, diarization: { enabled: true, threshold: 0.5, maxSpeakers: 4, embeddingModel: 'auto' } };
  const store = { file: (/** @type {string} */ id, ...parts) => join(root, id, ...parts) };
  const pipeline = new Pipeline({
    dataRoot: root, store, models, engine, config, spawn: async () => {},
    providers: new Map(), resolveFfmpeg: async () => 'ffmpeg', secrets: {}, log: () => {}, onChange: () => {},
  });
  return { pipeline, root, statusCalls, embedRequests };
}

test('rejudge 短路：合格句不足两句不触碰模型，0.3 秒为合格下限', async () => {
  const fx = await rejudgeFixture();
  try {
    const short = [
      { start: 0, end: 0.29, speaker: 'spk_0', text: '甲' },
      { start: 1, end: 1.29, speaker: 'spk_0', text: '乙' },
    ];
    // 两句都短于 REJUDGE_MIN_SECONDS(0.3)：原样返回同一引用，模型解析根本不发生
    const kept = await fx.pipeline.rejudgeSegmentSpeakers('j1', short, { language: 'zh', embedding: 'auto' });
    assert.equal(kept, short);
    assert.equal(fx.statusCalls.length, 0);

    const edge = [
      { start: 0, end: 0.3, speaker: 'spk_0', text: '甲' },
      { start: 1, end: 1.3, speaker: 'spk_0', text: '乙' },
    ];
    // 恰好 0.3s 即合格：走完整链路（模型目录被解析），嵌入无锚时标签保持不变
    const out = await fx.pipeline.rejudgeSegmentSpeakers('j1', edge, { language: 'zh', embedding: 'auto' });
    assert.equal(fx.statusCalls.length, 1);
    assert.deepEqual(fx.statusCalls[0], ['embedding', 'zh']);
    assert.deepEqual(out, edge);
    assert.notEqual(out, edge); // 返回克隆数组而非原引用
  } finally {
    await rm(fx.root, { recursive: true, force: true });
  }
});

test('rejudge 全链路：解析嵌入模型、调用 /embed 并按声纹重判说话人', async () => {
  const fx = await rejudgeFixture({ embeddings: [[1, 0], [0, 1], [0, 1]] });
  try {
    const segments = [
      { start: 0, end: 2.5, speaker: 'spk_0', text: '甲说话' }, // ≥2s：锚定 spk_0 质心
      { start: 2.5, end: 3.0, speaker: 'spk_0', text: '乙插话' }, // 0.5s：合格但不足以锚定
      { start: 3.0, end: 5.5, speaker: 'spk_1', text: '乙说话' }, // ≥2s：锚定 spk_1 质心
    ];
    const out = await fx.pipeline.rejudgeSegmentSpeakers('j1', segments, { language: 'zh', embedding: 'auto' });
    // 四步解析链：auto + 中文 → 'zh' 目录条目 → 已安装（不走 ensure）→ 模型路径
    assert.deepEqual(fx.statusCalls, [['embedding', 'zh']]);
    assert.equal(fx.embedRequests.length, 1);
    const req = fx.embedRequests[0];
    assert.equal(req.path, '/embed');
    assert.equal(req.body.embModel, join('/fake/emb', '3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx'));
    assert.equal(req.body.wavPath, join(fx.root, 'j1', 'audio-16k.wav'));
    assert.equal(req.body.numThreads, 2);
    assert.deepEqual(req.body.spans, [{ start: 0, end: 2.5 }, { start: 2.5, end: 3.0 }, { start: 3.0, end: 5.5 }]);
    // 声纹 [0,1] 与 spk_1 质心完全一致：中段重判为 spk_1，置信度 1
    assert.equal(out[1].speaker, 'spk_1');
    assert.equal(out[1].speakerConfidence, 1);
    // 锚段标签不变，但按最终质心重新打分
    assert.equal(out[0].speaker, 'spk_0');
    assert.equal(out[0].speakerConfidence, 1);
    assert.equal(out[2].speaker, 'spk_1');
  } finally {
    await rm(fx.root, { recursive: true, force: true });
  }
});

test('rejudgeAndGroup 重抛取消而不是吞掉（吞掉会让取消的任务带旧标签落 done）', async () => {
  const fx = await rejudgeFixture();
  try {
    const segments = [{ id: 1, start: 0, end: 1, text: '甲', speaker: 'spk_0' }];
    fx.pipeline.rejudgeSegmentSpeakers = async () => { throw new SttError('job/cancelled', 'cancelled by user'); };
    const ac = new AbortController();
    await assert.rejects(
      fx.pipeline.rejudgeAndGroup('j1', segments, { language: 'zh', embedding: 'auto' }, ac.signal),
      (/** @type {any} */ e) => e.code === 'job/cancelled',
    );
    // signal 已 abort 时错误码非取消也放行，交给 run() 统一判定终态
    const ac2 = new AbortController();
    ac2.abort();
    fx.pipeline.rejudgeSegmentSpeakers = async () => { throw new Error('socket hang up'); };
    await assert.rejects(fx.pipeline.rejudgeAndGroup('j1', segments, {}, ac2.signal));
  } finally {
    await rm(fx.root, { recursive: true, force: true });
  }
});

test('rejudgeAndGroup 失败时保留原句段并按 debug 落盘诊断', async () => {
  const boom = new SttError('model/not-found', '下载失败');
  const segments = [
    { start: 0, end: 2.5, speaker: 'spk_0', text: '甲说话' },
    { start: 2.5, end: 3.0, speaker: 'spk_0', text: '乙插话' },
    { start: 3.0, end: 5.5, speaker: 'spk_1', text: '乙说话' },
  ];
  const fx = await rejudgeFixture({ debug: true, modelError: boom });
  try {
    const logCalls = [];
    fx.pipeline.log = (/** @type {string} */ msg) => logCalls.push(msg);
    const out = await fx.pipeline.rejudgeAndGroup('j1', segments, { language: 'zh', embedding: 'auto', maxSpeakers: 4 }, undefined);
    // 失败回退：返回原句段（同一引用），日志说明跳过原因
    assert.equal(out, segments);
    assert.equal(logCalls.length, 1);
    assert.ok(logCalls[0].includes('speaker re-judgement skipped'));
    const debugFile = JSON.parse(await readFileText(join(fx.root, 'j1', 'diarize-debug.json')));
    assert.equal(debugFile.ok, false);
    assert.equal(debugFile.code, 'model/not-found');
  } finally {
    await rm(fx.root, { recursive: true, force: true });
  }

  // 非 debug 配置：不落盘诊断文件
  const quiet = await rejudgeFixture({ debug: false, modelError: boom });
  try {
    await quiet.pipeline.rejudgeAndGroup('j1', segments, {}, undefined);
    await assert.rejects(access(join(quiet.root, 'j1', 'diarize-debug.json')), { code: 'ENOENT' });
  } finally {
    await rm(quiet.root, { recursive: true, force: true });
  }
});

test('rejudgeAndGroup 成功时按轮次分块并落盘 ok 诊断', async () => {
  const fx = await rejudgeFixture({ debug: true, embeddings: [[1, 0], [0, 1], [0, 1]] });
  try {
    const segments = [
      { start: 0, end: 2.5, speaker: 'spk_0', text: '甲说话' },
      { start: 2.5, end: 3.0, speaker: 'spk_0', text: '乙插话' },
      { start: 3.0, end: 5.5, speaker: 'spk_1', text: '乙说话' },
    ];
    const out = await fx.pipeline.rejudgeAndGroup('j1', segments, { language: 'zh', embedding: 'auto', maxSpeakers: 4 }, undefined);
    // 重判后中段并入 spk_1：相邻同说话人块融合为 [2.5, 5.5]
    assert.equal(out.length, 2);
    assert.equal(out[0].speaker, 'spk_0');
    assert.equal(out[1].speaker, 'spk_1');
    assert.equal(out[1].start, 2.5);
    assert.equal(out[1].end, 5.5);
    const debugFile = JSON.parse(await readFileText(join(fx.root, 'j1', 'diarize-debug.json')));
    assert.equal(debugFile.ok, true);
    assert.equal(debugFile.blocks, 2);
    assert.equal(debugFile.speakers, 2);
  } finally {
    await rm(fx.root, { recursive: true, force: true });
  }
});

/** 小工具：同步读文本文件（node:fs/promises 的 readFile 在 fixture 外引用更冗长）。 */
function readFileText(/** @type {string} */ file) {
  return import('node:fs/promises').then((fs) => fs.readFile(file, 'utf8'));
}

/* ═══════════════════ Pipeline.run：provider 分发与结果归一化 ═══════════════════ */

/** ffmpeg 探测通过时的 stderr 样本（时长 10s / wav 容器 / pcm_s16le 编码）。 */
const PROBE_STDERR_OK = [
  "Input #0, wav, from 'a.wav':",
  '  Duration: 00:00:10.00, start: 0.000000, bitrate: 128 kb/s',
  '    Stream #0:0: Audio: pcm_s16le, 16000 Hz, mono, s16',
].join('\n');

const OK_SEGMENTS = [
  { start: 0, end: 1, text: '你好。' },
  { start: 1, end: 2, text: '再见。' },
];

/**
 * run() fixture：ffmpeg 由 spawn 桩模拟（探测走 Node 风格 child，解码走 DSH 风格 handle）。
 * @param {{ stderrText?: string, provider?: any, jobOverrides?: any }} [opts]
 */
async function runFixture({ stderrText, provider, jobOverrides, fetchImpl, secrets = {}, configOverrides } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'stt-run-'));
  const jobDir = join(root, 'j1');
  await mkdir(jobDir, { recursive: true });
  await writeFile(join(jobDir, 'input.wav'), '');
  /** @type {any} */
  let record = {
    id: 'j1', createdAt: '2026-01-01T00:00:00Z', provider: 'dashscope', state: 'queued',
    input: { source: 'upload', name: 'a.wav', ext: '.wav' },
    // 云端 provider 默认带授权；需要测 consent 守门时用 jobOverrides 覆盖掉
    request: { language: 'zh', diarization: false, cloudConsent: true },
    ...jobOverrides,
  };
  const store = {
    get: async () => ({ ...record }),
    file: (/** @type {string} */ id, ...parts) => join(root, id, ...parts),
    dir: (/** @type {string} */ id) => join(root, id),
    update: async (/** @type {string} */ _id, /** @type {(r: any) => any} */ mutate) => { record = mutate({ ...record }); return { ...record }; },
  };
  const spawn = (/** @type {string[]} */ argv) => {
    if (argv.includes('-progress')) {
      // 解码：产出 >44 字节的假 WAV（真实内容不重要，pipeline 只 stat 尺寸）
      writeFileSync(argv[argv.length - 1], Buffer.alloc(64));
      return {
        stdout: new EventEmitter(), stderr: new EventEmitter(),
        done: Promise.resolve({ exitCode: 0, signal: null }), terminate() {},
      };
    }
    // 探测：异步吐出媒体信息后退出（Node child 风格，startProcess 监听 exit）
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    queueMicrotask(() => {
      child.stderr.emit('data', Buffer.from(stderrText ?? PROBE_STDERR_OK));
      child.emit('exit', 0, null);
    });
    return child;
  };
  /** @type {any[]} */
  const transcribeCalls = [];
  const dashProvider = provider ?? {
    id: 'dashscope', label: '测试云', path: 'A1', input: 'file', diarizes: true, cloud: true,
    transcribe: async (/** @type {any} */ o) => {
      transcribeCalls.push(o);
      return { provider: 'dashscope', model: 'paraformer-v2', language: 'zh', path: 'A1', segments: OK_SEGMENTS };
    },
  };
  const config = {
    ffmpegPath: undefined,
    jobs: { maxDurationMinutes: 10, keepWav: 'never' },
    filters: { hallucinationPhrases: [], repeatLimit: 4 },
    merging: {},
    diarization: { enabled: false, threshold: 0.5, maxSpeakers: 4, embeddingModel: 'auto', shortTurnSeconds: 2 },
    output: { timestamps: true, srtSpeakerPrefix: false },
    debug: false,
    threads: 2,
    ...configOverrides,
  };
  /** @type {string[]} */
  const logCalls = [];
  /** @type {any[]} */
  const changes = [];
  const pipeline = new Pipeline({
    dataRoot: root, store, models: {}, engine: {}, config, spawn,
    providers: new Map([['dashscope', dashProvider]]), resolveFfmpeg: async () => '/usr/bin/ffmpeg',
    fetchImpl, secrets,
    log: (/** @type {string} */ msg) => logCalls.push(msg), onChange: (/** @type {any} */ job) => changes.push(job),
  });
  return { pipeline, root, record: () => record, transcribeCalls, logCalls, changes, config };
}

test('run 成功路径：转写、合并、导出 transcript.json 并清理 WAV', async () => {
  const fx = await runFixture({});
  try {
    const record = await fx.pipeline.run('j1', new AbortController().signal);
    assert.equal(record.state, 'done');
    assert.equal(record.progress.phase, 'done');
    assert.equal(record.progress.percent, 100);
    assert.equal(record.error, null);
    assert.equal(record.result.segments, 2);
    assert.equal(record.result.speakers, 1);
    assert.equal(record.result.durationSeconds, 10);
    assert.ok(record.result.elapsedMs >= 0);
    assert.ok('transcribing' in record.timings);
    // 转写阶段收到的上下文：本地文件路径不产生 upload，无分轨轮次
    assert.equal(fx.transcribeCalls.length, 1);
    const o = fx.transcribeCalls[0];
    assert.equal(o.job.id, 'j1');
    assert.equal(o.wavPath, join(fx.root, 'j1', 'audio-16k.wav'));
    assert.deepEqual(o.turns, []);
    assert.deepEqual(o.vadSpans, []);
    assert.equal(o.upload, undefined);
    assert.equal(o.media.durationSeconds, 10);
    assert.equal(o.media.audioCodec, 'pcm_s16le');
    // transcript.json 落盘且为规范结构（说话人归一为 spk_0，id 从 0 起）
    const t = JSON.parse(await readFileText(record.result.transcriptPath));
    assert.equal(t.version, 1);
    assert.equal(t.jobId, 'j1');
    assert.deepEqual(t.segments.map((s) => s.id), [0, 1]);
    assert.equal(t.segments[0].speaker, 'spk_0');
    assert.equal(t.engine.provider, 'dashscope');
    assert.equal(t.engine.model, 'paraformer-v2');
    assert.equal(t.engine.path, 'A1');
    assert.equal(t.diarization, null);
    // 无 turns / vadSpans → 不写 alignment.json
    await assert.rejects(access(join(fx.root, 'j1', 'alignment.json')), { code: 'ENOENT' });
    // keepWav: never → 解码产物清理
    await assert.rejects(access(join(fx.root, 'j1', 'audio-16k.wav')), { code: 'ENOENT' });
    assert.equal(fx.changes.at(-1).state, 'done');
  } finally {
    await rm(fx.root, { recursive: true, force: true });
  }
});

test('run 拒绝未知 provider 与缺少云端授权的云端 provider', async () => {
  // provider 名不在注册表 → provider/unknown
  const fx1 = await runFixture({ jobOverrides: { provider: 'ghost' } });
  try {
    const r1 = await fx1.pipeline.run('j1', new AbortController().signal);
    assert.equal(r1.state, 'failed');
    assert.equal(r1.error.code, 'provider/unknown');
    assert.ok(r1.error.message.includes('no provider named "ghost"'));
    assert.equal(fx1.transcribeCalls.length, 0);
  } finally {
    await rm(fx1.root, { recursive: true, force: true });
  }
  // 云端 provider 无 request.cloudConsent → provider/consent-required（守门先于输入解析）
  const fx2 = await runFixture({ jobOverrides: { request: { language: 'zh', diarization: false } } });
  try {
    const r2 = await fx2.pipeline.run('j1', new AbortController().signal);
    assert.equal(r2.state, 'failed');
    assert.equal(r2.error.code, 'provider/consent-required');
    assert.equal(fx2.transcribeCalls.length, 0);
  } finally {
    await rm(fx2.root, { recursive: true, force: true });
  }
});

test('run 的失败路径：转写抛错与超长音频', async () => {
  // 转写失败 → failed + error 落档 + 日志 + WAV 清理
  const fx1 = await runFixture({
    provider: {
      id: 'dashscope', label: '测试云', path: 'A1', input: 'file', diarizes: true, cloud: true,
      transcribe: async () => { throw new SttError('provider/http', '转写失败'); },
    },
    jobOverrides: { request: { language: 'zh', diarization: false, cloudConsent: true } },
  });
  try {
    const r = await fx1.pipeline.run('j1', new AbortController().signal);
    assert.equal(r.state, 'failed');
    assert.equal(r.error.code, 'provider/http');
    assert.equal(r.error.message, '转写失败');
    assert.ok(fx1.logCalls.some((m) => m.includes('job j1 failed: provider/http')));
    await assert.rejects(access(join(fx1.root, 'j1', 'audio-16k.wav')), { code: 'ENOENT' });
    assert.equal(fx1.changes.at(-1).state, 'failed');
  } finally {
    await rm(fx1.root, { recursive: true, force: true });
  }
  // 探测到 20 分钟音频超过 10 分钟上限 → upload/too-long，转写不会开始
  const fx2 = await runFixture({ stderrText: PROBE_STDERR_OK.replace('00:00:10.00', '00:20:00.00') });
  try {
    const r = await fx2.pipeline.run('j1', new AbortController().signal);
    assert.equal(r.state, 'failed');
    assert.equal(r.error.code, 'upload/too-long');
    assert.ok(r.error.message.includes('the limit is 10 minutes'));
    assert.equal(fx2.transcribeCalls.length, 0);
  } finally {
    await rm(fx2.root, { recursive: true, force: true });
  }
});

/* ═══════════════ 取消终态守卫：迟到的进度写不得覆盖终态 ═══════════════ */

test('set 的终态守卫：终态落盘后的迟到进度写被丢弃，进行中状态照常推进', async () => {
  let record = { id: 'j1', state: 'cancelled', progress: { phase: 'cancelled', percent: 100 } };
  const store = {
    get: async () => ({ ...record }),
    update: async (/** @type {string} */ _id, /** @type {(r: any) => any} */ mutate) => { record = mutate({ ...record }); return { ...record }; },
  };
  const pipeline = new Pipeline({ dataRoot: '/tmp', store, models: {}, engine: {}, config: {}, providers: new Map(), resolveFfmpeg: async () => '', secrets: {} });
  // 上传流尾巴的迟到写（abort 后 pipe 链残余 chunk 触发的 onProgress）：终态后到达 → 整条丢弃
  const out = await pipeline.set('j1', 'uploading', 50, {});
  assert.equal(out.state, 'cancelled');
  assert.deepEqual(out.progress, { phase: 'cancelled', percent: 100 });
  // 进行中 → 照常推进
  record = { id: 'j1', state: 'uploading', progress: { phase: 'uploading', percent: 10 } };
  const out2 = await pipeline.set('j1', 'uploading', 50, {});
  assert.equal(out2.state, 'uploading');
  assert.equal(out2.progress.percent, 50);
});

test('run rejudge 阶段取消：取消被重抛并落 cancelled，绝不带旧标签落 done（review HIGH-1）', async () => {
  // vendor 声明的 diarization 让 run() 走进 rejudgeAndGroup；rejudgeSegmentSpeakers 被替换成
  // 一个只有 abort 才会拒绝的挂起 Promise——模拟声纹重判中途取消。
  const transcribeCalls = [];
  const fx = await runFixture({
    configOverrides: { diarization: { enabled: true, threshold: 0.5, maxSpeakers: 4, embeddingModel: 'auto', shortTurnSeconds: 2 } },
    provider: {
      id: 'dashscope', label: '测试云', path: 'A1', input: 'file', diarizes: true, cloud: true,
      transcribe: async (/** @type {any} */ o) => {
        transcribeCalls.push(o);
        return { provider: 'dashscope', model: 'paraformer-v2', language: 'zh', path: 'A1', segments: OK_SEGMENTS, diarization: { method: 'vendor' } };
      },
    },
  });
  try {
    let started;
    const rejudgeStarted = new Promise((/** @type {() => void} */ r) => { started = r; });
    fx.pipeline.rejudgeSegmentSpeakers = (jobId, segs, opts) => {
      started();
      return new Promise((/** @type {any} */ _, /** @type {any} */ rej) => {
        opts.signal?.addEventListener('abort', () => rej(new SttError('job/cancelled', 'cancelled by user')));
      });
    };
    const ac = new AbortController();
    const p = fx.pipeline.run('j1', ac.signal);
    await rejudgeStarted;
    ac.abort(new Error('cancelled by user'));
    const record = await p;
    assert.equal(record.state, 'cancelled'); // 修复前：rejudgeAndGroup 吞取消 → 误报 'done'
    assert.equal(fx.changes.at(-1).state, 'cancelled');
    assert.equal(transcribeCalls.length, 1); // 取消发生在转写完成之后，恰好落在 rejudge 窗口
  } finally {
    await rm(fx.root, { recursive: true, force: true });
  }
});

test('run 上传中取消：abort 打断 S3 上传并落终态，迟到进度写不回滚状态', async () => {
  // 假 fetch：S3 PUT 挂起；abort 后由测试按真 fetch 语义触发 AbortError reject
  let rejectPut = () => {};
  const putCalls = [];
  const fetchImpl = (/** @type {string} */ url, /** @type {any} */ init) => {
    putCalls.push({ url, init });
    return new Promise((_resolve, reject) => { rejectPut = () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })); });
  };
  const fx = await runFixture({
    provider: {
      id: 'dashscope', label: '测试云', path: 'A1', input: 'url', diarizes: true, cloud: true,
      transcribe: async () => { throw new Error('取消应在上传阶段生效，不该到达转写'); },
    },
    fetchImpl,
    secrets: { get: async (_scope, field) => (field === 'accessKeyId' ? 'AKID' : field === 'secretAccessKey' ? 'SECRET' : undefined) },
    // providers.dashscope 是 chooseUploaders 的既有访问路径（temporaryOss 分支），桩必须带全
    configOverrides: { storage: { enabled: true, endpoint: 'https://s3.test', bucket: 'bucket', region: 'us-east-1', forcePathStyle: true, presignTtlHours: 1, deleteAfter: true }, providers: { dashscope: { temporaryOss: false } } },
  });
  const controller = new AbortController();
  try {
    const runP = fx.pipeline.run('j1', controller.signal);
    for (let i = 0; i < 200 && putCalls.length === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
    assert.equal(putCalls.length, 1); // 已进入 S3 上传
    assert.equal(fx.record().state, 'uploading');
    // 与 service.cancel 同款：abort 携带 job/cancelled；假 fetch 随 abort reject AbortError
    controller.abort(new SttError('job/cancelled', 'cancelled by user'));
    rejectPut();
    const record = await runP;
    assert.equal(record.state, 'cancelled');
    assert.equal(record.progress.phase, 'cancelled');
    assert.equal(record.error?.code, 'job/cancelled');
    assert.equal(record.error?.details, undefined); // 取消错误不塞 relays 详情
    // 终态落盘后，上传流尾巴的迟到进度写到达——不得覆盖终态（回归：上传中取消曾停在 uploading）
    await fx.pipeline.set('j1', 'uploading', 50, {});
    assert.equal(fx.record().state, 'cancelled');
    assert.equal(fx.record().progress.phase, 'cancelled');
  } finally {
    await rm(fx.root, { recursive: true, force: true });
  }
});

/* ═══════════════════ reassignSegmentSpeakers / renameSpeakers：人工修正内核 ═══════════════════ */

/** transcript.json fixture 的三段：spk_0 两段（带词级时间戳）+ spk_1 一段。 */
function reassignSegments() {
  return [
    { start: 0, end: 2, speaker: 'spk_0', text: '今天天气很好。', speakerConfidence: 0.9,
      words: [{ w: '今天', s: 0, e: 0.5 }, { w: '天气', s: 0.5, e: 1.0 }, { w: '很好', s: 1.0, e: 2.0 }] },
    { start: 2, end: 4, speaker: 'spk_0', text: '我们出发吧。',
      words: [{ w: '我们', s: 2, e: 2.5 }, { w: '出发', s: 2.5, e: 3.2 }, { w: '吧', s: 3.2, e: 4 }] },
    { start: 4, end: 6, speaker: 'spk_1', text: '再见。', speakerConfidence: 0.4 },
  ];
}

/** reassign/rename fixture：真实 buildTranscript 结构落盘，persist 走真实 writeAtomic。 */
async function transcriptFixture() {
  const root = await mkdtemp(join(tmpdir(), 'stt-reassign-'));
  const jobDir = join(root, 'j1');
  await mkdir(jobDir, { recursive: true });
  const transcript = buildTranscript({
    jobId: 'j1', createdAt: '2026-01-01T00:00:00Z',
    input: { name: 'a.wav', durationSeconds: 6 },
    engine: { provider: 'local', model: 'paraformer', language: 'zh', diarization: 'sherpa-onnx pyannote segmentation + embedding', path: 'A' },
    segments: reassignSegments(), diarization: null,
  });
  await writeFile(join(jobDir, 'transcript.json'), JSON.stringify(transcript, null, 2));
  /** @type {any} */
  let record = { id: 'j1', state: 'done' };
  const store = {
    get: async () => ({ ...record }),
    file: (/** @type {string} */ id, ...parts) => join(root, id, ...parts),
    dir: (/** @type {string} */ id) => join(root, id),
    update: async (/** @type {string} */ _id, /** @type {(r: any) => any} */ mutate) => { record = mutate({ ...record }); return { ...record }; },
  };
  /** @type {any[]} */
  const changes = [];
  const pipeline = new Pipeline({
    dataRoot: root, store, models: {}, engine: {}, config: { diarization: { enabled: true } },
    spawn: async () => {}, providers: new Map(), resolveFfmpeg: async () => 'ffmpeg', secrets: {},
    log: () => {}, onChange: (/** @type {any} */ job) => changes.push(job),
  });
  return {
    pipeline, root, record: () => record, changes,
    stored: () => readFileText(join(jobDir, 'transcript.json')).then((s) => JSON.parse(s)),
  };
}

test('reassign 合并相邻段：白名单字段与 words 拼接，置信度丢弃', async () => {
  const fx = await transcriptFixture();
  try {
    const { transcript } = await fx.pipeline.reassignSegmentSpeakers('j1', [{ mergeIds: [0, 1] }]);
    assert.equal(transcript.segments.length, 2);
    const m = transcript.segments[0];
    assert.equal(m.id, 0);
    assert.equal(m.start, 0);
    assert.equal(m.end, 4); // end 取后者
    assert.equal(m.text, '今天天气很好。我们出发吧。');
    assert.equal(m.speaker, 'spk_0');
    // words 数组拼接：两段的词表串联
    assert.deepEqual(m.words.map((w) => w.w), ['今天', '天气', '很好', '我们', '出发', '吧']);
    // 白名单合并：人工确认过的旧置信度不保留
    assert.ok(!('speakerConfidence' in m));
    // refreshTranscript 重算说话人统计
    assert.equal(transcript.speakers[0].segments, 1);
    assert.equal(transcript.speakers[0].seconds, 4);
    // 落盘一致
    const stored = await fx.stored();
    assert.equal(stored.segments[0].end, 4);
  } finally {
    await rm(fx.root, { recursive: true, force: true });
  }
});

test('reassign 词级拆分：文本按词界切开，切点时间落在词边界', async () => {
  const fx = await transcriptFixture();
  try {
    const { transcript } = await fx.pipeline.reassignSegmentSpeakers('j1', [{ id: 1, splitAt: 1 }]);
    assert.equal(transcript.segments.length, 4);
    const left = transcript.segments[1];
    const right = transcript.segments[2];
    // applySplits 给右半分配 max(已存 id)+1=3 的新 id，但 refreshTranscript 落盘前按顺序重编为 0..n-1
    assert.deepEqual([left.id, right.id], [1, 2]);
    // applySplits 读词的 .e/.s（词结构 {w,s,e}），切点取前词结束=后词开始=2.5，两半时间无缝衔接；
    // 词级时间戳缺失时回退链仍落段边界（防 --:-- 渲染）。
    assert.equal(left.text, '我们');
    assert.equal(left.start, 2);
    assert.equal(left.end, 2.5);
    assert.equal(right.text, '出发吧');
    assert.equal(right.start, 2.5);
    assert.equal(right.end, 4);
    assert.equal(right.speaker, 'spk_0');
  } finally {
    await rm(fx.root, { recursive: true, force: true });
  }
});

test('reassign 字符级拆分：切点时间按段跨度线性插值', async () => {
  const fx = await transcriptFixture();
  try {
    const { transcript } = await fx.pipeline.reassignSegmentSpeakers('j1', [{ id: 2, splitChar: 1 }]);
    assert.equal(transcript.segments.length, 4);
    const left = transcript.segments[2];
    const right = transcript.segments[3];
    assert.deepEqual([left.id, right.id], [2, 3]);
    assert.equal(left.text, '再');
    assert.equal(left.start, 4);
    assert.equal(left.end, 4.67); // round((4 + 2 * 1/3) * 100) / 100
    assert.equal(right.text, '见。');
    assert.equal(right.start, 4.67);
    assert.equal(right.end, 6);
  } finally {
    await rm(fx.root, { recursive: true, force: true });
  }
});

test('reassign 重指派说话人：换人丢弃置信度、同人保留', async () => {
  const fx = await transcriptFixture();
  try {
    const { transcript } = await fx.pipeline.reassignSegmentSpeakers('j1', [{ id: 2, speaker: 'spk_0' }]);
    const moved = transcript.segments[2];
    assert.equal(moved.speaker, 'spk_0');
    assert.equal(moved.speakerConfidence, undefined); // 人工决定没有置信度
  } finally {
    await rm(fx.root, { recursive: true, force: true });
  }
  // 同说话人重指派：原样保留（置信度不动）
  const fx2 = await transcriptFixture();
  try {
    const t2 = await fx2.pipeline.reassignSegmentSpeakers('j1', [{ id: 0, speaker: 'spk_0' }]);
    assert.equal(t2.transcript.segments[0].speakerConfidence, 0.9);
  } finally {
    await rm(fx2.root, { recursive: true, force: true });
  }
});

test('reassign 校验拒绝非法批次', async () => {
  /** @type {[any[], string | null][]} */
  const cases = [
    [[], 'no segment changes given'],
    [[{ id: 9, speaker: 'spk_0' }], 'unknown segment id 9'],
    [[{ mergeIds: [0, 2] }], 'merge requires adjacent segments 0, 2'],
    [[{ mergeIds: [0, 1] }, { mergeIds: [1, 2] }], 'overlap another merge'],
    [[{ mergeIds: [0, 1] }, { id: 0, speaker: 'spk_1' }], 'merged in this batch'],
    [[{ id: 2, splitAt: 1 }], 'out of range'], // id 2 无 words → splitAt 必然越界
    [[{ id: 1, splitAt: 0 }], 'out of range'],
    [[{ id: 1, splitAt: 3 }], 'out of range'], // words.length=3，合法范围 1..2
    [[{ id: 1, splitAt: 1.5 }], 'out of range'], // 非整数
    [[{ id: 2, splitChar: 0 }], 'out of range'],
    [[{ id: 2, splitChar: 3 }], 'out of range'], // '再见。' 共 3 个字符，合法范围 1..2
    [[{ id: 0, speaker: 'spk_9' }], 'unknown speaker "spk_9"'],
  ];
  for (const [changes, msg] of cases) {
    const fx = await transcriptFixture();
    try {
      await assert.rejects(fx.pipeline.reassignSegmentSpeakers('j1', changes), (/** @type {any} */ e) => {
        assert.equal(e.code, 'job/invalid-state');
        if (msg) assert.ok(e.message.includes(msg), `消息 "${e.message}" 应包含 "${msg}"`);
        return true;
      });
    } finally {
      await rm(fx.root, { recursive: true, force: true });
    }
  }
});

test('renameSpeakers 支持改名、清空与未知说话人', async () => {
  const fx = await transcriptFixture();
  try {
    const { transcript, record } = await fx.pipeline.renameSpeakers('j1', { spk_0: '张三', spk_1: '  ' });
    assert.equal(transcript.speakers[0].name, '张三');
    // trim 后为空串 → 清掉显示名；refreshTranscript 重建后 name 键恒在（回落为空串）
    assert.equal(transcript.speakers[1].name, '');
    assert.equal(transcript.speakers[1].label, '说话人 2'); // 默认标签与统计不动
    assert.deepEqual(record.speakerNames, { spk_0: '张三', spk_1: '' });
    const stored = await fx.stored();
    assert.equal(stored.speakers[0].name, '张三');
    assert.equal(stored.speakers[1].name, '');
  } finally {
    await rm(fx.root, { recursive: true, force: true });
  }
  // 未知说话人 id：transcript 不动，但 job 记录仍合并该改名（幂等无害）
  const fx2 = await transcriptFixture();
  try {
    const r2 = await fx2.pipeline.renameSpeakers('j1', { spk_9: '路人' });
    assert.deepEqual(r2.transcript.speakers.map((s) => s.name), ['', '']);
    assert.equal(r2.record.speakerNames.spk_9, '路人');
  } finally {
    await rm(fx2.root, { recursive: true, force: true });
  }
});
