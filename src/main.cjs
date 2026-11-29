const { app, BrowserWindow, dialog, Menu, nativeImage, net, powerSaveBlocker, powerMonitor, protocol, session, shell, Tray } = require('electron');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { randomUUID } = require('node:crypto');
const { promisify } = require('node:util');
const { BUSY, MINUTE, dueJobs, editJob, jobStatus, mergeSchedule, safeFilename,
  timeZone, timestamp, wallTime } = require('./model.cjs');
const { loadState, recoverRecordings, saveState } = require('./store.cjs');
const { APP_ORIGIN, guardLocal, makeCaptureSession, Recording } = require('./recorder.cjs');
const { canConvert, convertToMp4, keepRecording, mp4Name } = require('./video.cjs');

const run = promisify(execFile);
const renderer = path.join(__dirname, 'renderer');
const APP_URL = APP_ORIGIN + '/index.html';
const WORKDIR = path.join(__dirname, '..');
const ffmpeg = app.isPackaged
  ? path.join(process.resourcesPath, 'ffmpeg', 'ffmpeg.exe')
  : process.env.LECTURE_FFMPEG || (process.platform === 'win32'
    ? path.join(WORKDIR, 'build', 'ffmpeg', 'ffmpeg.exe')
    : 'ffmpeg');
const RETRY_DELAYS = [20_000, 45_000, 90_000];
const MAX_RECORDINGS = 3;
const ACTIVE_ICON = path.join(renderer, 'icon.png');
const SCREEN = new Set(['index.html', 'styles.css', 'ui.js', 'capture.html', 'capture.js',
  'demo.html', 'demo.js']);
const active = new Map();
let mainWindow;
let tray;
let dataDir;
let state;
let captures;
let timer;
let sleepBlocker;
let quitting = false;
let readyToQuit = false;
let refreshRunning = false;
let nextRefresh = 0;
let conversion;

protocol.registerSchemesAsPrivileged([{
  scheme: 'lecture-app',
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
}]);
app.setName('Лекции');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
const mediaDir = app.isPackaged ? path.join(process.resourcesPath, 'media') : path.join(WORKDIR, 'assets', 'media');
const blankCamera = path.join(mediaDir, 'lecture-blank.y4m');
const silentMic = path.join(mediaDir, 'lecture-silent.wav');
const virtualInputs = fs.existsSync(blankCamera) && fs.existsSync(silentMic);
if (virtualInputs) {
  app.commandLine.appendSwitch('use-fake-device-for-media-stream');
  app.commandLine.appendSwitch('use-file-for-fake-audio-capture', silentMic);
  app.commandLine.appendSwitch('use-file-for-fake-video-capture', blankCamera);
}

function registerProtocol(targetProtocol) {
  targetProtocol.handle('lecture-app', request => {
    const url = new URL(request.url);
    const filename = url.pathname.slice(1);
    if (url.hostname !== 'local' || !SCREEN.has(filename)) return new Response(null, { status: 404 });
    return net.fetch(pathToFileURL(path.join(renderer, filename)).href);
  });
}

function model() {
  const now = Date.now();
  const { offset } = state.settings;
  const queued = new Set(state.mp4Queue.map(task => task.input));
  const jobs = state.jobs.map(job => ({
    ...job,
    displayStatus: jobStatus(job, now, offset),
    mp4Status: job.file && (conversion?.input === job.file ? 'converting' : queued.has(job.file) ? 'queued' : ''),
  }));
  jobs.sort((a, b) => a.start.localeCompare(b.start));
  return { ...state, jobs, converting: Boolean(conversion), clock: wallTime(now, offset) };
}

function publish() {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('app:state', model());
  tray?.setToolTip(active.size ? `Лекции · идёт запись (${active.size})` : 'Лекции');
}

function save() {
  saveState(dataDir, state);
  publish();
}

function log(error) {
  console.error(error);
  try {
    fs.appendFileSync(path.join(dataDir, 'app.log'), `${new Date().toISOString()} ${error.message || error}\n`);
  } catch {}
}

