const { providerOf } = require('./model.cjs');

const rules = {
  telemost: {
    browser: 'продолжить в браузере|открыть в браузере|войти через браузер|continue in browser|join in browser',
    join: 'присоединиться(?: к (?:встрече|видеовстрече))?|войти (?:во встречу|в видеовстречу|без аккаунта)|подключиться|join(?: meeting| call)?',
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

function inspectPage(config) {
  const normalize = value => value?.replace(/\s+/g, ' ').trim().toLowerCase() || '';
  const visible = element => element.getClientRects().length > 0 && getComputedStyle(element).visibility !== 'hidden';
  const buttons = [...document.querySelectorAll('button, [role="button"], a[href], input[type="submit"]')]
    .filter(element => visible(element) && !element.disabled && element.getAttribute('aria-disabled') !== 'true');
  const labels = element => [element.getAttribute('aria-label'), element.getAttribute('title'),
    element.getAttribute('data-tooltip'), element.textContent, element.value].map(normalize);
  const find = patterns => {
    const regex = new RegExp('^(?:' + patterns + ')$', 'i');
    return buttons.find(element => labels(element).some(label => regex.test(label)));
  };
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
  if (!config.browser) return 'manual';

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
  if (click(find(config.browser))) return 'joining';

  const mute = find('выключить микрофон|отключить микрофон|выключить звук микрофона|mute microphone|turn off microphone');
  const camera = find('выключить камеру|отключить камеру|остановить видео|turn off camera|stop video');
  click(mute);
  click(camera);

  const fields = [...document.querySelectorAll('input:not([type]), input[type="text"]')];
  const name = fields.find(input => visible(input) && !input.value && !input.readOnly &&
    [input.name, input.placeholder, input.getAttribute('aria-label'), input.id,
      ...[...(input.labels || [])].map(label => label.textContent)]
      .some(label => /^(?:ваше имя|введите (?:ваше )?имя|имя(?: и фамилия)?|name|your name|display name|displayname|username)$/i.test(normalize(label))));
  if (name) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(name, config.guest);
    name.dispatchEvent(new Event('input', { bubbles: true }));
    name.dispatchEvent(new Event('change', { bubbles: true }));
  }
  if (click(find(config.join))) return 'joining';
  return 'waiting';
}

async function inspect(contents, source, guest, test) {
  if (test) return 'connected';
  const current = new URL(contents.getURL());
  if (current.protocol !== 'https:') return 'waiting';
  const provider = providerOf(current.href);
  const rule = provider === 'web' ? {} : rules[provider];
  const config = { ...rule, guest, generic: provider === 'web' && providerOf(source) === 'web' };
  const code = '(' + inspectPage.toString() + ')(' + JSON.stringify(config) + ')';
  return contents.executeJavaScriptInIsolatedWorld(1001, [{ code }]);
}

module.exports = { inspect };
