import test from 'node:test';
import assert from 'node:assert/strict';
import { applySpeakerRenames, buildTranscript, defaultSpeakerLabel, speakerDisplayName } from '../src/shared/transcript.js';

/** Minimal segment without word timings. */
function seg(speaker, start, end, text) {
  return /** @type {any} */ ({ speaker, start, end, text, words: [] });
}

function mini() {
  return buildTranscript({
    jobId: 'j1', createdAt: 0,
    segments: [seg('spk_7', 0, 1, '你好'), seg('spk_2', 1, 2.5, '世界'), seg('spk_7', 2.5, 4, '再见')],
    input: { name: 'a.wav', durationSeconds: 4 },
    diarization: null, speakerNames: {},
  });
}

test('buildTranscript renumbers raw speaker labels to spk_N by first appearance', () => {
  const t = mini();
  assert.deepEqual(t.speakers.map((s) => s.id), ['spk_0', 'spk_1']);
  assert.deepEqual(t.segments.map((s) => s.speaker), ['spk_0', 'spk_1', 'spk_0']);
  assert.deepEqual(t.segments.map((s) => s.id), [0, 1, 2]);
  assert.equal(t.speakers[0].segments, 2);
  assert.equal(t.speakers[0].seconds, 2.5);
  assert.equal(t.speakers[1].seconds, 1.5);
});

test('applySpeakerRenames trims names, returns a new transcript and leaves the input untouched', () => {
  const t = mini();
  const renamed = applySpeakerRenames(t, { spk_0: ' 张三 ', spk_9: '不存在' });
  assert.equal(renamed.speakers.find((s) => s.id === 'spk_0').name, '张三');
  assert.equal(renamed.speakers.find((s) => s.id === 'spk_1').name, '');
  assert.notEqual(renamed, t);
  assert.equal(t.speakers.find((s) => s.id === 'spk_0').name, '');
});

test('speakerDisplayName falls back to the default label when no rename exists', () => {
  const t = mini();
  const named = applySpeakerRenames(t, { spk_1: '李四' });
  assert.equal(speakerDisplayName(named, 'spk_1'), '李四');
  assert.equal(speakerDisplayName(named, 'spk_0'), defaultSpeakerLabel('spk_0'));
  assert.equal(speakerDisplayName(named, 'spk_404'), defaultSpeakerLabel('spk_404'));
});