function startConversion(input, output, onSuccess, onFailure) {
  if (quitting || conversion) throw new Error('Дождитесь завершения текущей конвертации.');
  const controller = new AbortController();
  conversion = { controller, input };
  conversion.promise = convertToMp4(ffmpeg, input, output, controller.signal)
    .then(onSuccess, onFailure)
    .finally(() => {
      conversion = undefined;
      if (!quitting) publish();
    });
  publish();
  return conversion.promise;
}

function startNextMp4() {
  const task = state.mp4Queue[0];
  if (quitting || conversion || !task) return;
  const { input, jobId } = task;
  const defaultOutput = mp4Name(input);
  const output = fs.existsSync(defaultOutput)
    ? defaultOutput.slice(0, -4) + ' ' + randomUUID().slice(0, 7) + '.mp4'
    : defaultOutput;
  startConversion(input, output, async file => {
    const job = state.jobs.find(item => item.id === jobId && item.file === input);
    if (job) job.file = file;
    state.mp4Queue.shift();
    save();
    await fsp.unlink(input).catch(log);
  }, error => {
    if (conversion.controller.signal.aborted) return;
    const job = state.jobs.find(item => item.id === jobId && item.file === input);
    if (job) job.mp4Error = 'Не удалось создать MP4. Запись доступна в WebM.';
    state.mp4Queue.shift();
    log(error);
    save();
  }).catch(log);
}

function parserCommand(file) {
  if (app.isPackaged) {
    return [path.join(process.resourcesPath, 'parser', 'schedule-parser.exe'), [file]];
  }
  return process.platform === 'win32'
    ? ['py', ['-3', path.join(WORKDIR, 'parser', 'schedule.py'), file]]
    : [process.env.LECTURE_PYTHON || 'python3', [path.join(WORKDIR, 'parser', 'schedule.py'), file]];
}

async function parseSchedule(file) {
  const [command, args] = parserCommand(file);
  try {
    const { stdout } = await run(command, args, { windowsHide: true, timeout: 90_000, maxBuffer: 4 * 1024 * 1024 });
    return JSON.parse(stdout).slots;
  } catch (error) {
    let reason;
    try { reason = JSON.parse(error.stdout).error; } catch {}
    throw new Error(reason || (error.code === 'ENOENT'
      ? 'Модуль чтения расписания недоступен.'
      : 'Не удалось разобрать расписание. Проверьте последнюю версию файла.'));
  }
}

function sameVersion(left, right) {
  return left.size === right.size && left.mtimeMs === right.mtimeMs;
}

async function refreshSource(file, force = false) {
  if (refreshRunning) throw new Error('Расписание уже обновляется.');
  refreshRunning = true;
  try {
    const before = await fsp.stat(file);
    if (!force && sameVersion(before, state.source) && !state.source.error) return;
    const slots = await parseSchedule(file);
    if (!Array.isArray(slots) || !slots.length) throw new Error('В документе нет занятий.');
    const after = await fsp.stat(file);
    if (!sameVersion(before, after)) throw new Error('Файл изменился во время чтения. Попробуйте ещё раз.');
    state.jobs = mergeSchedule(state.jobs, slots, Date.now(), state.settings.offset);
    state.source = { file, updatedAt: Date.now(), size: after.size, mtimeMs: after.mtimeMs, count: slots.length };
    save();
    return { total: slots.length, links: slots.filter(slot => slot.url).length };
  } finally {
    refreshRunning = false;
  }
}

function checkSource(now) {
  if (!state.source || refreshRunning || now < nextRefresh) return;
  nextRefresh = now + MINUTE;
  const { file } = state.source;
  refreshSource(file).catch(error => {
    const message = error.code === 'ENOENT'
      ? 'Исходный файл перемещён или недоступен. Можно выбрать расписание заново.'
      : error.message;
    if (state.source?.file === file && state.source.error !== message) {
      state.source.error = message;
      save();
    }
  }).catch(log);
}

