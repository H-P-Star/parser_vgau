const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { inspectPage, recordingAreaPage, rules } = require('../src/meeting.cjs');

// The same checks can run in Electron or through a Playwright page adapter.
async function runBrowserChecks(page) {
  console.log('START: guest forms and permission dialogs');
  const inspect = provider => page.evaluate('(' + inspectPage.toString() + ')(' +
    JSON.stringify({ ...rules[provider], provider, guest: 'Иван Тестовый' }) + ')');
  await page.setContent(`
    <button aria-label="Покинуть звонок">Звонок в боковой панели</button>
    <section id="guest"><label id="name-label">Ваше имя на встрече</label>
      <input type="text" aria-labelledby="name-label" value="Гость">
      <button id="join">Подключиться</button></section>
    <section id="camera"><p>Включить видео не удалось. Разрешите доступ к камере</p><button>Понятно</button></section>
    <section id="mic" hidden><p>Включить звук не удалось. Разрешите доступ к микрофону</p><button>Понятно</button></section>
  `);
  await page.evaluate(() => {
    window.joined = null;
    document.querySelector('#camera button').onclick = () => {
      document.querySelector('#camera').remove(); document.querySelector('#mic').hidden = false;
    };
    document.querySelector('#mic button').onclick = () => document.querySelector('#mic').remove();
    document.querySelector('#join').onclick = () => {
      window.joined = document.querySelector('input').value;
      document.querySelector('#guest').remove();
    };
  });
  assert.equal(await inspect('telemost'), 'joining');
  assert.equal(await page.evaluate(() => Boolean(document.querySelector('#camera'))), false);
  assert.equal(await inspect('telemost'), 'joining');
  assert.equal(await page.evaluate(() => Boolean(document.querySelector('#mic'))), false);
  assert.equal(await inspect('telemost'), 'joining');
  assert.equal(await page.evaluate(() => document.querySelector('input').value), 'Иван Тестовый');
  assert.equal(await page.evaluate(() => window.joined), null);
  assert.equal(await inspect('telemost'), 'joining');
  assert.equal(await page.evaluate(() => window.joined), 'Иван Тестовый');
  assert.equal(await inspect('telemost'), 'connected');

  await page.setContent('<p>Ваше имя на встрече</p><div contenteditable="true">Гость</div><button>Подключиться</button>');
  assert.equal(await inspect('telemost'), 'joining');
  assert.equal(await page.evaluate(() => document.querySelector('[contenteditable]').textContent), 'Иван Тестовый');

  await page.setContent('<input placeholder="Ваше имя"><button>Войти как гость</button>');
  assert.equal(await inspect('jazz'), 'joining');
  assert.equal(await page.evaluate(() => document.querySelector('input').value), 'Иван Тестовый');
  console.log('PASS: permission dialogs, prefilled guest name, contenteditable, Jazz guest form');

  const html = fs.readFileSync(path.join(__dirname, '../src/renderer/index.html'), 'utf8')
    .replace(/<script[\s\S]*?<\/script>/g, '').replace(/<link[^>]*>/g, '')
    .replace(/<meta[^>]*Content-Security-Policy[^>]*>/g, '');
  console.log('START: schedule interface');
  await page.setContent(html);
  await page.evaluate(() => {
    const state = { source: null, clock: '2026-12-10T12:00',
      settings: { offset: '+03:00', folder: 'Videos', guest: 'Студент', format: 'webm', autorun: false, cleanVideo: true },
      jobs: ['import', 'manual', 'active'].map((source, index) => ({
        id: source, source, title: 'Занятие ' + index, start: '2026-12-11T09:00', end: '2026-12-11T10:35',
        url: 'https://telemost.yandex.ru/j/test', teacher: '', room: '', enabled: true,
        displayStatus: source === 'active' ? 'recording' : 'pending',
      })) };
    window.removals = [];
    window.confirm = () => true;
    window.lectures = {
      subscribe: callback => callback(state),
      call: async (name, value) => { if (name === 'remove') window.removals.push(value); return state; },
    };
  });
  await page.evaluate(fs.readFileSync(path.join(__dirname, '../src/renderer/ui.js'), 'utf8'));
  assert.equal(await page.evaluate(() => [...document.querySelectorAll('#jobs button')]
    .filter(button => button.textContent === 'Удалить').length), 2);
  await page.evaluate(() => document.querySelector('[aria-label="Удалить занятие Занятие 0"]').click());
  assert.deepEqual(await page.evaluate(() => window.removals), ['import']);
  await page.evaluate(() => document.querySelector('[aria-label="Изменить занятие Занятие 0"]').click());
  assert.equal(await page.evaluate(() => document.querySelector('#delete').hidden), false);
  await page.evaluate(() => {
    document.querySelector('#job-dialog').close(); document.querySelector('#open-settings').click();
  });
  assert.equal(await page.evaluate(() => document.querySelector('[name="cleanVideo"]').checked), true);
  console.log('PASS: delete imported/manual lessons in UI, protect active recording, clean-video setting');

  console.log('START: recording area');
  await page.setContent(`
    <style>body{margin:0}aside{position:absolute;width:320px;height:1080px;background:red}
    canvas{position:absolute;left:320px;top:80px;width:1280px;height:720px}</style>
    <aside>Чаты и участники</aside><canvas width="1280" height="720"></canvas>
    <canvas hidden width="1920" height="1080"></canvas>
  `);
  const area = await page.evaluate('(' + recordingAreaPage.toString() + ')()');
  assert.ok(Math.abs(area.x - 320 / 1920) < 0.001);
  assert.ok(Math.abs(area.y - 80 / 1080) < 0.001);
  assert.ok(Math.abs(area.width - 1280 / 1920) < 0.001);
  assert.ok(Math.abs(area.height - 720 / 1080) < 0.001);
  console.log('PASS: recording area excludes sidebar and hidden canvases');

  const script = fs.readFileSync(path.join(__dirname, '../src/renderer/capture.js'), 'utf8');
  for (const mode of ['clean', 'whole', 'waiting']) {
    console.log('START: Full HD recording, ' + mode + ' mode');
    await page.setContent('<title>Capture test</title>');
    const result = await page.evaluate(async ({ script, mode }) => {
      const source = document.createElement('canvas');
      source.width = 1920; source.height = 1080;
      const ctx = source.getContext('2d');
      const paint = () => {
        ctx.fillStyle = 'red'; ctx.fillRect(0, 0, 1920, 1080);
        ctx.fillStyle = '#00ff00'; ctx.fillRect(320, 0, 1280, 1080);
      };
      paint();
      const painting = setInterval(paint, 30);
      const audio = new AudioContext();
      const tone = audio.createOscillator();
      const destination = audio.createMediaStreamDestination();
      tone.connect(destination); tone.start(); await audio.resume();
      const input = source.captureStream(30);
      input.addTrack(destination.stream.getAudioTracks()[0]);
      if (!navigator.mediaDevices) Object.defineProperty(navigator, 'mediaDevices', { value: {} });
      navigator.mediaDevices.getDisplayMedia = async () => input;
      const chunks = [];
      let failure;
      window.recordingFile = {
        onRegion: callback => callback(mode === 'waiting' ? null : { x: 1 / 6, y: 0, width: 2 / 3, height: 1 }),
        write: async bytes => { chunks.push(new Uint8Array(bytes)); },
        failure: async message => { failure = message; },
      };
      (0, eval)(script);
      const mimeType = await window.capture.start(mode !== 'whole');
      await new Promise(resolve => setTimeout(resolve, 2500));
      await window.capture.stop();
      clearInterval(painting);
      tone.stop(); await audio.close();
      if (failure) throw new Error(failure);
      const blob = new Blob(chunks, { type: 'video/webm' });
      const video = document.createElement('video');
      video.muted = true;
      const loaded = new Promise((resolve, reject) => {
        video.onloadeddata = resolve; video.onerror = () => reject(new Error('Cannot decode WebM: ' +
          JSON.stringify({ bytes: blob.size, chunks: chunks.length, mimeType, error: video.error?.message,
            header: Array.from(chunks[0]?.slice(0, 20) || []) })));
      });
      const url = URL.createObjectURL(blob);
      video.src = url;
      await loaded;
      await video.play();
      await new Promise(resolve => setTimeout(resolve, 500));
      video.pause();
      const frame = document.createElement('canvas');
      frame.width = video.videoWidth; frame.height = video.videoHeight;
      const pixels = frame.getContext('2d');
      pixels.drawImage(video, 0, 0);
      const pixel = (x, y) => [...pixels.getImageData(x, y, 1, 1).data].slice(0, 3);
      const binary = new TextDecoder().decode(await blob.arrayBuffer());
      const result = { width: video.videoWidth, height: video.videoHeight, bytes: blob.size,
        center: pixel(960, 400), edge: pixel(20, 400), audio: binary.includes('A_OPUS'),
        released: input.getTracks().every(track => track.readyState === 'ended') };
      URL.revokeObjectURL(url);
      return result;
    }, { script, mode });
    assert.equal(result.width, 1920);
    assert.equal(result.height, 1080);
    assert.ok(result.bytes > 1000);
    assert.equal(result.audio, true);
    assert.equal(result.released, true);
    if (mode === 'whole') assert.ok(result.edge[0] > 200 && result.edge[1] < 40);
    else assert.ok(result.edge[0] < 60 && result.edge[1] < 60);
    if (mode !== 'waiting') assert.ok(result.center[1] > 200 && result.center[0] < 40, JSON.stringify(result));
    console.log('PASS: 1920×1080 WebM with audio, ' + mode + ' mode, pixels checked');
  }
}

