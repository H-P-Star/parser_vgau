const { providerOf } = require('./model.cjs');

const rules = {
  telemost: {
    browser: 'продолжить в браузере|открыть в браузере|войти через браузер|continue in browser|join in browser',
    join: 'присоединиться(?: к (?:встрече|видеовстрече))?|войти (?:во встречу|в видеовстречу|без аккаунта)|подключиться(?: к (?:встрече|видеовстрече))?|join(?: meeting| call)?',
  },
  jazz: {
    browser: 'продолжить в браузере|открыть в браузере|войти через браузер|continue in browser',
    join: 'присоединиться(?: к встрече)?|подключиться(?: к конференции)?|войти в конференцию|войти в качестве гостя|войти как гость|подключиться как гость|join(?: meeting| call)?',
  },
  vk: {
    browser: 'продолжить в браузере|открыть в браузере|присоединиться в браузере|continue in browser',
    join: 'присоединиться(?: к звонку)?|подключиться(?: к звонку)?|войти в звонок|войти как гость|присоединиться без регистрации|join(?: call)?',
  },
};

function allowsVirtualMedia(topUrl, permission, details, virtualInputs) {
  if (permission !== 'media' || !virtualInputs) return false;
  try {
    const top = new URL(topUrl);
    const requesting = new URL(details.requestingUrl || details.securityOrigin || topUrl);
    const provider = providerOf(top.href);
    return top.protocol === 'https:' && requesting.protocol === 'https:' && provider !== 'web' &&
      providerOf(requesting.href) === provider;
  } catch {
    return false;
  }
}

function inspectPage(config) {
  const normalize = value => String(value || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const visible = element => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden';
  const buttons = [...document.querySelectorAll('button, [role="button"], a[href], input[type="submit"]')]
    .filter(element => visible(element) && !element.disabled && element.getAttribute('aria-disabled') !== 'true');
  const labels = element => [element.getAttribute('aria-label'), element.getAttribute('title'),
    element.getAttribute('data-tooltip'), element.textContent, element.value].map(normalize);
  const find = (patterns, within = buttons) => {
    const regex = new RegExp('^(?:' + patterns + ')$', 'i');
    return within.find(element => labels(element).some(label => regex.test(label)));
  };
  window.__lectureJoin ??= { clicked: new WeakMap() };
  const clicks = window.__lectureJoin.clicked;
  const click = button => {
    if (!button || Date.now() - (clicks.get(button) || 0) < 15_000) return false;
    clicks.set(button, Date.now());
    if (button.tagName === 'A' && button.target === '_blank' && button.href.startsWith('https://')) {
      button.target = '_self';
    }
    button.click();
    return true;
  };

  // These permission errors can appear one after another before the guest form.
  if (config.provider === 'telemost') {
    const dismiss = find('понятно|ок|ok');
    if (dismiss) {
      let container = dismiss.parentElement;
      for (let depth = 0; container && depth < 5; depth++, container = container.parentElement) {
        if (/включить (?:видео|звук) не удалось|разрешите доступ к (?:камере|микрофону)/i.test(container.textContent)) {
          if (click(dismiss)) return 'joining';
          break;
        }
      }
    }
  }
  if (config.browser && click(find(config.browser))) return 'joining';
  if (config.browser) {
    click(find('выключить микрофон|отключить микрофон|выключить звук микрофона|mute microphone|turn off microphone'));
    click(find('выключить камеру|отключить камеру|остановить видео|turn off camera|stop video'));
    const join = find(config.join);
    const fields = [...document.querySelectorAll('input:not([type]), input[type="text"], [contenteditable]:not([contenteditable="false"]), [role="textbox"]')]
      .filter(input => visible(input) && !input.readOnly && !input.disabled);
    const namePattern = /^(?:ваше имя(?: на встрече)?|введите (?:ваше )?имя|имя(?: и фамилия| на встрече)?|name|your name|display[ -]?name|username|nickname)$/i;
    const name = fields.find(input =>
      [input.name, input.placeholder, input.getAttribute('aria-label'), input.id, input.autocomplete,
        ...[...(input.labels || [])].map(label => label.textContent),
        ...String(input.getAttribute('aria-labelledby') || '').split(/\s+/).map(id => document.getElementById(id)?.textContent)]
        .some(label => namePattern.test(normalize(label)))) ||
      (config.provider === 'telemost' && join && fields.length === 1 &&
        /ваше имя на встрече/i.test(document.body.innerText) ? fields[0] : undefined);
    if (join && name && config.guest && (name.value ?? name.textContent) !== config.guest) {
      name.focus();
      if (name instanceof HTMLInputElement) {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(name, config.guest);
      } else {
        name.textContent = config.guest;
      }
      name.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: config.guest }));
      name.dispatchEvent(new Event('change', { bubbles: true }));
      name.blur();
      return 'joining'; // Give controlled forms a render before pressing Join.
    }
    if (click(join)) return 'joining';
    // A group-call button in the sidebar is not proof that the guest has joined.
    if (join) return 'waiting';
  }

  const inCall = Boolean(find('покинуть (?:встречу|видеовстречу|звонок|конференцию)|выйти из (?:звонка|встречи|конференции)|отключиться|leave(?: meeting| call)?|disconnect|hang up'));
  const media = [...document.querySelectorAll('video, audio')];
  if (inCall) return 'connected';
  if (config.generic) {
    for (const element of media) {
      if (element.paused && !element.ended) element.play().catch(() => {});
    }
  }
  if (media.some(element => !element.paused && !element.muted && !element.ended && element.readyState >= 2 &&
      ((config.generic && (element.currentSrc || element.srcObject)) ||
        element.srcObject?.getAudioTracks().some(track =>
          track.readyState === 'live' && !track.muted && !/fake|lecture-silent/i.test(track.label))))) {
    return 'connected';
  }
  return config.browser ? 'waiting' : 'manual';
}

