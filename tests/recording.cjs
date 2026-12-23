const test = require('node:test');
const assert = require('node:assert/strict');
const { loadTs } = require('./helpers/loadEntryStore.cjs');

function setup(fail) {
  let grant, stopped = 0, started = 0;
  const stream = { getTracks: () => [{ stop() { stopped++; } }] };
  const navigator = { mediaDevices: { getUserMedia: () => new Promise(resolve => { grant = () => resolve(stream); }) } };
  class MediaRecorder {
    static isTypeSupported() { return true; }
    constructor() { if (fail === 'constructor') throw Error(fail); }
    start() {
      if (fail === 'start') throw Error(fail);
      this.state = 'recording';
      started++;
    }
    stop() {
      this.state = 'inactive';
      this.ondataavailable?.({ data: new Blob(['sound']) });
      this.onstop?.();
    }
  }
  const { VoiceRecorder } = loadTs('src/memos/ui/voiceRecorder.ts', {}, { navigator, MediaRecorder, Blob });
  return { recorder: new VoiceRecorder(), grant: () => grant(), counts: () => [started, stopped] };
}

test('a delayed microphone grant after cancellation releases the track without recording', async () => {
  const s = setup();
  const pending = s.recorder.start();
  s.recorder.cancel();
  s.grant();
  await pending;
  assert.deepEqual(s.counts(), [0, 1]);
  assert.equal(s.recorder.isRecording, false);
});

test('recorder failures release the microphone and allow retry', async () => {
  for (const fail of ['constructor', 'start']) {
    const s = setup(fail);
    const pending = s.recorder.start();
    s.grant();
    await assert.rejects(pending);
    assert.deepEqual(s.counts(), [0, 1]);
    assert.equal(s.recorder.busy, false);
  }
});

test('only one editor can start recording, and stop includes the last chunk', async () => {
  const s = setup();
  const pending = s.recorder.start();
  assert.equal(s.recorder.busy, true);
  assert.equal(await s.recorder.start(), false);
  s.grant();
  await pending;
  const clip = await s.recorder.stop();
  assert.equal(clip.buffer.byteLength, 5);
  assert.equal(s.recorder.busy, false);
  assert.deepEqual(s.counts(), [1, 1]);
});
