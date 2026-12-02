/* Phone notifications for online games (standalone site only).
   The browser signs this device up with its push service; a function in the
   Supabase project sends the notification when the other player moves. */
(function () {
  'use strict';
  var cfg = window.ChessSync || {}, FN = cfg.url ? cfg.url + '/functions/v1/notify' : null;
  function call(body) {
    // The public key goes in the apikey header only; it is not a login token.
    return fetch(FN, { method: 'POST', headers: { 'Content-Type': 'application/json', apikey: cfg.key }, body: JSON.stringify(body) })
      .then(function (r) { return r.json().then(function (j) { if (!r.ok) throw j; return j; }); });
  }
  function isIOS() { return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1); }
  function standalone() { return window.navigator.standalone === true || (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches); }
  function supported() { return !!FN && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window; }
  // An iPhone only offers notifications to a page opened from the Home Screen.
  function needsInstall() { return !!FN && isIOS() && !standalone() && !('PushManager' in window); }
  function bytes(b64u) {
    var s = atob(b64u.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((b64u.length + 3) % 4)), out = new Uint8Array(s.length);
    for (var i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  }
  function currentSub() {
    return navigator.serviceWorker.getRegistration().then(function (r) { return r ? r.pushManager.getSubscription() : null; });
  }
  function status() {
    if (!supported()) return Promise.resolve('unsupported');
    if (Notification.permission === 'denied') return Promise.resolve('blocked');
    return currentSub().then(function (sub) { return sub && Notification.permission === 'granted' ? 'on' : 'off'; }).catch(function () { return 'off'; });
  }
  // quiet = true only refreshes a device that is already signed up; it never shows a prompt.
  function enable(player, quiet) {
    if (!supported() || !player) return Promise.reject({ code: 'unsupported' });
    var asked = quiet ? Notification.permission : Notification.requestPermission();   // asked straight from the tap, as iPhones require
    return Promise.resolve(asked)
      .then(function (p) { if (p !== 'granted') throw { code: 'denied' }; return navigator.serviceWorker.register('sw.js'); })
      .then(function () { return navigator.serviceWorker.ready; })
      .then(function (r) {
        return r.pushManager.getSubscription().then(function (sub) {
          if (sub) return sub;
          if (quiet) throw { code: 'off' };
          return call({ op: 'key' }).then(function (k) { return r.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: bytes(k.publicKey) }); });
        });
      })
      .then(function (sub) { return call({ op: 'subscribe', player: player, sub: sub.toJSON() }); });
  }
  function disable() {
    return currentSub().then(function (sub) {
      if (!sub) return null;
      return call({ op: 'unsubscribe', endpoint: sub.endpoint }).catch(function () {}).then(function () { return sub.unsubscribe(); });
    });
  }
  // Ask the server to notify whoever needs to know about the latest change. Safe to call more than once.
  function notify(code) { if (FN) call({ op: 'notify', code: code }).catch(function () {}); }
  window.ChessPush = { supported: supported, needsInstall: needsInstall, status: status, enable: enable, disable: disable, notify: notify };
})();