function startJob(job, endAt) {
  const { folder, guest, format } = state.settings;
  job.attempts = (job.attempts || 0) + 1;
  try {
    fs.mkdirSync(folder, { recursive: true });
  } catch (error) {
    job.status = 'failed';
    job.message = 'Недоступна папка для записи. ' + error.message;
    save();
    return;
  }
  const date = job.start.replace('T', ' ').replace(':', '-');
  job.tempFile = path.join(folder, `${date} ${safeFilename(job.title)} ${randomUUID().slice(0, 7)}.webm.part`);
  job.recordFormat = format;
  job.status = 'connecting';
  job.message = 'Открываю страницу лекции.';
  const recording = new Recording(captures, {
    url: job.url, guest, tempFile: job.tempFile,
    onProgress: (status, message) => {
      job.status = status;
      job.message = message;
      save();
    },
    onInterrupt: message => finishJob(job, 'error', message).catch(log),
  });
  active.set(job.id, { recording, endAt });
  if (sleepBlocker === undefined) sleepBlocker = powerSaveBlocker.start('prevent-app-suspension');
  save();
  recording.start().catch(error => finishJob(job, 'error', error.message)).catch(log);
}

async function finishJob(job, reason, detail = '') {
  const entry = active.get(job.id);
  if (!entry) return;
  if (entry.finishing) return entry.finishing;
  entry.finishing = (async () => {
    const result = await entry.recording.stop();
    if (result.file) keepRecording(state, job, result.file);
    delete job.tempFile;
    const message = detail || result.message;
    const connected = result.sawMeeting && result.file;
    const retryDelay = RETRY_DELAYS[job.attempts - 1];
    if (reason === 'shutdown' && Date.now() < entry.endAt) {
      job.status = 'pending';
      job.message = 'Работа приложения завершена. Запись продолжится при следующем запуске, если занятие ещё идёт.';
      job.retryAt = undefined;
    } else if (reason === 'error' && retryDelay && Date.now() + retryDelay < entry.endAt && !quitting) {
      job.status = 'pending';
      job.retryAt = Date.now() + retryDelay;
      job.message = 'Повторю подключение. ' + message;
    } else {
      job.retryAt = undefined;
      job.status = reason === 'user' ? 'stopped'
        : reason === 'end' && connected && !message ? 'saved'
          : job.file ? 'partial' : 'failed';
      job.message = message || (job.status === 'partial'
        ? 'Сохранил окно лекции. Подключение к трансляции не подтверждено.' : '');
    }
    active.delete(job.id);
    if (!active.size && sleepBlocker !== undefined) {
      powerSaveBlocker.stop(sleepBlocker);
      sleepBlocker = undefined;
    }
    save();
  })();
  return entry.finishing;
}

function tick() {
  if (quitting) return;
  const now = Date.now();
  checkSource(now);
  for (const job of state.jobs) {
    const entry = active.get(job.id);
    if (entry && now >= entry.endAt) finishJob(job, 'end').catch(log);
  }
  const offset = state.settings.offset;
  const activeUrls = new Set(state.jobs.filter(job => active.has(job.id)).map(job => job.url));
  for (const job of dueJobs(state.jobs, now, offset)) {
    if (active.size >= MAX_RECORDINGS) break;
    if (activeUrls.has(job.url)) continue;
    activeUrls.add(job.url);
    startJob(job, timestamp(job.end, offset));
  }
  startNextMp4();
  publish();
}

function runTick() {
  try { tick(); } catch (error) { log(error); }
}

function getJob(id) {
  const job = state.jobs.find(item => item.id === id);
  if (!job) throw new Error('Занятие не найдено.');
  return job;
}

