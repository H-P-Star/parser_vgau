const assert = require('node:assert/strict');
const test = require('node:test');
const vm = require('node:vm');
const { allowsVirtualMedia, inspect } = require('../src/meeting.cjs');

test('virtual inputs work in meeting frames and remain denied to other origins', () => {
  const top = 'https://telemost.yandex.ru/j/test';
  assert.equal(allowsVirtualMedia(top, 'media', { isMainFrame: false, requestingUrl: top }, true), true);
  assert.equal(allowsVirtualMedia(top, 'media', { requestingUrl: 'https://telemost.360.yandex.ru/j/test' }, true), true);
  assert.equal(allowsVirtualMedia(top, 'media', { requestingUrl: 'https://example.com' }, true), false);
  assert.equal(allowsVirtualMedia(top, 'media', {}, false), false);
  assert.equal(allowsVirtualMedia(top, 'display-capture', {}, true), false);
  assert.equal(allowsVirtualMedia('https://example.com', 'media', {}, true), false);
  assert.equal(allowsVirtualMedia(top, 'media', { requestingUrl: 'invalid' }, true), false);
});

test('embedded guest forms are inspected without running automation in unrelated frames', async () => {
  const topUrl = 'https://telemost.yandex.ru/j/test';
  const mainFrame = {};
  let inspected = 0;
  const child = { url: topUrl, parent: mainFrame,
    executeJavaScript: async () => { inspected++; return { status: 'joining', area: null }; } };
  const unrelated = { url: 'https://example.com', executeJavaScript: () => assert.fail('unrelated frame') };
  mainFrame.framesInSubtree = [mainFrame, child, unrelated];
  const result = await inspect({ mainFrame, getURL: () => topUrl,
    executeJavaScriptInIsolatedWorld: async () => ({ status: 'waiting', area: null }),
  }, topUrl, 'Тестовый студент', false);
  assert.equal(inspected, 1);
  assert.equal(result.status, 'joining');
});

test('video coordinates inside a meeting frame are projected into the captured page', async () => {
  const url = 'https://telemost.yandex.ru/j/test';
  const iframe = { src: url, name: 'call', clientLeft: 2, clientTop: 2, clientWidth: 1280, clientHeight: 720,
    getClientRects: () => [{}], getBoundingClientRect: () => ({ left: 320, top: 80 }) };
  const mainFrame = { executeJavaScript: async code => vm.runInNewContext(code, {
    document: { querySelectorAll: () => [iframe] }, innerWidth: 1920, innerHeight: 1080,
    getComputedStyle: () => ({ visibility: 'visible' }),
  }) };
  const child = { url, name: 'call', parent: mainFrame, executeJavaScript: async () => ({
    status: 'connected', area: { x: 0.1, y: 0.2, width: 0.5, height: 0.5 },
  }) };
  mainFrame.framesInSubtree = [mainFrame, child];
  const result = await inspect({ mainFrame, getURL: () => url,
    executeJavaScriptInIsolatedWorld: async () => ({ status: 'waiting', area: null }),
  }, url, 'Студент', false);
  assert.equal(result.status, 'connected');
  assert.equal(result.area.x, 450 / 1920);
  assert.equal(result.area.y, 226 / 1080);
  assert.equal(result.area.width, 640 / 1920);
  assert.equal(result.area.height, 360 / 1080);
});
