const get = id => document.getElementById(id);
const api = window.lectures;
const labels = {
  pending: 'Запланировано', connecting: 'Подключение', recording: 'Идёт запись', 'no-link': 'Без ссылки',
  disabled: 'Выключено', expired: 'Время прошло', retry: 'Повторное подключение', saved: 'Сохранено',
  partial: 'Частичная запись', failed: 'Ошибка', stopped: 'Остановлено',
};
const active = new Set(['connecting', 'recording']);
const history = new Set(['saved', 'partial', 'failed', 'stopped', 'expired']);
const planned = new Set(['pending', 'retry', ...active]);
const jobDialog = get('job-dialog');
const jobForm = get('job-form');
const settingsDialog = get('settings-dialog');
const settingsForm = get('settings-form');
let current;
let filter = 'all';
let editId;
let noticeTimer;
let previousRows = '';
let previousFilter = '';
let choosingVideo = false;
const dates = new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

function notify(message, error = false) {
  const element = get('notice');
  element.textContent = message;
  element.hidden = false;
  element.classList.toggle('error', error);
  clearTimeout(noticeTimer);
  if (!error) noticeTimer = setTimeout(() => { element.hidden = true; }, 5500);
}

function shown(job, selected) {
  if (selected === 'planned') return planned.has(job.displayStatus);
  if (selected === 'history') return history.has(job.displayStatus);
  if (selected === 'no-link') return job.displayStatus === 'no-link';
  return true;
}

function make(tag, text, css) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (css) node.className = css;
  return node;
}

function rowButton(text, label, handler) {
  const button = make('button', text);
  button.type = 'button';
  if (label) button.setAttribute('aria-label', label);
  button.addEventListener('click', handler);
  return button;
}

async function action(name, value, button) {
  if (button) button.disabled = true;
  try {
    return await api.call(name, value);
  } catch (error) {
    notify(error.message, true);
  } finally {
    if (button) button.disabled = false;
  }
}

function row(job) {
  const tr = make('tr');
  const date = dates.format(new Date(job.start + 'Z'));
  const range = job.start.slice(11) + '–' + job.end.slice(11) + (job.estimatedEnd ? ' ≈' : '');
  const dateCell = make('td', date, 'date-cell');
  dateCell.append(make('div', range, 'details'));
  if (job.estimatedEnd) dateCell.title = 'В расписании есть только начало. Окончание рассчитано по длительности 95 минут.';
  const title = make('td');
  title.append(make('div', job.title, 'subject'));
  const meta = [job.teacher, job.room];
  if (job.url) meta.push(new URL(job.url).hostname);
  if (job.source === 'manual') meta.push('Добавлено вручную');
  const format = /\.(webm|mp4)(?:\.part)?$/i.exec(job.file || '')?.[1];
  if (format) meta.push(format.toUpperCase());
  if (meta.some(Boolean)) title.append(make('div', meta.filter(Boolean).join(' · '), 'details'));
  const status = make('td', '', 'status-cell');
  status.append(make('span', labels[job.displayStatus], 'tag ' + job.displayStatus));
  if (job.message) status.append(make('div', job.message, 'details'));
  if (job.mp4Status) {
    status.append(make('div', job.mp4Status === 'queued' ? 'MP4 в очереди' : 'Конвертирую в MP4', 'details'));
  }
  if (job.mp4Error) status.append(make('div', job.mp4Error, 'details'));
  const tools = make('td');
  const buttons = make('div', '', 'row-actions');
  if (active.has(job.displayStatus)) {
    buttons.append(rowButton('Окно', 'Окно занятия ' + job.title, () => action('meeting', job.id)),
      rowButton('Стоп', 'Остановить запись ' + job.title, event => action('stop', job.id, event.currentTarget)));
  } else {
    if (job.file) buttons.append(rowButton('Видео', 'Открыть видео ' + job.title, () => action('openFile', job.id)));
    buttons.append(rowButton(job.url ? 'Изменить' : '+ Ссылка', 'Изменить занятие ' + job.title, () => openJob(job.id)));
    buttons.append(rowButton('Удалить', 'Удалить занятие ' + job.title, async event => {
      if (confirmRemoval(job)) await action('remove', job.id, event.currentTarget);
    }));
  }
  tools.append(buttons);
  tr.append(dateCell, title, status, tools);
  return tr;
}

function render() {
  if (!current) return;
  const { source, clock, settings, jobs, converting } = current;
  const converter = get('convert-video');
  converter.disabled = choosingVideo || Boolean(converting);
  converter.textContent = converting ? 'Конвертация…' : 'WebM → MP4';
  get('clock').textContent = clock.slice(11) + ' UTC' + settings.offset;
  get('refresh').hidden = !source;
  const sourceLabel = source?.file.split(/[\\/]/).at(-1);
  get('source').textContent = source
    ? sourceLabel + ' · занятий в файле ' + source.count
    : 'Загрузите расписание сессии в PDF, DOC или DOCX.';
  get('source-error').hidden = !source?.error;
  get('source-error').textContent = source?.error || '';
  get('settings-folder').textContent = settings.folder;

  for (const tab of document.querySelectorAll('[data-filter]')) {
    tab.setAttribute('aria-pressed', String(tab.dataset.filter === filter));
    tab.querySelector('span').textContent = jobs.filter(job => shown(job, tab.dataset.filter)).length;
  }
  const term = get('search').value.toLowerCase().trim();
  const list = jobs.filter(job => shown(job, filter) &&
    [job.title, job.teacher, job.room, job.start].join(' ').toLowerCase().includes(term));
  const signature = JSON.stringify(list);
  if (signature === previousRows && filter === previousFilter) return;
  previousRows = signature;
  previousFilter = filter;
  get('jobs').replaceChildren(...list.map(row));
  get('empty').hidden = list.length !== 0;
  get('empty').textContent = jobs.length ? 'В этой выборке занятий нет.' : 'Занятий пока нет.';
}

