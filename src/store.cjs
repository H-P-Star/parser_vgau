const fs = require('node:fs');
const path = require('node:path');
const { BUSY, timestamp } = require('./model.cjs');
const { keepRecording } = require('./video.cjs');

function loadState(dir, defaultFolder) {
  const filename = path.join(dir, 'schedule.json');
  const defaults = { folder: defaultFolder, offset: '+03:00', guest: 'Студент', autorun: false,
    format: 'webm', cleanVideo: true };
  fs.mkdirSync(dir, { recursive: true });
  try {
    const data = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (!Array.isArray(data.jobs)) throw new Error('Повреждено хранилище расписания.');
    const mp4Queue = Array.isArray(data.mp4Queue) ? data.mp4Queue : [];
    const deletedJobs = Array.isArray(data.deletedJobs) ? data.deletedJobs : [];
    return { ...data, mp4Queue, deletedJobs, settings: { ...defaults, ...data.settings } };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { settings: defaults, jobs: [], source: null, mp4Queue: [], deletedJobs: [] };
  }
}

function saveState(dir, state) {
  const filename = path.join(dir, 'schedule.json');
  const temp = filename + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(state, null, 2), 'utf8');
  fs.renameSync(temp, filename);
}

function recoverRecordings(state, now) {
  for (const job of state.jobs) {
    if (!BUSY.has(job.status)) continue;
    job.message = 'Запись прервана при закрытии приложения.';
    if (job.tempFile && fs.existsSync(job.tempFile)) {
      try {
        if (fs.statSync(job.tempFile).size > 0) {
          const recovered = job.tempFile.slice(0, -'.part'.length);
          fs.renameSync(job.tempFile, recovered);
          keepRecording(state, job, recovered);
        } else {
          fs.unlinkSync(job.tempFile);
        }
      } catch {
        keepRecording(state, job, job.tempFile);
      }
    }
    job.status = timestamp(job.end, state.settings.offset) > now ? 'pending' : job.file ? 'partial' : 'failed';
    delete job.tempFile;
  }
}

module.exports = { loadState, recoverRecordings, saveState };