function showMain() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createUI() {
  mainWindow = new BrowserWindow({
    title: 'Лекции', width: 1150, height: 775, minWidth: 840, minHeight: 560,
    show: false, icon: ACTIVE_ICON, backgroundColor: '#0d1727',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false,
      preload: path.join(__dirname, 'preload.cjs') },
  });
  const contents = mainWindow.webContents;
  guardLocal(contents);
  contents.ipc.handle('app:action', async (event, name, value) => {
    if (event.senderFrame !== contents.mainFrame || event.senderFrame.url !== APP_URL) {
      throw new Error('Источник запроса недоступен.');
    }
    if (!Object.hasOwn(actions, name)) throw new Error('Неизвестное действие.');
    try {
      return { data: await actions[name](value) };
    } catch (error) {
      return { error: error.message };
    }
  });
  mainWindow.on('close', event => {
    if (!quitting && tray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
  mainWindow.once('ready-to-show', () => {
    if (!process.argv.includes('--background') && !app.getLoginItemSettings().wasOpenedAtLogin) showMain();
  });
  mainWindow.loadURL(APP_URL).catch(log);
  if (process.platform === 'win32') {
    tray = new Tray(nativeImage.createFromPath(ACTIVE_ICON));
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Открыть расписание', click: showMain },
      { label: 'Выйти из приложения', click: () => app.quit() },
    ]));
    tray.on('double-click', showMain);
  }
}

const actions = {
  state: model,
  async import() {
    const selection = await dialog.showOpenDialog(mainWindow, {
      title: 'Открыть расписание',
      properties: ['openFile'],
      filters: [{ name: 'Расписание', extensions: ['pdf', 'doc', 'docx'] }],
    });
    if (selection.canceled) return null;
    const result = await refreshSource(selection.filePaths[0], true);
    runTick();
    return result;
  },
  async refresh() {
    if (!state.source) return null;
    const result = await refreshSource(state.source.file, true);
    runTick();
    return result;
  },
  async folder() {
    const selection = await dialog.showOpenDialog(mainWindow, {
      title: 'Куда сохранять лекции', defaultPath: state.settings.folder,
      properties: ['openDirectory', 'createDirectory'],
    });
    if (!selection.canceled) {
      state.settings.folder = selection.filePaths[0];
      save();
    }
  },
  async openFolder() {
    await fsp.mkdir(state.settings.folder, { recursive: true });
    const error = await shell.openPath(state.settings.folder);
    if (error) throw new Error(error);
  },
  async convertVideo() {
    const selection = await dialog.showOpenDialog(mainWindow, {
      title: 'Выберите WebM для конвертации',
      defaultPath: state.settings.folder,
      properties: ['openFile'],
      filters: [{ name: 'Видео WebM', extensions: ['webm'] }],
    });
    if (selection.canceled) return null;
    const [input] = selection.filePaths;
    if (!canConvert(input)) throw new Error('Выберите видео в формате WebM.');
    const destination = await dialog.showSaveDialog(mainWindow, {
      title: 'Сохранить видео в MP4',
      defaultPath: mp4Name(input),
      filters: [{ name: 'Видео MP4', extensions: ['mp4'] }],
    });
    if (destination.canceled || !destination.filePath) return null;
    const output = /\.mp4$/i.test(destination.filePath) ? destination.filePath : destination.filePath + '.mp4';
    try {
      await startConversion(input, output);
    } catch (error) {
      if (error.code === 'EEXIST') throw new Error('Файл MP4 с таким именем уже существует. Выберите другое имя.');
      throw error;
    }
    return path.basename(output);
  },
  async settings(values) {
    const offset = timeZone(String(values.offset || '').trim());
    const guest = String(values.guest || '').trim();
    if (!guest || guest.length > 60) throw new Error('Введите имя для подключения длиной до 60 символов.');
    if (active.size && offset !== state.settings.offset) {
      throw new Error('Изменить часовой пояс можно после окончания записи.');
    }
    if (!['webm', 'mp4'].includes(values.format)) throw new Error('Выберите формат видео.');
    if (process.platform === 'win32') {
      const args = app.isPackaged ? ['--background'] : [WORKDIR, '--background'];
      app.setLoginItemSettings({ openAtLogin: Boolean(values.autorun), args });
    }
    Object.assign(state.settings, { offset, guest, autorun: Boolean(values.autorun), format: values.format });
    save();
    runTick();
  },
  async saveJob({ id, values }) {
    const previous = id ? getJob(id) : undefined;
    if (previous && BUSY.has(previous.status)) throw new Error('Сначала остановите запись.');
    const next = editJob(previous, values, state.settings.offset, Date.now());
    if (previous) Object.assign(previous, next);
    else state.jobs.push(next);
    save();
    runTick();
  },
  async recordNow(values) {
    if (active.size >= MAX_RECORDINGS) throw new Error('Дождитесь окончания одной из текущих записей.');
    const length = Number(values.minutes);
    if (!Number.isInteger(length) || length < 1 || length > 720) {
      throw new Error('Укажите длительность от 1 до 720 минут.');
    }
    const now = Date.now();
    const { offset } = state.settings;
    const endAt = now + length * MINUTE;
    const job = editJob(undefined, { ...values, start: wallTime(now, offset), end: wallTime(endAt, offset),
      enabled: true }, offset, now);
    if (state.jobs.some(other => active.has(other.id) && other.url === job.url)) {
      throw new Error('Лекция по этой ссылке уже записывается.');
    }
    state.jobs.push(job);
    startJob(job, endAt);
  },
  async stop(id) {
    await finishJob(getJob(id), 'user');
  },
  async remove(id) {
    const job = getJob(id);
    if (BUSY.has(job.status)) throw new Error('Сначала остановите запись.');
    if (job.source === 'import') throw new Error('Для занятия из расписания можно отключить автозапись.');
    state.jobs = state.jobs.filter(item => item.id !== id);
    save();
  },
  meeting(id) {
    const entry = active.get(id);
    if (!entry) throw new Error('Окно доступно во время записи.');
    entry.recording.show();
  },
  async openFile(id) {
    const { file } = getJob(id);
    if (!file) throw new Error('Файл записи ещё не создан.');
    const error = await shell.openPath(file);
    if (error) throw new Error(error);
  },
};