// Coordinates are relative to the captured page, independent of display DPI.
function recordingAreaPage() {
  const candidates = [...document.querySelectorAll('video, canvas')].map(element => {
    const box = element.getBoundingClientRect();
    const tracks = element.srcObject?.getVideoTracks() || [];
    const local = tracks.some(track => /fake|lecture-blank/i.test(track.label));
    const ready = element.tagName === 'CANVAS' || (element.readyState >= 2 && element.videoWidth > 0);
    const style = getComputedStyle(element);
    const left = Math.max(0, box.left), top = Math.max(0, box.top);
    const right = Math.min(innerWidth, box.right), bottom = Math.min(innerHeight, box.bottom);
    const width = right - left, height = bottom - top;
    if (local || !ready || !element.getClientRects().length || style.visibility === 'hidden' ||
        style.opacity === '0' || width < 240 || height < 135) return null;
    return { x: left / innerWidth, y: top / innerHeight, width: width / innerWidth,
      height: height / innerHeight, score: width * height };
  }).filter(Boolean).sort((a, b) => b.score - a.score);
  const best = candidates[0];
  if (!best) return null;
  const { score, ...area } = best;
  return area;
}

async function inspect(contents, source, guest, test) {
  if (test) return { status: 'connected', area: null };
  const current = new URL(contents.getURL());
  if (current.protocol !== 'https:') return { status: 'waiting', area: null };
  const provider = providerOf(current.href);
  const config = { ...rules[provider], provider, guest,
    generic: provider === 'web' && providerOf(source) === 'web' };
  const code = '({status:(' + inspectPage.toString() + ')(' + JSON.stringify(config) +
    '),area:(' + recordingAreaPage.toString() + ')()})';
  const result = await contents.executeJavaScriptInIsolatedWorld(1001, [{ code }]);
  // Some providers embed their guest form and meeting in a separate frame.
  for (const frame of contents.mainFrame.framesInSubtree) {
    if (frame === contents.mainFrame || !frame.url.startsWith('https://') || providerOf(frame.url) !== provider || provider === 'web') continue;
    const child = await frame.executeJavaScript(code).catch(() => null);
    if (child && ['joining', 'connected'].includes(child.status)) result.status = child.status;
    if (child?.area) {
      let area = child.area;
      for (let nested = frame; area && nested.parent; nested = nested.parent) {
        const project = '(' + projectAreaPage.toString() + ')(' +
          JSON.stringify(area) + ',' + JSON.stringify(nested.url) + ',' + JSON.stringify(nested.name) + ')';
        area = await nested.parent.executeJavaScript(project).catch(() => null);
      }
      if (area && (!result.area || area.width * area.height > result.area.width * result.area.height)) result.area = area;
    }
  }
  return result;
}

function projectAreaPage(area, url, name) {
  const frame = [...document.querySelectorAll('iframe')].find(element =>
    element.src === url || (name && element.name === name));
  if (!frame || !frame.getClientRects().length || getComputedStyle(frame).visibility === 'hidden') return null;
  const box = frame.getBoundingClientRect();
  const left = box.left + frame.clientLeft + area.x * frame.clientWidth;
  const top = box.top + frame.clientTop + area.y * frame.clientHeight;
  const x = Math.max(0, left), y = Math.max(0, top);
  const right = Math.min(innerWidth, left + area.width * frame.clientWidth);
  const bottom = Math.min(innerHeight, top + area.height * frame.clientHeight);
  if (right <= x || bottom <= y) return null;
  return { x: x / innerWidth, y: y / innerHeight,
    width: (right - x) / innerWidth, height: (bottom - y) / innerHeight };
}

module.exports = { allowsVirtualMedia, inspect, inspectPage, recordingAreaPage, rules };