module.exports = { runBrowserChecks };

if (require.main === module) {
  console.log('START: Electron browser checks (limit: 120 seconds)');
  const { app, BrowserWindow } = require('electron');
  let operation = 'waiting for Electron';
  const deadline = setTimeout(() => {
    console.error('TIMEOUT: browser checks exceeded 120 seconds; last operation: ' + operation);
    app.exit(1);
  }, 120_000);
  function bounded(promise, name, ms) {
    operation = name;
    let timer;
    return Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('TIMEOUT: ' + name + ' (' + ms / 1000 + ' seconds)')), ms);
    })]).finally(() => clearTimeout(timer));
  }
  app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
  app.whenReady().then(async () => {
    const win = new BrowserWindow({ width: 1920, height: 1080, useContentSize: true,
      enableLargerThanScreen: true, show: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    try {
      await runBrowserChecks({
        setContent: html => bounded(win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html)),
          'load test page', 10_000),
        evaluate: (fn, argument) => bounded(win.webContents.executeJavaScript(typeof fn === 'string'
          ? fn : '(' + fn.toString() + ')(' + JSON.stringify(argument) + ')', true),
          'execute browser check', 30_000),
      });
      clearTimeout(deadline);
      console.log('PASS: all browser checks completed');
      app.exit(0);
    } catch (error) {
      console.error(error); app.exit(1);
    }
  }).catch(error => { console.error(error); app.exit(1); });
}
