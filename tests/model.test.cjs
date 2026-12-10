const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { dueJobs, editJob, jobStatus, mergeSchedule, removeJob, safeFilename, timestamp, wallTime } = require('../src/model.cjs');
const { loadState, recoverRecordings, saveState } = require('../src/store.cjs');
const { keepRecording, mp4Name } = require('../src/video.cjs');

const offset = '+03:00';
const slot = {
  title: 'Лекция', start: '2026-12-07T17:40', end: '2026-12-07T19:15',
  teacher: 'Преподаватель', room: '', url: '', kind: 'lecture',
};
const url = 'https://telemost.yandex.ru/j/1234567';
const start = timestamp(slot.start, offset);

test('schedules in the document time zone and refuses invalid dates', () => {
  assert.equal(start, Date.parse('2026-12-07T14:40:00Z'));
  assert.equal(wallTime(start, offset), slot.start);
  assert.equal(wallTime(start, '-05:30'), '2026-12-07T09:10');
  assert.throws(() => timestamp('2026-02-30T12:30', offset));
  assert.throws(() => timestamp(slot.start, '+15:00'));
});

test('adding a URL on reimport enables live recording and respects times', () => {
  const imported = mergeSchedule([], [slot], start - 60_000, offset);
  assert.equal(jobStatus(imported[0], start - 60_000, offset), 'no-link');
  const updated = mergeSchedule(imported, [{ ...slot, url }], start - 60_000, offset);
  assert.equal(updated.length, 1);
  assert.equal(updated[0].id, imported[0].id);
  assert.equal(dueJobs(updated, start - 30_001, offset).length, 0);
  assert.equal(dueJobs(updated, start - 30_000, offset).length, 1);
  assert.equal(dueJobs(updated, timestamp(slot.end, offset), offset).length, 0);
});

test('source updates keep manually edited slots and active recordings', () => {
  const [first] = mergeSchedule([], [{ ...slot, url }], start - 60_000, offset);
  const edited = editJob(first, { ...first, url: 'https://example.com/lecture', enabled: false }, offset, start);
  const [updated] = mergeSchedule([edited], [{ ...slot, url, room: '205' }], start, offset);
  assert.equal(updated.url, 'https://example.com/lecture');
  assert.equal(updated.room, '205');
  assert.equal(updated.enabled, false);
  const inProgress = { ...updated, status: 'recording' };
  assert.equal(mergeSchedule([inProgress], [], start, offset)[0], inProgress);
  assert.throws(() => editJob(undefined, { ...slot, url: 'file:///something' }, offset, start));
  assert.equal(safeFilename('Лекция: курс / семинар.'), 'Лекция курс семинар');
});

test('deleted imported lessons stay deleted after restart and source refresh', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lectures-delete-'));
  try {
    const state = loadState(dir, dir);
    state.jobs = mergeSchedule([], [{ ...slot, url }], start - 60_000, offset);
    const id = state.jobs[0].id;
    removeJob(state, id);
    assert.equal(state.jobs.length, 0);
    saveState(dir, state);
    const restored = loadState(dir, dir);
    const next = { ...slot, start: '2026-12-08T17:40', end: '2026-12-08T19:15' };
    restored.jobs = mergeSchedule(restored.jobs, [{ ...slot, url }, next], start, offset, restored.deletedJobs);
    assert.equal(restored.jobs.length, 1);
    assert.equal(restored.jobs[0].start, next.start);
    assert.deepEqual(restored.deletedJobs, [id]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('deleting a manual lesson preserves its video and refuses active recordings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lectures-delete-video-'));
  try {
    const file = path.join(dir, 'saved.webm');
    fs.writeFileSync(file, 'saved video');
    const job = { ...slot, id: 'manual', source: 'manual', file, status: 'recording' };
    const state = { jobs: [job], deletedJobs: [] };
    assert.throws(() => removeJob(state, job.id), /остановите запись/);
    job.status = 'pending';
    removeJob(state, job.id);
    assert.deepEqual(state.jobs, []);
    assert.deepEqual(state.deletedJobs, []);
    assert.equal(fs.readFileSync(file, 'utf8'), 'saved video');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('recovery keeps the interrupted WebM and can resume before the end', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lectures-test-'));
  try {
    const state = loadState(dir, dir);
    assert.equal(state.settings.format, 'webm');
    const tempFile = path.join(dir, 'test.webm.part');
    fs.writeFileSync(tempFile, 'demo');
    state.jobs.push({ ...slot, id: '1', url, status: 'recording', recordFormat: 'mp4', tempFile });
    saveState(dir, state);
    const restored = loadState(dir, dir);
    recoverRecordings(restored, start);
    assert.equal(restored.jobs[0].status, 'pending');
    assert.equal(fs.readFileSync(restored.jobs[0].file, 'utf8'), 'demo');
    assert.equal(fs.existsSync(tempFile), false);
    keepRecording(restored, restored.jobs[0], restored.jobs[0].file);
    assert.deepEqual(restored.mp4Queue, [{ jobId: '1', input: path.join(dir, 'test.webm') }]);
    assert.equal(mp4Name(tempFile), path.join(dir, 'test.mp4'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
