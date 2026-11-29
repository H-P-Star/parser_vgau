const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { constants } = require('node:fs');
const { copyFile, link, rm, stat } = require('node:fs/promises');
const path = require('node:path');
const { promisify } = require('node:util');

const run = promisify(execFile);
const WEBM = /\.webm(?:\.part)?$/i;

function canConvert(file) {
  return typeof file === 'string' && WEBM.test(file);
}

function mp4Name(file) {
  return file.replace(WEBM, '') + '.mp4';
}

function keepRecording(state, job, file) {
  job.file = file;
  delete job.mp4Error;
  if (job.recordFormat === 'mp4' && canConvert(file) && !state.mp4Queue.some(task => task.input === file)) {
    state.mp4Queue.push({ jobId: job.id, input: file });
  }
}

async function convertToMp4(ffmpeg, input, output, signal) {
  if (!canConvert(input) || path.extname(output).toLowerCase() !== '.mp4') {
    throw new Error('Выберите файл WebM и имя для нового MP4.');
  }
  signal?.throwIfAborted();
  const existing = await stat(output).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (existing) {
    throw Object.assign(new Error('Файл MP4 с таким именем уже существует.'), { code: 'EEXIST' });
  }
  const staged = path.join(path.dirname(output), '.lecture-' + randomUUID() + '.mp4.part');
  const args = [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-n',
    '-threads', '2', '-protocol_whitelist', 'file,pipe', '-f', 'matroska', '-i', input,
    '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1', '-map_chapters', '-1',
    '-filter_threads', '2', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-threads:v', '2', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-f', 'mp4', staged,
  ];
  try {
    signal?.throwIfAborted();
    const encoding = run(ffmpeg, args, { windowsHide: true, signal, maxBuffer: 1024 * 1024 });
    const closed = new Promise(resolve => encoding.child.once('close', resolve));
    try {
      await encoding;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error.code === 'ENOENT') throw new Error('Не найден FFmpeg для конвертации.');
      const detail = error.stderr?.trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 300);
      throw new Error(detail ? 'Ошибка FFmpeg. ' + detail : 'Не удалось создать MP4.');
    } finally {
      await closed;
    }
    signal?.throwIfAborted();
    if (!(await stat(staged)).size) throw new Error('FFmpeg создал пустой файл.');
    try {
      await link(staged, output);
    } catch (error) {
      if (!['EPERM', 'EACCES', 'EXDEV', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EINVAL'].includes(error.code)) throw error;
      await copyFile(staged, output, constants.COPYFILE_EXCL);
    }
    return output;
  } finally {
    await rm(staged, { force: true }).catch(() => {});
  }
}

module.exports = { canConvert, convertToMp4, keepRecording, mp4Name };