async function startup() {
  if (process.argv.includes('--self-test-recording')) {
    const index = process.argv.indexOf('--self-test-recording');
    const filename = process.argv[index + 1];
    try {
      if (!filename) throw new Error('Test output path is missing.');
      captures = makeCaptureSession(registerProtocol);
      let failure;
      const sample = new Recording(captures, {
        url: APP_ORIGIN + '/demo.html', guest: '', tempFile: filename + '.part', test: true,
        onProgress() {},
        onInterrupt: message => { failure = message; },
      });
      try {
        await sample.start();
        await new Promise(resolve => setTimeout(resolve, 4300));
      } finally {
        const result = await sample.stop();
        if (failure || result.message || result.file !== filename || sample.bytes < 10_000) {
          throw new Error(failure || result.message || 'No complete WebM was saved.');
        }
      }
      await convertToMp4(ffmpeg, filename, mp4Name(filename));
      app.exit(0);
    } catch (error) {
      console.error(error);
      if (filename) await fsp.writeFile(filename + '.error.txt', String(error)).catch(() => {});
      app.exit(1);
    }
    return;
  }

  dataDir = app.getPath('userData');
  state = loadState(dataDir, path.join(app.getPath('videos'), 'Лекции'));
  recoverRecordings(state, Date.now());
  saveState(dataDir, state);
  Menu.setApplicationMenu(null);
  registerProtocol(protocol);
  const defaultSession = session.defaultSession;
  defaultSession.setPermissionCheckHandler(() => false);
  defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  captures = makeCaptureSession(registerProtocol, virtualInputs);
  createUI();
  powerMonitor.on('resume', runTick);
  timer = setInterval(runTick, 3000);
  runTick();
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showMain);
  app.on('window-all-closed', () => { if (!tray && state) app.quit(); });
  app.on('before-quit', event => {
    if (readyToQuit || (!active.size && !conversion)) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    clearInterval(timer);
    const jobs = state.jobs.filter(job => active.has(job.id));
    const work = jobs.map(job => finishJob(job, 'shutdown'));
    if (conversion) {
      conversion.controller.abort();
      work.push(conversion.promise);
    }
    Promise.allSettled(work).then(() => {
      readyToQuit = true;
      app.quit();
    });
  });
  app.whenReady().then(startup).catch(error => {
    log(error);
    dialog.showErrorBox('Не удалось запустить запись лекций', error.message);
    app.exit(1);
  });
}
