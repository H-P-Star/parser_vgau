const { BrowserWindow, session } = require('electron');
const { open, rename, unlink } = require('node:fs/promises');
const path = require('node:path');
const { inspect, allowsVirtualMedia } = require('./meeting.cjs');
const { providerOf } = require('./model.cjs');

const APP_ORIGIN = 'lecture-app://local';
const CAPTURE_URL = APP_ORIGIN + '/capture.html';
const PARTITION = 'persist:lecture-pages';
const browserPreferences = {
  sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
};

function guardLocal(contents) {
  contents.on('will-navigate', event => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
}

function makeCaptureSession(registerProtocol, virtualInputs = false) {
  const captures = new Map();
  const ses = session.fromPartition(PARTITION);
  registerProtocol(ses.protocol);
  const isCapturer = contents => Boolean(contents && captures.has(contents.id) && contents.getURL() === CAPTURE_URL);
  function acceptsPermission(contents, permission, details = {}) {
    if (!contents) return false;
    if (isCapturer(contents)) return details.isMainFrame !== false &&
      (permission === 'display-capture' || permission === 'media');
    const meeting = [...captures.values()].some(record =>
      record.view && !record.view.isDestroyed() && record.view.webContents === contents);
    return meeting && allowsVirtualMedia(contents.getURL(), permission, details, virtualInputs);
  }
  ses.setPermissionCheckHandler((contents, permission, origin, details) =>
    acceptsPermission(contents, permission, { ...details, securityOrigin: origin || details?.securityOrigin }));
  ses.setPermissionRequestHandler((contents, permission, callback, details) =>
    callback(acceptsPermission(contents, permission, details)));
  ses.setDisplayMediaRequestHandler((request, callback) => {
    const capturer = request.frame;
    const record = capturer && [...captures.values()].find(entry =>
      !entry.capture.isDestroyed() && entry.capture.webContents.mainFrame === capturer);
    if (!record || record.view.isDestroyed() || capturer.url !== CAPTURE_URL) {
      callback({});
      return;
    }
    const frame = record.view.webContents.mainFrame;
    callback({ video: frame, audio: frame, enableLocalEcho: false });
  });
  ses.on('will-download', event => event.preventDefault());
  return captures;
}

function timeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

class Recording {
  constructor(captures, options) {
    this.captures = captures;
    this.options = options;
    this.bytes = 0;
    this.sawMeeting = false;
    this.stopping = false;
    this.writes = Promise.resolve();
  }

  async start() {
    const { url, guest, tempFile, test } = this.options;
    this.openingFile = open(tempFile, 'wx');
    this.handle = await this.openingFile;
    if (this.stopping) return;
    const webPreferences = { ...browserPreferences, partition: PARTITION };
    this.view = new BrowserWindow({
      title: 'Окно лекции', width: 1920, height: 1080, useContentSize: true,
      enableLargerThanScreen: true, autoHideMenuBar: true,
      show: false, backgroundColor: '#0d1727', webPreferences,
    });
    this.capture = new BrowserWindow({
      show: false, paintWhenInitiallyHidden: true,
      webPreferences: { ...webPreferences, preload: path.join(__dirname, 'capture-preload.cjs') },
    });

    const remote = this.view.webContents;
    const local = this.capture.webContents;
    const userAgent = remote.getUserAgent();
    const chromePrefix = ' (KHTML, like Gecko)';
    const platformEnd = userAgent.indexOf(chromePrefix);
    if (platformEnd !== -1) {
      remote.setUserAgent(userAgent.slice(0, platformEnd + chromePrefix.length) +
        ' Chrome/' + process.versions.chrome + ' Safari/537.36');
    }
    remote.setWindowOpenHandler(() => ({ action: 'deny' }));
    const guardRemote = (event, oldUrl) => {
      const target = event.url || oldUrl;
      if (typeof target !== 'string' || !target.startsWith('https://')) event.preventDefault();
    };
    remote.on('will-navigate', guardRemote);
    remote.on('will-redirect', guardRemote);
    this.view.on('closed', () => this.interrupt('Окно лекции закрыто.'));
    this.capture.on('closed', () => this.interrupt('Окно записи закрыто.'));
    remote.on('render-process-gone', () => this.interrupt('Страница лекции перестала отвечать.'));
    local.on('render-process-gone', () => this.interrupt('Процесс записи завершился.'));
    guardLocal(local);

    const accept = event => event.senderFrame === local.mainFrame && event.senderFrame.url === CAPTURE_URL;
    local.ipc.handle('recording:write', (event, bytes) => {
      if (!accept(event) || !(bytes instanceof ArrayBuffer) || bytes.byteLength > 25_000_000) {
        throw new Error('Не удалось принять фрагмент записи.');
      }
      const write = this.writes.then(async () => {
        await this.handle.writeFile(Buffer.from(bytes));
        this.bytes += bytes.byteLength;
      });
      this.writes = write.catch(() => {});
      return write;
    });
    local.ipc.handle('recording:failure', (event, message) => {
      if (accept(event)) this.interrupt(message);
    });

    this.view.showInactive();
    this.view.setContentSize(1920, 1080);
    remote.setZoomFactor(1);
    this.captures.set(local.id, this);
    this.captureId = local.id;
    await Promise.all([
      timeout(this.view.loadURL(url), 45_000, 'Страница лекции загружается слишком долго.'),
      this.capture.loadURL(CAPTURE_URL),
    ]);
    if (this.stopping) return;
    if (test) {
      await timeout(remote.executeJavaScript('window.startDemo()', true), 5000,
        'Не удалось запустить тестовый звук.');
    }
    const cleanVideo = Boolean(this.options.cleanVideo && providerOf(url) !== 'web' && !test);
    const initial = await inspect(remote, url, guest, test).catch(() => ({ status: 'waiting', area: null }));
    if (this.stopping) return;
    local.send('recording:region', initial.area);
    this.startingCapture = timeout(local.executeJavaScript('window.capture.start(' + cleanVideo + ')', true), 15_000,
      'Захват вкладки не запустился.');
    await this.startingCapture;
    if (this.stopping) return;
    this.options.onProgress('recording', 'Запись запущена. Ожидаю подключение к лекции.');
    this.progress(initial.status);
    const check = async () => {
      if (this.stopping) return;
      const result = await inspect(remote, url, guest, test).catch(() => ({ status: 'waiting', area: null }));
      if (!this.stopping) {
        local.send('recording:region', result.area);
        this.progress(result.status);
        this.inspector = setTimeout(check, 2000);
      }
    };
    this.inspector = setTimeout(check, 2000);
  }

  progress(status) {
    this.sawMeeting ||= status === 'connected';
    if (this.lastStatus === status || this.stopping) return;
    this.lastStatus = status;
    const messages = {
      connected: 'Подключение подтверждено. Идёт запись.',
      joining: 'Подключаюсь к лекции. Идёт запись окна.',
      waiting: this.sawMeeting ? 'Связь прервана. Запись окна продолжается.'
        : 'Ожидаю встречу, вход или допуск. Окно уже записывается.',
      manual: 'Откройте трансляцию в окне лекции. Окно уже записывается.',
    };
    this.options.onProgress('recording', messages[status]);
  }

  interrupt(message) {
    if (!this.stopping) this.options.onInterrupt(String(message).slice(0, 300));
  }

  stop() {
    if (!this.finalizing) {
      this.stopping = true;
      clearTimeout(this.inspector);
      this.finalizing = this.finalize();
    }
    return this.finalizing;
  }

  async finalize() {
    const { tempFile } = this.options;
    let message = '';
    let file = '';
    try {
      await this.openingFile?.catch(() => {});
      await this.startingCapture?.catch(() => {});
      if (this.startingCapture && this.capture && !this.capture.isDestroyed()) {
        await timeout(this.capture.webContents.executeJavaScript('window.capture.stop()'), 10_000,
          'Закрытие видеофайла заняло слишком много времени.');
      }
    } catch (error) {
      message = error.message;
    } finally {
      if (this.captureId) this.captures.delete(this.captureId);
      if (this.capture && !this.capture.isDestroyed()) this.capture.destroy();
      if (this.view && !this.view.isDestroyed()) this.view.destroy();
      await this.writes;
      try {
        if (this.handle) {
          await this.handle.close();
          if (this.bytes) {
            file = tempFile.slice(0, -'.part'.length);
            await rename(tempFile, file);
          } else {
            await unlink(tempFile);
          }
        }
      } catch (error) {
        if (this.bytes) file = tempFile;
        message ||= error.message;
      }
    }
    return { file, message, sawMeeting: this.sawMeeting };
  }

  show() {
    if (this.view && !this.view.isDestroyed()) {
      this.view.restore();
      this.view.show();
      this.view.focus();
    }
  }
}

module.exports = { APP_ORIGIN, guardLocal, makeCaptureSession, Recording };
