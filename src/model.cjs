const { createHash, randomUUID } = require('node:crypto');

const MINUTE = 60_000;
const LEAD_TIME = 30_000;
const BUSY = new Set(['connecting', 'recording']);
const DONE = new Set(['saved', 'partial', 'failed', 'stopped']);

function timeZone(offset) {
  if (!/^[+-](?:0\d|1[0-4]):[0-5]\d$/.test(offset) ||
      (offset.slice(1, 3) === '14' && offset.slice(4) !== '00')) {
    throw new Error('Укажите часовой пояс в формате +03:00.');
  }
  return offset;
}

function timestamp(value, offset) {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) {
    throw new Error('Укажите дату и время.');
  }
  const wall = new Date(value + 'Z');
  if (Number.isNaN(+wall) || wall.toISOString().slice(0, 16) !== value) {
    throw new Error('Укажите существующую дату и время.');
  }
  return Date.parse(value + timeZone(offset));
}

function wallTime(ms, offset) {
  timeZone(offset);
  const minutes = Number(offset.slice(1, 3)) * 60 + Number(offset.slice(4));
  const sign = offset.startsWith('-') ? -1 : 1;
  return new Date(ms + sign * minutes * MINUTE).toISOString().slice(0, 16);
}

function meetingUrl(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return '';
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error('Вставьте полную ссылку на лекцию, начиная с https://.');
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    throw new Error('Используйте ссылку https:// без имени пользователя и пароля в адресе.');
  }
  return url.href;
}

function providerOf(value) {
  const host = new URL(value).hostname;
  if (['telemost.yandex.ru', 'telemost.yandex.com', 'telemost.yandex.kz',
    'telemost.360.yandex.ru', 'telemost.360.yandex.com', 'telemost.360.yandex.kz'].includes(host)) {
    return 'telemost';
  }
  if (['salutejazz.ru', 'jazz.sber.ru'].includes(host)) return 'jazz';
  if (['vk.com', 'vk.ru', 'calls.vk.com', 'calls.vk.ru'].includes(host)) return 'vk';
  return 'web';
}

function inferredEnabled(slot) {
  if (!slot.url) return false;
  const host = new URL(slot.url).hostname;
  return !['e.mail.ru', 'mail.ru', 'outlook.live.com'].includes(host);
}

function slotKey(slot) {
  const key = [slot.start, slot.title, slot.teacher].map(value => value.trim().toLowerCase()).join('\n');
  return 'import-' + createHash('sha256').update(key).digest('hex').slice(0, 20);
}

function mergeSchedule(existing, slots, now, offset, deletedJobs = []) {
  const remaining = new Map(existing.map(job => [job.id, job]));
  const deleted = new Set(deletedJobs);
  const imported = [];
  for (const slot of slots) {
    const id = slotKey(slot);
    if (deleted.has(id)) continue;
    const previous = remaining.get(id);
    remaining.delete(id);
    if (previous && (BUSY.has(previous.status) || DONE.has(previous.status))) {
      imported.push(previous);
      continue;
    }
    let url;
    try {
      url = meetingUrl(slot.url);
    } catch {
      url = '';
    }
    const clean = { ...slot, url };
    const defaults = { id, source: 'import', status: 'pending', enabled: inferredEnabled(clean) };
    imported.push({
      ...defaults,
      ...clean,
      ...previous?.override,
      override: previous?.override,
      attempts: previous?.attempts || 0,
      retryAt: previous?.retryAt,
      message: previous?.message,
      file: previous?.file,
      mp4Error: previous?.mp4Error,
    });
  }
  for (const job of remaining.values()) {
    const past = timestamp(job.end, offset) <= now;
    if (job.source === 'manual' || BUSY.has(job.status) || DONE.has(job.status) || past || job.file) {
      imported.push(job);
    }
  }
  return imported;
}

function removeJob(state, id) {
  const job = state.jobs.find(item => item.id === id);
  if (!job) throw new Error('Занятие не найдено.');
  if (BUSY.has(job.status)) throw new Error('Сначала остановите запись.');
  if (job.source === 'import') {
    state.deletedJobs ??= [];
    if (!state.deletedJobs.includes(id)) state.deletedJobs.push(id);
  }
  state.jobs = state.jobs.filter(item => item.id !== id);
}

function editJob(previous, values, offset, now) {
  const title = String(values.title || '').trim();
  if (!title || title.length > 240) throw new Error('Введите название длиной от 1 до 240 символов.');
  const url = meetingUrl(values.url);
  if (!url && !previous) throw new Error('Вставьте ссылку на лекцию.');
  const start = String(values.start);
  const end = String(values.end);
  const startMs = timestamp(start, offset);
  const endMs = timestamp(end, offset);
  if (endMs <= startMs || endMs - startMs > 12 * 60 * MINUTE) {
    throw new Error('Окончание должно быть позже начала. Максимальная длительность — 12 часов.');
  }
  if (!previous && endMs <= now) throw new Error('Время окончания уже прошло.');
  const edited = {
    title, url, start, end,
    enabled: Boolean(values.enabled && url),
    estimatedEnd: false,
  };
  return {
    id: randomUUID(), source: 'manual', teacher: '', room: '', kind: 'other',
    ...previous,
    ...edited,
    override: previous?.source === 'import' ? edited : undefined,
    status: DONE.has(previous?.status) ? previous.status : 'pending',
    attempts: 0,
    retryAt: undefined,
  };
}

function jobStatus(job, now, offset) {
  if (BUSY.has(job.status) || DONE.has(job.status)) return job.status;
  if (!job.url) return 'no-link';
  if (!job.enabled) return 'disabled';
  if (timestamp(job.end, offset) <= now) return 'expired';
  if ((job.retryAt || 0) > now) return 'retry';
  return 'pending';
}

function dueJobs(jobs, now, offset) {
  return jobs.filter(job => jobStatus(job, now, offset) === 'pending' &&
    timestamp(job.start, offset) - LEAD_TIME <= now)
    .sort((a, b) => a.start.localeCompare(b.start));
}

function safeFilename(title) {
  return title.replace(/[<>:"/\\|?*\p{Cc}]/gu, ' ').replace(/\s+/g, ' ')
    .replace(/^[ .]+|[ .]+$/g, '').slice(0, 75).replace(/[ .]+$/g, '') || 'Лекция';
}

module.exports = { BUSY, DONE, MINUTE, dueJobs, editJob, jobStatus, mergeSchedule, providerOf, removeJob, safeFilename,
  timeZone, timestamp, wallTime };