function offsetMinutes(timestamp, minutes) {
  return new Date(Date.parse(timestamp + 'Z') + minutes * 60000).toISOString().slice(0, 16);
}

function openJob(id) {
  if (!current) return;
  const job = current.jobs.find(item => item.id === id);
  editId = job?.id;
  const fields = jobForm.elements;
  get('job-heading').textContent = job ? 'Занятие' : 'Добавить ссылку';
  fields.title.value = job?.title || '';
  fields.url.value = job?.url || '';
  fields.start.value = job?.start || current.clock;
  fields.end.value = job?.end || offsetMinutes(current.clock, 95);
  fields.enabled.checked = job ? job.enabled || !job.url : true;
  fields.minutes.value = '95';
  get('job-note').textContent = job?.estimatedEnd
    ? 'Окончание рассчитано по длительности 95 минут. Можно изменить.'
    : 'Время расписания в UTC' + current.settings.offset + '.';
  get('delete').hidden = !job;
  get('now').hidden = Boolean(job);
  displayError(jobForm, '');
  jobDialog.showModal();
}

function displayError(form, message) {
  const element = form.querySelector('.form-error');
  element.textContent = message;
  element.hidden = !message;
}

async function submit(form, id, name, value) {
  const submitButtons = [...form.querySelectorAll('button')];
  submitButtons.forEach(button => { button.disabled = true; });
  try {
    await api.call(name, value);
    get(id).close();
    return true;
  } catch (error) {
    displayError(form, error.message);
    return false;
  } finally {
    submitButtons.forEach(button => { button.disabled = false; });
  }
}

jobForm.addEventListener('submit', async event => {
  event.preventDefault();
  const fields = jobForm.elements;
  const values = {
    title: fields.title.value, url: fields.url.value, enabled: fields.enabled.checked,
    start: fields.start.value, end: fields.end.value, minutes: fields.minutes.value,
  };
  if (event.submitter.value === 'now') {
    if (await submit(jobForm, 'job-dialog', 'recordNow', values)) notify('Запись запускается.');
  } else if (await submit(jobForm, 'job-dialog', 'saveJob', { id: editId, values })) {
    notify('Занятие сохранено.');
  }
});
function confirmRemoval(job) {
  if (!job) return false;
  return window.confirm('Удалить занятие «' + job.title + '» из расписания?' +
    (job.file ? '\nСохранённое видео останется в папке записей.' : ''));
}

get('delete').addEventListener('click', async () => {
  if (!confirmRemoval(current.jobs.find(job => job.id === editId))) return;
  if (await submit(jobForm, 'job-dialog', 'remove', editId)) notify('Занятие удалено из списка.');
});

get('new').addEventListener('click', () => openJob());
for (const name of ['import', 'refresh']) {
  get(name).addEventListener('click', async event => {
    const result = await action(name, undefined, event.currentTarget);
    if (result) notify('Занятий найдено: ' + result.total + '. Ссылок: ' + result.links + '.');
  });
}
get('open-folder').addEventListener('click', () => action('openFolder'));
get('convert-video').addEventListener('click', async () => {
  choosingVideo = true;
  render();
  try {
    const file = await action('convertVideo');
    if (file) notify('MP4 сохранён · ' + file);
  } finally {
    choosingVideo = false;
    render();
  }
});
get('open-settings').addEventListener('click', () => {
  if (!current) return;
  const fields = settingsForm.elements;
  fields.offset.value = current.settings.offset;
  fields.guest.value = current.settings.guest;
  fields.format.value = current.settings.format;
  fields.autorun.checked = current.settings.autorun;
  fields.cleanVideo.checked = current.settings.cleanVideo;
  displayError(settingsForm, '');
  settingsDialog.showModal();
});
get('change-folder').addEventListener('click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    await api.call('folder');
  } catch (error) {
    displayError(settingsForm, error.message);
  } finally {
    button.disabled = false;
  }
});
settingsForm.addEventListener('submit', async event => {
  event.preventDefault();
  const fields = settingsForm.elements;
  const values = {
    offset: fields.offset.value, guest: fields.guest.value, format: fields.format.value,
    autorun: fields.autorun.checked, cleanVideo: fields.cleanVideo.checked,
  };
  if (await submit(settingsForm, 'settings-dialog', 'settings', values)) notify('Настройки сохранены.');
});
for (const button of document.querySelectorAll('[data-close]')) {
  button.addEventListener('click', () => get(button.dataset.close).close());
}
for (const button of document.querySelectorAll('[data-filter]')) {
  button.addEventListener('click', () => {
    filter = button.dataset.filter;
    render();
  });
}
get('search').addEventListener('input', render);

function update(state) {
  current = state;
  render();
}
api.subscribe(update);
api.call('state').then(update).catch(error => notify(error.message, true));
