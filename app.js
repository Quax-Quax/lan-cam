// LAN Cam：画面の切り替え、カメラ、WebRTC、消灯防止、現場でのテスト。
// 構成と手順は docs/DESIGN.md、画面の表示は docs/DESIGN.md「画面のデザイン」を参照。
// iOS 15のSafariで動くよう、iOS 15.4以降の機能（crypto.randomUUID、Array.at など）は使わない。
// iOS 15に無い機能（Wake Lock）は、あるかを調べてから使い、無いときは代わりの方法に切り替える。

import { Signal, newPassphrase, randomId } from './signal.js';

const QUALITY = { width: 1280, height: 720, fps: 15, maxBitrate: 1500000 };
const LIMIT = { latencyMs: 1000, fpsWarn: 12, fpsBad: 8, lossWarnPct: 2, rttWarnMs: 200, stallBadSec: 3 };
const NO_NET_AFTER_MS = 8000; // ブローカーに1つも繋がらない状態がこれだけ続いたら「ネットに接続できません」
const EXPAND_MS = 5000;       // モニターの状態バーを大きく出しておく時間
const PREVIEW_MS = 15000;     // カメラでタップしたときにプレビューを出す時間
const SHOW_WARNING_MS = 60000; // 時刻のずれ・別のカメラの警告を出しておく時間
const OFFER_TIMEOUT_MS = 15000; // offer を送ってから接続できるまでの制限時間
const SWITCH_DELAY_MS = 500;   // 別の受信側に切り替えるとき、bye を送ってから切断するまでの時間
const RETRY_AFTER_CLOSE_MS = 2000; // 受信側が、切断されてから hello を送り直すまでの時間
// 開発用：カメラの代わりにダミー映像を使い、接続したらすぐテストを始める
const DEV = new URLSearchParams(location.search).has('test');
const $ = (id) => document.getElementById(id);
const r10 = (x) => Math.round(x / 10) * 10;
// 文字が変わったときだけ書き換える（読み上げが続かないようにするため）
function setText(id, text) {
  const el = $(id);
  if (el.textContent !== text) el.textContent = text;
}
const enc = new TextEncoder();

// ---------------------------------------------------------------- 画面の振り分け

function parseHash() {
  let h = location.hash.slice(1);
  try { h = decodeURIComponent(h); } catch (e) { /* そのまま使う */ }
  if (!h) return null;
  const m = /^(send|recv):(.+)$/.exec(h);
  if (m) return { role: m[1], pass: m[2] };
  return { role: null, pass: h };
}

window.addEventListener('hashchange', () => location.reload());
// 振り分けの実行は、view などの定義が済んだファイル末尾で行う

// 合言葉から作る4文字のID。2台が同じ印刷物を読んだかを確かめるために表示する
async function passId(pass) {
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode('lancam-id-v1:' + pass)));
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 読み違えやすい I・O・0・1 を除く
  let s = '';
  for (let i = 0; i < 4; i++) s += chars[h[i] % chars.length];
  return s;
}

// ---------------------------------------------------------------- 準備シート

function showSetup() {
  $('setup').classList.remove('hidden');
  const base = location.origin + location.pathname;
  const d = new Date();
  $('setup-date').textContent = d.getFullYear() + '年' + (d.getMonth() + 1) + '月' + d.getDate() + '日';
  const kinds = [
    ['send', '#send:', 'カメラにする端末用のQRコード'],
    ['recv', '#recv:', 'モニターにする端末用のQRコード'],
    ['any', '#', 'どちらの端末でも使えるQRコード'],
  ];
  let pass = null;
  async function render() {
    pass = newPassphrase();
    kinds.forEach((k) => {
      const url = base + k[1] + pass;
      const urlEl = $('url-' + k[0]);
      if (urlEl) urlEl.textContent = url;
      setQr($('qr-' + k[0]), url, k[2]);
    });
    $('setup-id').textContent = await passId(pass);
  }
  $('btn-new').addEventListener('click', () => {
    if (window.confirm('新しい合言葉にすると、前に印刷したQRコードは使えなくなります。作り直しますか？')) render();
  });
  $('btn-print').addEventListener('click', () => window.print());
  // この端末を、表示中の合言葉でそのままカメラ・モニターにする
  $('btn-be-send').addEventListener('click', () => { if (pass) location.hash = 'send:' + pass; });
  $('btn-be-recv').addEventListener('click', () => { if (pass) location.hash = 'recv:' + pass; });
  render();
}

// QRコードを描き、読み上げ用の名前を付ける。ライブラリの代替テキストは3つのQRコードで同じIDを使うので使わない
function setQr(el, text, label) {
  const q = window.qrcode(0, 'M');
  q.addData(text);
  q.make();
  el.innerHTML = q.createSvgTag({ cellSize: 4, margin: 16, scalable: true });
  const svg = el.querySelector('svg');
  if (svg) {
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', label);
  }
}

// ---------------------------------------------------------------- 役割を選ぶ画面

function showChoose(pass) {
  $('choose').classList.remove('hidden');
  passId(pass).then((id) => { $('choose-id').textContent = id; });
  $('btn-send').addEventListener('click', () => { location.hash = 'send:' + pass; });
  $('btn-recv').addEventListener('click', () => { location.hash = 'recv:' + pass; });
}

// ---------------------------------------------------------------- 共有の状態と判定

// 送信側と受信側の両方が同じ内容を持ち、同じ判定を表示する（docs/DESIGN.md「判定」）
const shared = {
  test: false,
  send: null, // 送信側の統計：w, h, fps, kbps, route, lanOk
  recv: null, // 受信側の統計：w, h, fps, kbps, lossPct, stallSec, route, lanOk, offset, rtt, latency
};

// 異常のときの見出しと、確かめること（docs/DESIGN.md「状態バーの表示」）
const BAD_TEXT = {
  latency: { title: '遅延が1秒以上です', action: 'Wi-Fiが混んでいないか、カメラの端末が熱くなっていないか確かめてください' },
  stall: { title: '映像が届いていません', action: 'カメラの画面が開いたままか、カメラの端末が熱くなっていないか確かめてください' },
  fps: { title: '映像がほとんど動いていません', action: 'カメラの端末が熱くなっていないか、Wi-Fiが混んでいないか確かめてください' },
  lan: { title: 'LANの外を通っています', action: '2台が同じWi-Fiにつながっているか確かめてください' },
};

function judge() {
  const reasons = [];
  const add = (level, key, text) => reasons.push({ level: level, key: key, text: text });
  const rx = shared.recv;
  const tx = shared.send;
  if (shared.test) {
    if (!rx || rx.latency == null) add(1, 'nolat', '遅延を読み取れません');
    else if (rx.latency >= LIMIT.latencyMs) add(2, 'latency', '遅延が1秒以上');
  }
  if (rx) {
    if (rx.stallSec != null && rx.stallSec >= LIMIT.stallBadSec) add(2, 'stall', '映像が' + rx.stallSec + '秒届いていない');
    else if (rx.fps != null && rx.fps < LIMIT.fpsBad) add(2, 'fps', '受信が' + LIMIT.fpsBad + 'fps未満');
    else if (rx.fps != null && rx.fps < LIMIT.fpsWarn) add(1, 'fps', '受信が' + LIMIT.fpsWarn + 'fps未満');
    if (rx.lossPct != null && rx.lossPct >= LIMIT.lossWarnPct) add(1, 'loss', 'パケット損失' + rx.lossPct + '%');
    if (rx.rtt != null && rx.rtt >= LIMIT.rttWarnMs) add(1, 'rtt', '往復が' + LIMIT.rttWarnMs + 'ms以上');
  }
  if ((rx && rx.lanOk === false) || (tx && tx.lanOk === false)) add(2, 'lan', 'LAN外の経路');
  reasons.sort((a, b) => b.level - a.level);
  return { level: reasons.length ? reasons[0].level : 0, reasons: reasons };
}

function fmtVideo(s) {
  if (!s) return '—';
  const parts = [];
  parts.push(s.w ? s.w + '×' + s.h : '?');
  parts.push((s.fps != null ? s.fps : '?') + 'fps');
  parts.push((s.kbps != null ? s.kbps : '?') + 'kbps');
  if (s.lossPct != null) parts.push('損失' + s.lossPct + '%');
  return parts.join('・');
}

// ---------------------------------------------------------------- 画面の表示

// 画面の表示に使う状態。各処理はここを書き換えて view.update() を呼ぶ
const view = {
  role: null,           // 'send' | 'recv'
  id: '',               // 合言葉ID
  startedAt: Date.now(),
  netUp: 0,             // 繋がっているブローカーの数
  phase: 'waiting',     // waiting | connecting | connected | disconnected
  camError: null,
  kicked: false,
  needsPlay: false,
  previewOn: false,
  expandUntil: 0,       // この時刻までは状態バーを大きく出す
  detailsOpen: false,
  testReady: false,     // DataChannelが開いていてテストボタンを押せる
  insecure: false,      // HTTPSでないなど、カメラや暗号化を使えないページで開かれた
  noLan: false,         // LAN内のアドレスの候補が1つも無い
  skewAt: 0,            // 時刻のずれで捨てたメッセージが最後に届いた時刻
  otherCamAt: 0,        // 同じ合言葉の別のカメラを最後に見かけた時刻
  okSince: 0,           // 正常が続いている始まりの時刻（0なら正常でない）
  details: {},
  onAction: null,       // 中央のボタンを押したときの処理（役割ごとに設定）
  queued: false,

  detail(key, text) {
    this.details[key] = text;
    this.update();
  },

  expand(ms) {
    this.expandUntil = Date.now() + ms;
    setTimeout(() => this.update(), ms + 50);
    this.update();
  },

  // 同じタイミングの更新はまとめて1回描く（裏のタブでも動くよう requestAnimationFrame は使わない）
  update() {
    if (this.queued) return;
    this.queued = true;
    setTimeout(() => { this.queued = false; this.render(); }, 0);
  },

  bar() {
    const isCam = this.role === 'send';
    const idHint = this.id ? '2台の合言葉ID（' + this.id + '）が同じか確かめてください。' : '';
    const now = Date.now();
    if (this.insecure) {
      return { tone: 'bad', icon: '■', title: 'https:// で開き直してください', sub: 'このページはHTTPSでないと、カメラと暗号化を使えません' };
    }
    if (this.noLan) {
      return { tone: 'bad', icon: '■', title: 'このWi-Fiでは使えません', sub: 'LAN内のアドレス（192.168.x.x など）がありません。別のWi-Fiを使ってください' };
    }
    if (this.camError) {
      return { tone: 'bad', icon: '■', title: 'カメラを使えません', sub: '「設定 > Safari > カメラ」を「許可」にして、ページを開き直してください（' + this.camError + '）' };
    }
    if (this.kicked) {
      return { tone: 'idle', icon: '○', title: '別の端末がモニターになっています', sub: 'この端末で見るには、中央のボタンを押してください' };
    }
    if (this.phase !== 'connected') {
      if (this.phase === 'disconnected') return { tone: 'warn', icon: '▲', title: '接続が途切れています', sub: '自動で繋ぎ直します。続くときは、カメラの画面が開いたままか確かめてください' };
      if (now - this.skewAt < SHOW_WARNING_MS) return { tone: 'warn', icon: '▲', title: '端末の時刻がずれています', sub: '「設定 > 一般 > 日付と時刻」で「自動設定」をオンにしてください' };
      if (now - this.otherCamAt < SHOW_WARNING_MS) return { tone: 'warn', icon: '▲', title: '別のカメラが同じ合言葉で動いています', sub: '使わない方のカメラで、ページを閉じてください' };
      if (this.phase === 'connecting') return { tone: 'busy', icon: '○', title: '接続しています…', sub: '' };
      if (this.netUp === 0) {
        if (Date.now() - this.startedAt > NO_NET_AFTER_MS) {
          return { tone: 'warn', icon: '▲', title: 'ネットに接続できません', sub: '接続の準備にだけインターネットを使います。Wi-Fiがインターネットにつながっているか確かめてください' };
        }
        return { tone: 'busy', icon: '○', title: '準備しています…', sub: '' };
      }
      return isCam
        ? { tone: 'idle', icon: '○', title: 'モニターを待っています', sub: 'モニターにする端末でQRコードを読み取ってください。' + idHint }
        : { tone: 'idle', icon: '○', title: 'カメラを探しています', sub: 'カメラにする端末でQRコードを読み取ってください。' + idHint };
    }
    const j = judge();
    if (j.level === 2) {
      const r = j.reasons[0];
      const t = BAD_TEXT[r.key] || { title: r.text, action: '' };
      return { tone: 'bad', icon: '■', title: t.title, sub: t.action };
    }
    if (now - this.otherCamAt < SHOW_WARNING_MS) {
      return { tone: 'warn', icon: '▲', title: '別のカメラが同じ合言葉で動いています', sub: '使わない方のカメラで、ページを閉じてください' };
    }
    if (j.level === 1) {
      const onlyNoLat = j.reasons.length === 1 && j.reasons[0].key === 'nolat';
      return { tone: 'warn', icon: '▲', title: onlyNoLat ? '遅延を読み取れません' : '映像が不安定です', sub: onlyNoLat ? 'テスト映像が届くまで数秒待ってください' : j.reasons.map((r) => r.text).join('、') };
    }
    const fps = shared.recv && shared.recv.fps;
    return { tone: 'ok', icon: '●', title: isCam ? '送信中' : '受信中', sub: '問題ありません' + (fps != null ? '・' + fps + 'fps' : '') };
  },

  action() {
    if (this.kicked) return { label: 'この端末をモニターにする', note: '' };
    if (keepAwake.needsTap) return { label: '画面が消えないようにする', note: 'この端末では、最初に一度押す必要があります' };
    if (this.needsPlay) return { label: '映像を再生する', note: '' };
    return null;
  },

  render() {
    const b = this.bar();
    const now = Date.now();
    const isCam = this.role === 'send';
    const connected = this.phase === 'connected';
    // 正常が5秒続いたら静かな表示にする。注意や異常から戻ったときも、そこから数え直す
    if (connected && b.tone === 'ok') {
      if (!this.okSince) {
        this.okSince = now;
        setTimeout(() => this.update(), EXPAND_MS + 50);
      }
    } else {
      this.okSince = 0;
    }
    const okLong = !!this.okSince && now - this.okSince >= EXPAND_MS;
    const calm = connected && b.tone === 'ok' && okLong && !shared.test && !this.detailsOpen && now >= this.expandUntil;
    const camIdle = isCam && calm && !this.previewOn;
    const compact = !isCam && calm;

    const bar = $('bar');
    bar.className = 'tone-' + b.tone + (compact ? ' compact' : '') + (camIdle ? ' dim' : '');
    setText('bar-role', isCam ? 'カメラ' : 'モニター');
    setText('bar-icon', b.icon);
    setText('bar-title', b.title);
    setText('bar-sub', b.sub);

    $('testband').classList.toggle('hidden', !shared.test);
    $('idle').classList.toggle('hidden', !camIdle);
    $('bottombar').classList.toggle('dim', camIdle);

    // テスト結果
    $('testcard').classList.toggle('hidden', !shared.test || !connected);
    if (shared.test) {
      const rx = shared.recv;
      const lat = rx && rx.latency != null ? rx.latency : null;
      setText('tc-value', lat != null ? lat + ' ms' : '計測中…');
      setText('tc-verdict', lat == null ? '' : (lat < LIMIT.latencyMs ? '合格' : '不合格') + '（基準 1秒未満）');
      $('tc-verdict').className = lat == null ? '' : lat < LIMIT.latencyMs ? 'pass' : 'fail';
      if (isCam) setText('tc-note', 'モニターで計測した値です');
    }

    // 中央のボタン
    const a = this.action();
    $('action').classList.toggle('hidden', !a);
    if (a) {
      setText('action-btn', a.label);
      setText('action-note', a.note);
    }

    // 下のボタン
    const t = $('btn-test');
    t.disabled = !this.testReady;
    setText('btn-test', shared.test ? 'テスト終了' : 'テスト');
    t.classList.toggle('on', shared.test);
    $('btn-details').setAttribute('aria-pressed', this.detailsOpen ? 'true' : 'false');
    setText('bar-id-val', this.id);

    // 詳細
    $('details').classList.toggle('hidden', !this.detailsOpen);
    if (this.detailsOpen) setText('details', this.detailsText());
  },

  detailsText() {
    const rx = shared.recv;
    const tx = shared.send;
    const lines = [];
    const d = this.details;
    lines.push('役割：' + (this.role === 'send' ? 'カメラ（送信側）' : 'モニター（受信側）') + (DEV ? '・開発用ダミー映像' : ''));
    if (d.signal) lines.push(d.signal);
    if (d.peer) lines.push('WebRTC：' + d.peer);
    if (d.cam) lines.push(d.cam);
    if (d.limit) lines.push(d.limit);
    lines.push('送信：' + fmtVideo(tx));
    lines.push('受信：' + fmtVideo(rx));
    if (rx && rx.offset != null) lines.push('時計の差：' + (rx.offset >= 0 ? '+' : '') + rx.offset + ' ms・往復：' + rx.rtt + ' ms');
    const route = (rx && rx.route) || (tx && tx.route);
    if (route) lines.push('経路：' + route);
    const j = judge();
    lines.push('判定：' + ['正常', '注意', '異常'][j.level] + (j.reasons.length ? '（' + j.reasons.map((r) => r.text).join('、') + '）' : ''));
    if (d.awake) lines.push(d.awake);
    if (d.rotate) lines.push(d.rotate);
    return lines.join('\n');
  },
};

// 開始できたら true を返す。HTTPSでないページではカメラと暗号化を使えないので止める
function startStage(role, pass) {
  view.role = role;
  document.body.classList.add('running');
  $('stage').classList.remove('hidden');
  if (!canRun(role)) {
    view.insecure = true;
    view.update();
    return false;
  }
  passId(pass).then((id) => { view.id = id; view.update(); });
  setTimeout(() => view.update(), NO_NET_AFTER_MS + 100);
  $('btn-details').addEventListener('click', (e) => {
    e.stopPropagation();
    view.detailsOpen = !view.detailsOpen;
    view.update();
  });
  $('details').addEventListener('click', (e) => e.stopPropagation());
  $('action-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    keepAwake.onTap();
    if (view.onAction) view.onAction();
    view.update();
  });
  // 詳細を開いている間は、1秒ごとに描き直して値を新しくする
  setInterval(() => { if (view.detailsOpen) view.update(); }, 1000);
  view.update();
  return true;
}

function canRun(role) {
  if (!window.isSecureContext || !window.crypto || !crypto.subtle) return false;
  if (role === 'send' && !(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) return false;
  return true;
}

// 時刻のずれで捨てたメッセージがあったとき（docs/DESIGN.md「シグナリング」）
function onSkew() {
  view.skewAt = Date.now();
  view.update();
  setTimeout(() => view.update(), SHOW_WARNING_MS + 50);
}

// ---------------------------------------------------------------- 消灯防止

// 1. Wake Lock API（iOS 16.4以降）があれば使う
// 2. 無い・失敗したときは、無音の動画をループ再生する（NoSleep.jsと同じ方法）
// 3. 2はユーザー操作が無いと再生できないので、失敗したら中央にボタンを出し、押したときに再生する
const keepAwake = {
  lock: null,
  video: null,
  mode: null,
  needsTap: false,

  hasWakeLock() {
    return !!(navigator.wakeLock && typeof navigator.wakeLock.request === 'function');
  },

  async requestLock() {
    if (!this.hasWakeLock()) return false;
    try {
      const lock = await navigator.wakeLock.request('screen');
      this.lock = lock;
      lock.addEventListener('release', () => { if (this.lock === lock) this.lock = null; });
      this.mode = 'wakelock';
      this.needsTap = false;
      view.detail('awake', '消灯防止：Wake Lock');
      return true;
    } catch (e) {
      return false;
    }
  },

  videoEl() {
    if (!this.video) {
      const v = document.createElement('video');
      v.setAttribute('playsinline', '');
      v.setAttribute('webkit-playsinline', '');
      v.setAttribute('loop', '');
      v.setAttribute('preload', 'auto');
      v.src = 'vendor/nosleep.mp4';
      v.className = 'nosleep';
      document.body.appendChild(v);
      this.video = v;
    }
    return this.video;
  },

  playVideo() {
    let p;
    try {
      p = this.videoEl().play();
    } catch (e) {
      p = Promise.reject(e);
    }
    return Promise.resolve(p).then(() => {
      this.mode = 'video';
      this.needsTap = false;
      view.detail('awake', '消灯防止：無音動画');
      return true;
    }, () => {
      this.needsTap = true;
      view.detail('awake', '消灯防止：ボタンを押すまで無効');
      return false;
    });
  },

  async enable() {
    if (await this.requestLock()) return;
    await this.playVideo();
  },

  // タップの処理の中で同期的に呼ぶ（再生の許可はタップの直後にしか得られないため）。
  // Wake Lock の結果を待つとユーザー操作の扱いを失うので、動画の再生を先に始める
  onTap() {
    if (!this.needsTap) return;
    this.playVideo();
    if (this.hasWakeLock()) this.requestLock();
  },

  refresh() {
    if (document.visibilityState !== 'visible') return;
    if (this.mode === 'wakelock' && !this.lock) this.enable();
    else if (this.mode === 'video' && this.video && this.video.paused) this.playVideo();
  },
};

// ---------------------------------------------------------------- WebRTCの共通処理

// LAN内のアドレスだけを候補として残す（docs/DESIGN.md「映像をLAN内に限る仕組み」）
function isLanAddress(addr) {
  const a = String(addr).toLowerCase();
  if (/\.local$/.test(a)) return true;
  const v4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(a);
  if (v4) {
    const x = +v4[1], y = +v4[2];
    return x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 169 && y === 254);
  }
  if (a.indexOf(':') >= 0) return /^f[cd]/.test(a) || /^fe[89ab]/.test(a);
  return false;
}

function filterSdp(sdp) {
  const lines = sdp.split(/\r?\n/).filter((line) => {
    if (line.indexOf('a=candidate:') !== 0) return true;
    const parts = line.split(' ');
    return parts.length > 4 && isLanAddress(parts[4]);
  });
  let out = lines.join('\r\n');
  if (!/\r\n$/.test(out)) out += '\r\n';
  return out;
}

// SDPに残っている候補の数。0なら、このWi-FiにはLAN内のアドレスが無い
function countCandidates(sdp) {
  return sdp.split(/\r?\n/).filter((line) => line.indexOf('a=candidate:') === 0).length;
}

function waitGathering(pc, ms) {
  return new Promise((resolve) => {
    if (pc.iceGatheringState === 'complete') { resolve(); return; }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      pc.removeEventListener('icegatheringstatechange', check);
      pc.removeEventListener('icecandidate', onCand);
      resolve();
    };
    const check = () => { if (pc.iceGatheringState === 'complete') finish(); };
    const onCand = (e) => { if (!e.candidate) finish(); };
    const timer = setTimeout(finish, ms);
    pc.addEventListener('icegatheringstatechange', check);
    pc.addEventListener('icecandidate', onCand);
  });
}

// H.264を先頭にする（iPad mini 4はH.264をハードウェアでデコードできる）
function preferH264(transceiver) {
  try {
    if (!transceiver || typeof transceiver.setCodecPreferences !== 'function') return;
    if (!window.RTCRtpReceiver || typeof RTCRtpReceiver.getCapabilities !== 'function') return;
    const caps = RTCRtpReceiver.getCapabilities('video');
    if (!caps || !caps.codecs) return;
    const isH264 = (c) => /h264/i.test(c.mimeType);
    const h264 = caps.codecs.filter(isH264);
    if (!h264.length) return;
    transceiver.setCodecPreferences(h264.concat(caps.codecs.filter((c) => !isH264(c))));
  } catch (e) {
    // 使えない端末では、ブラウザの既定の順番のまま使う
  }
}

async function limitSender(sender) {
  if (!sender || typeof sender.getParameters !== 'function') return 'なし';
  try {
    const p = sender.getParameters();
    if (!p.encodings || !p.encodings.length) p.encodings = [{}];
    p.encodings[0].maxBitrate = QUALITY.maxBitrate;
    p.encodings[0].maxFramerate = QUALITY.fps;
    try {
      await sender.setParameters(p);
      return 'ビットレートとフレームレート';
    } catch (e) {
      const p2 = sender.getParameters();
      if (!p2.encodings || !p2.encodings.length) p2.encodings = [{}];
      p2.encodings[0].maxBitrate = QUALITY.maxBitrate;
      await sender.setParameters(p2);
      return 'ビットレートのみ';
    }
  } catch (e) {
    return 'なし';
  }
}

// 接続後の制御用DataChannel。両側で同じ id を指定するので、SDPの交換は1往復のまま
function openControl(pc, onMessage, onOpenChange) {
  const dc = pc.createDataChannel('ctl', { negotiated: true, id: 0 });
  dc.addEventListener('open', () => onOpenChange(true));
  dc.addEventListener('close', () => onOpenChange(false));
  dc.addEventListener('message', (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch (x) { return; }
    onMessage(m);
  });
  return {
    isOpen: () => dc.readyState === 'open',
    send(obj) {
      if (dc.readyState !== 'open') return;
      try { dc.send(JSON.stringify(obj)); } catch (e) { /* 閉じかけのときは送らない */ }
    },
  };
}

function describeCandidate(c) {
  if (!c) return '?';
  // ブラウザがアドレスを隠しているときは、候補の種類（host など）だけを出す
  const addr = c.address || c.ip;
  if (!addr) return c.candidateType || '?';
  return c.candidateType && c.candidateType !== 'host' ? addr + '(' + c.candidateType + ')' : addr;
}

// 解像度・フレームレート・ビットレート・損失・経路を読む。prev は前回の戻り値
async function readStats(pc, type, prev) {
  const report = await pc.getStats();
  const byId = {};
  let rtp = null, selectedId = null, pair = null;
  report.forEach((s) => {
    byId[s.id] = s;
    if (s.type === type && (s.kind === 'video' || s.mediaType === 'video')) rtp = s;
    if (s.type === 'transport' && s.selectedCandidatePairId) selectedId = s.selectedCandidatePairId;
  });
  if (selectedId) pair = byId[selectedId];
  if (!pair) {
    report.forEach((s) => {
      if (!pair && s.type === 'candidate-pair' && s.state === 'succeeded' && (s.nominated || s.selected)) pair = s;
    });
  }
  const out = { raw: {} };
  if (rtp) {
    const sending = type === 'outbound-rtp';
    const raw = {
      ts: rtp.timestamp,
      bytes: sending ? rtp.bytesSent : rtp.bytesReceived,
      frames: sending ? rtp.framesEncoded : rtp.framesDecoded,
      lost: rtp.packetsLost,
      pkts: rtp.packetsReceived,
    };
    out.raw = raw;
    out.w = rtp.frameWidth || null;
    out.h = rtp.frameHeight || null;
    let fps = rtp.framesPerSecond != null ? rtp.framesPerSecond : null;
    const p = prev && prev.raw;
    if (p && p.ts && raw.ts > p.ts) {
      const dt = raw.ts - p.ts;
      if (raw.bytes != null && p.bytes != null) out.kbps = Math.round(((raw.bytes - p.bytes) * 8) / dt);
      if (fps == null && raw.frames != null && p.frames != null) fps = ((raw.frames - p.frames) * 1000) / dt;
      if (!sending && raw.lost != null && p.lost != null && raw.pkts != null && p.pkts != null) {
        const dl = Math.max(0, raw.lost - p.lost), dr = Math.max(0, raw.pkts - p.pkts);
        out.lossPct = dl + dr > 0 ? Math.round((dl * 1000) / (dl + dr)) / 10 : 0;
      }
    }
    out.fps = fps != null ? Math.round(fps) : null;
  }
  if (pair) {
    const l = byId[pair.localCandidateId], r = byId[pair.remoteCandidateId];
    out.route = describeCandidate(l) + ' ⇄ ' + describeCandidate(r);
    // 候補の種類が host・prflx で、アドレスが分かるときは LAN 内のアドレスであること
    const ok = (c) => {
      if (!c) return true;
      if (c.candidateType && c.candidateType !== 'host' && c.candidateType !== 'prflx') return false;
      const addr = c.address || c.ip;
      return !addr || isLanAddress(addr);
    };
    out.lanOk = ok(l) && ok(r);
  }
  return out;
}

// ---------------------------------------------------------------- テスト映像と遅延の読み取り

// テスト映像の下端に、先頭の白・Date.now() の下位24ビット・末尾の黒を、ブロックで描く。
// 受信側はこの帯を読み取り、送信側の時刻を知る
const TIME_BITS = 24;
const TIME_MOD = 1 << TIME_BITS;
const BAR = { x: 32, y: 300, cell: 22, h: 40, w: 640, hgt: 360 };

function clockText(d) {
  const p = (n, w) => String(n).padStart(w, '0');
  return p(d.getHours(), 2) + ':' + p(d.getMinutes(), 2) + ':' + p(d.getSeconds(), 2) + '.' + p(Math.floor(d.getMilliseconds() / 10), 2);
}

function barCells(v) {
  const cells = [1];
  for (let i = TIME_BITS - 1; i >= 0; i--) cells.push((v >> i) & 1);
  cells.push(0);
  return cells;
}

// draw(g, now) で描くキャンバスの映像。start/stop で描画を止められる
function canvasSource(draw) {
  const c = document.createElement('canvas');
  c.width = BAR.w;
  c.height = BAR.hgt;
  const g = c.getContext('2d');
  let timer = null;
  const tick = () => draw(g, Date.now());
  tick();
  const stream = c.captureStream(QUALITY.fps);
  return {
    stream: stream,
    track: stream.getVideoTracks()[0],
    start() { if (!timer) { tick(); timer = setInterval(tick, 1000 / QUALITY.fps); } },
    stop() { clearInterval(timer); timer = null; },
  };
}

function drawTestFrame(g, now) {
  g.fillStyle = '#123';
  g.fillRect(0, 0, BAR.w, BAR.hgt);
  g.fillStyle = '#fff';
  g.font = '36px sans-serif';
  g.fillText('LAN Cam テスト映像', 32, 60);
  g.font = '64px ui-monospace, Menlo, monospace';
  g.fillText(clockText(new Date(now)), 32, 150);
  g.fillRect((now / 4) % BAR.w, 200, 40, 40);
  barCells(now % TIME_MOD).forEach((bit, i) => {
    g.fillStyle = bit ? '#fff' : '#000';
    g.fillRect(BAR.x + i * BAR.cell, BAR.y, BAR.cell, BAR.h);
  });
}

function drawDummyCamera(g, now) {
  g.fillStyle = '#444';
  g.fillRect(0, 0, BAR.w, BAR.hgt);
  g.fillStyle = '#ddd';
  g.font = '36px sans-serif';
  g.fillText('ダミーカメラ（?test）', 32, 80);
  g.fillText(new Date(now).toLocaleTimeString(), 32, 140);
}

// 映像の帯から送信側の時刻（下位24ビット）を読む。読めなければ null
function makeBarReader(video) {
  const canvas = document.createElement('canvas');
  const g = canvas.getContext('2d');
  return function read() {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return null;
    if (canvas.width !== vw || canvas.height !== vh) { canvas.width = vw; canvas.height = vh; }
    g.drawImage(video, 0, 0, vw, vh);
    const sx = vw / BAR.w, sy = vh / BAR.hgt;
    const row = g.getImageData(0, Math.floor((BAR.y + BAR.h / 2) * sy), vw, 1).data;
    const bits = [];
    for (let i = 0; i < TIME_BITS + 2; i++) {
      const o = Math.floor((BAR.x + (i + 0.5) * BAR.cell) * sx) * 4;
      const luma = 0.299 * row[o] + 0.587 * row[o + 1] + 0.114 * row[o + 2];
      if (luma > 170) bits.push(1);
      else if (luma < 85) bits.push(0);
      else return null; // 白とも黒とも言えない＝テスト映像ではない
    }
    if (bits[0] !== 1 || bits[TIME_BITS + 1] !== 0) return null;
    let v = 0;
    for (let i = 1; i <= TIME_BITS; i++) v = v * 2 + bits[i];
    return v;
  };
}

// ---------------------------------------------------------------- カメラ

async function getCamera() {
  if (DEV) {
    const dummy = canvasSource(drawDummyCamera);
    dummy.start();
    return dummy.stream;
  }
  const base = {
    facingMode: { ideal: 'environment' },
    width: { ideal: QUALITY.width },
    height: { ideal: QUALITY.height },
  };
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: Object.assign({}, base, { frameRate: { ideal: QUALITY.fps, max: QUALITY.fps } }),
    });
  } catch (e) {
    if (e && (e.name === 'NotAllowedError' || e.name === 'SecurityError')) throw e;
    // frameRate の max を受け付けないカメラでは、max を外して取り直す
    return navigator.mediaDevices.getUserMedia({
      audio: false,
      video: Object.assign({}, base, { frameRate: { ideal: QUALITY.fps } }),
    });
  }
}

// ---------------------------------------------------------------- カメラ（送信側）

async function runSender(pass) {
  if (!startStage('send', pass)) return;
  $('remote').classList.add('hidden');
  const preview = $('preview');

  let stream = null;
  let track = null;
  let pc = null;
  let ctl = null;
  let rtpSender = null;
  let viewer = null;
  let sid = null;
  let pcBorn = 0;
  let previewTimer = null;
  let statsPrev = null;
  let testSrc = null;
  let reopening = null;   // カメラを取り直している途中の Promise（重ねて取り直さないため）
  let switchToken = null; // 別の受信側への切り替えを待っている間の印
  let offerTimer = null;

  function isConnected() {
    return !!pc && pc.connectionState === 'connected';
  }

  // プレビューを止めるときは srcObject も外し、描画の負荷をなくす
  function setPreview(on, hideAfterMs) {
    clearTimeout(previewTimer);
    view.previewOn = on;
    if (on) {
      preview.srcObject = shared.test && testSrc ? testSrc.stream : stream;
      preview.classList.remove('hidden');
      const p = preview.play();
      if (p && p.catch) p.catch(() => {});
      if (hideAfterMs) previewTimer = setTimeout(() => setPreview(false), hideAfterMs);
    } else {
      preview.srcObject = null;
      preview.classList.add('hidden');
    }
    view.update();
  }

  // プレビューを出しているときに、映る映像（カメラかテスト映像か）だけを差し替える。黒画面に戻すタイマーは変えない
  function refreshPreviewSource() {
    if (!view.previewOn) return;
    preview.srcObject = shared.test && testSrc ? testSrc.stream : stream;
    const p = preview.play();
    if (p && p.catch) p.catch(() => {});
  }

  function describeTrack() {
    try {
      const s = track.getSettings();
      view.detail('cam', 'カメラ：' + (s.width || '?') + '×' + (s.height || '?') + '・' + (s.frameRate ? Math.round(s.frameRate) : '?') + 'fps');
    } catch (e) {
      view.detail('cam', 'カメラ：取得済み');
    }
  }

  async function openCamera() {
    const next = await getCamera();
    if (stream && stream !== next) stream.getTracks().forEach((t) => t.stop());
    stream = next;
    track = stream.getVideoTracks()[0];
    track.addEventListener('ended', () => {
      if (document.visibilityState === 'visible') setTimeout(reopenCamera, 1000);
    });
    view.camError = null;
    describeTrack();
    view.update();
  }

  // 画面が裏に回るなどでカメラが止まったときに、取り直して差し替える。取り直しは重ねない
  function reopenCamera() {
    if (track && track.readyState === 'live') return Promise.resolve();
    if (reopening) return reopening;
    reopening = (async () => {
      try {
        await openCamera();
        if (rtpSender && !shared.test) await rtpSender.replaceTrack(track);
        refreshPreviewSource();
      } catch (e) {
        view.camError = (e && e.name) || 'エラー';
        view.update();
      } finally {
        reopening = null;
      }
    })();
    return reopening;
  }

  // テストの開始・終了。fromPeer が true なら相手から届いた指示なので送り返さない
  async function setTest(on, fromPeer) {
    shared.test = on;
    if (!fromPeer && ctl) ctl.send({ t: 'test', on: on });
    if (on) {
      if (!testSrc) testSrc = canvasSource(drawTestFrame);
      testSrc.start();
      if (rtpSender) await rtpSender.replaceTrack(testSrc.track).catch(() => {});
      view.detail('cam', 'テスト映像を送信中（カメラの映像は送っていません）');
    } else {
      if (rtpSender) await rtpSender.replaceTrack(track).catch(() => {});
      if (testSrc) testSrc.stop();
      describeTrack();
    }
    refreshPreviewSource();
    view.update();
  }

  try {
    await openCamera();
  } catch (e) {
    view.camError = (e && e.name) || 'エラー';
    view.update();
    return;
  }
  setPreview(true);
  keepAwake.enable();

  let lastUp = 0;
  const signal = new Signal(pass, onSignal, (up, total) => {
    view.netUp = up;
    view.detail('signal', 'シグナリング：' + up + '/' + total);
    if (up > lastUp) signal.send({ t: 'ready' }).catch(() => {});
    lastUp = up;
  }, onSkew);

  function onSignal(m) {
    if (m.t === 'hello') {
      onHello(m.from);
    } else if (m.t === 'ready' || m.t === 'offer') {
      // 自分以外のカメラが同じ合言葉で動いている（自分が送ったものは Signal が捨てている）
      view.otherCamAt = Date.now();
      view.update();
      setTimeout(() => view.update(), SHOW_WARNING_MS + 50);
    } else if (m.t === 'answer' && m.to === signal.me && m.sid === sid && m.from === viewer && pc) {
      const p = pc;
      p.setRemoteDescription({ type: 'answer', sdp: filterSdp(m.sdp) }).catch((e) => {
        if (p === pc) view.detail('peer', '応答を処理できません：' + e.message);
      });
    }
  }

  function onControl(m) {
    if (m.t === 'ping') {
      ctl.send({ t: 'pong', t0: m.t0, ts: Date.now() });
    } else if (m.t === 'test') {
      if (!!m.on !== shared.test) setTest(!!m.on, true);
    } else if (m.t === 'stats' && m.side === 'recv') {
      shared.recv = m.data;
      view.update();
    }
  }

  // 受信側の closePc と違い、テストの状態は残す。次に繋がった受信側へ、送信側が今の状態を伝えるため
  function closePc() {
    clearTimeout(offerTimer);
    if (pc) {
      try { pc.close(); } catch (e) { /* 何もしない */ }
    }
    pc = null;
    ctl = null;
    rtpSender = null;
    statsPrev = null;
    shared.send = null;
    shared.recv = null;
    view.testReady = false;
    view.phase = 'waiting';
    view.update();
  }

  function onHello(from) {
    // 同じ受信側からの hello は、接続を作ってから10秒以内なら無視する
    if (from === viewer && pc && Date.now() - pcBorn < 10000 && pc.connectionState !== 'failed') return;
    const old = viewer;
    viewer = from;
    if (old && old !== from) {
      // 前の受信側に bye を送る。DataChannel の方がLAN内で先に届くので、切断より先に着く
      if (ctl) ctl.send({ t: 'bye' });
      signal.send({ t: 'bye', to: old }).catch(() => {});
    }
    if (old && old !== from && pc) {
      const token = {};
      switchToken = token;
      setTimeout(() => { if (switchToken === token) { switchToken = null; makeOffer(); } }, SWITCH_DELAY_MS);
      return;
    }
    if (switchToken) return; // 切り替えの待ち時間が終われば、今の viewer に offer を送る
    makeOffer();
  }

  async function makeOffer() {
    closePc();
    const mySid = randomId(6);
    sid = mySid;
    pcBorn = Date.now();
    const p = new RTCPeerConnection({ iceServers: [] });
    pc = p;
    view.phase = 'connecting';
    view.update();
    const sendTrack = shared.test && testSrc ? testSrc.track : track;
    rtpSender = p.addTrack(sendTrack, stream);
    p.getTransceivers().forEach((tr) => {
      if (tr.sender === rtpSender) {
        try { tr.direction = 'sendonly'; } catch (e) { /* 既定の sendrecv のまま使う */ }
        preferH264(tr);
      }
    });
    const c = openControl(p, onControl, (open) => {
      if (p !== pc) return;
      view.testReady = open;
      view.update();
      // 接続し直したときは、送信側が今のテストの状態を伝える
      if (open) c.send({ t: 'test', on: shared.test || DEV });
      if (open && DEV && !shared.test) setTest(true, true);
    });
    ctl = c;
    p.addEventListener('connectionstatechange', () => { if (p === pc) onPcState(p); });
    view.detail('peer', 'モニターが見つかりました。接続を準備しています');
    try {
      // 途中で次の接続が始まったら（p !== pc）、古い接続の処理は結果を出さずに終える
      const offer = await p.createOffer();
      if (p !== pc) return;
      await p.setLocalDescription(offer);
      if (p !== pc) return;
      await waitGathering(p, 3000);
      if (p !== pc) return;
      const sdp = filterSdp(p.localDescription.sdp);
      view.noLan = countCandidates(sdp) === 0;
      if (view.noLan) {
        view.detail('peer', 'LAN内のアドレスの候補がありません');
        closePc();
        return;
      }
      await signal.send({ t: 'offer', to: viewer, sid: mySid, sdp: sdp });
      if (p !== pc) return;
      // 応答が無い、または繋がらないときは待機に戻る
      offerTimer = setTimeout(() => {
        if (p === pc && p.connectionState !== 'connected') {
          view.detail('peer', '接続できませんでした。待機に戻ります');
          closePc();
          setPreview(true);
        }
      }, OFFER_TIMEOUT_MS);
    } catch (e) {
      if (p === pc) view.detail('peer', '接続を準備できません：' + e.message);
    }
  }

  async function onPcState(p) {
    const s = p.connectionState;
    view.detail('peer', s);
    if (s === 'connected') {
      clearTimeout(offerTimer);
      view.phase = 'connected';
      view.expand(PREVIEW_MS);
      setPreview(true, PREVIEW_MS);
      const limited = await limitSender(rtpSender);
      view.detail('limit', '送信の上限設定：' + limited);
    } else if (s === 'disconnected') {
      view.phase = 'disconnected';
    } else if (s === 'failed' || s === 'closed') {
      shared.recv = null;
      view.phase = 'waiting';
      view.testReady = false;
      setPreview(true);
    } else {
      view.phase = 'connecting';
    }
    view.update();
  }

  $('btn-test').addEventListener('click', (e) => {
    e.stopPropagation();
    keepAwake.onTap();
    if (ctl && ctl.isOpen()) setTest(!shared.test, false);
  });

  // 画面のどこかをタップ：プレビューと状態バーを15秒出す。出ているときは黒画面に戻す
  $('stage').addEventListener('click', () => {
    keepAwake.onTap();
    if (!isConnected()) return;
    if (view.previewOn) {
      setPreview(false);
      view.expandUntil = 0;
      view.update();
    } else {
      setPreview(true, PREVIEW_MS);
      view.expand(PREVIEW_MS);
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    signal.kick();
    keepAwake.refresh();
    reopenCamera();
  });

  setInterval(async () => {
    if (!isConnected()) return;
    try {
      const p = pc;
      const r = await readStats(p, 'outbound-rtp', statsPrev);
      if (p !== pc) return;
      if (r.lanOk === false) {
        // LANの外を通る経路で繋がった。映像を送らないよう、すぐ切断する
        view.detail('peer', 'LANの外を通る経路だったので切断しました：' + r.route);
        closePc();
        setPreview(true);
        return;
      }
      statsPrev = r;
      shared.send = { w: r.w, h: r.h, fps: r.fps, kbps: r.kbps, route: r.route, lanOk: r.lanOk };
      if (ctl) ctl.send({ t: 'stats', side: 'send', data: shared.send });
      view.update();
    } catch (e) { /* 次の回に読み直す */ }
  }, 1000);

  if (DEV) window.lancamDebug = { pc: () => pc, signal: signal, shared: shared, view: view };

  await signal.start();
}

// ---------------------------------------------------------------- モニター（受信側）

// 映像の表示だけを時計回りに90°ずつ回す。カメラの端末の向きのロックに関わらず、モニター側で向きを直すため。
// 送る映像は回さないので、カメラの負荷もテストの遅延の読み取りも変わらない（docs/DESIGN.md「画面下のボタン」）
const ROTATE_KEY = 'lancam-rotate';

function setupRotation(video) {
  const btn = $('btn-rotate');
  const stage = $('stage');
  let deg = 0;
  try { deg = Number(localStorage.getItem(ROTATE_KEY)) || 0; } catch (e) { /* 保存できない端末では0°から */ }
  if ([0, 90, 180, 270].indexOf(deg) < 0) deg = 0;

  function apply() {
    video.classList.remove('rot-90', 'rot-180', 'rot-270');
    if (deg) video.classList.add('rot-' + deg);
    // 90°と270°では、幅と高さを入れ替えて画面いっぱいに収める
    const sideways = deg === 90 || deg === 270;
    video.style.width = sideways ? stage.clientHeight + 'px' : '';
    video.style.height = sideways ? stage.clientWidth + 'px' : '';
    setText('btn-rotate', '回転 ' + deg + '°');
    view.detail('rotate', '映像の回転：' + deg + '°（この端末に保存）');
  }

  btn.classList.remove('hidden');
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    keepAwake.onTap();
    deg = (deg + 90) % 360;
    try { localStorage.setItem(ROTATE_KEY, String(deg)); } catch (x) { /* 保存できなくても表示は回す */ }
    apply();
    view.update();
  });
  window.addEventListener('resize', apply);
  window.addEventListener('orientationchange', () => setTimeout(apply, 300));
  apply();
}

async function runReceiver(pass) {
  if (!startStage('recv', pass)) return;
  $('preview').classList.add('hidden');
  const video = $('remote');
  video.muted = true;

  let pc = null;
  let ctl = null;
  let senderId = null;
  let answeredAt = 0;
  let lastHello = 0;
  let discTimer = null;
  let statsPrev = null;
  let stallSec = 0;
  let clockSamples = []; // ping の結果：{ rtt, offset }
  let latSamples = [];
  let clockTimer = null;
  let lastBarAt = 0;      // 映像の帯を最後に読めた時刻
  let helloHoldUntil = 0; // 切断された直後は、bye が届くのを待つため hello を送らない
  let retryTimer = null;
  const readBar = makeBarReader(video);

  keepAwake.enable();
  setupRotation(video);

  const signal = new Signal(pass, onSignal, (up, total) => {
    view.netUp = up;
    view.detail('signal', 'シグナリング：' + up + '/' + total);
    if (up > 0) sayHello(false);
  }, onSkew);

  view.onAction = () => {
    if (view.kicked) {
      view.kicked = false;
      sayHello(true);
    }
    playVideo();
  };

  function connected() {
    return view.phase === 'connected';
  }

  function playVideo() {
    if (!video.srcObject) return;
    const pr = video.play();
    if (pr && pr.then) {
      pr.then(() => { view.needsPlay = false; view.update(); }, () => { view.needsPlay = true; view.update(); });
    }
  }

  function myStats() {
    if (!shared.recv) shared.recv = {};
    return shared.recv;
  }

  function bestClock() {
    if (!clockSamples.length) return null;
    return clockSamples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
  }

  function closePc() {
    clearTimeout(discTimer);
    if (pc) {
      try { pc.close(); } catch (e) { /* 何もしない */ }
    }
    pc = null;
    ctl = null;
    statsPrev = null;
    stallSec = 0;
    clockSamples = [];
    latSamples = [];
    shared.send = null;
    shared.recv = null;
    setTest(false, true);
    view.testReady = false;
    view.phase = 'waiting';
    view.update();
  }

  function sayHello(force) {
    if (view.kicked || connected()) return;
    // 途切れている間は hello を送らず、ICE が自分で戻るのを待つ（8秒たてば discTimer が送る）
    if (pc && view.phase === 'disconnected') return;
    if (Date.now() < helloHoldUntil) return;
    if (!force && pc && Date.now() - answeredAt < 10000 && pc.connectionState !== 'failed') return;
    if (Date.now() - lastHello < 1000) return;
    if (signal.upCount() === 0) return;
    lastHello = Date.now();
    signal.send({ t: 'hello' }).catch(() => {});
  }

  function onSignal(m) {
    if (m.t === 'ready') {
      // 繋がっている間は、どのカメラの ready も無視する（同じ合言葉のカメラが2台あっても奪い合わないため）
      if (connected()) return;
      if (pc && m.from !== senderId) closePc(); // 送信側が開き直された
      sayHello(true);
    } else if (m.t === 'offer' && m.to === signal.me) {
      handleOffer(m);
    } else if (m.t === 'bye' && m.to === signal.me) {
      onBye();
    }
  }

  // 別の端末がモニターになった。自動では繋ぎ直さない
  function onBye() {
    clearTimeout(retryTimer);
    closePc();
    view.kicked = true;
    video.srcObject = null;
    view.update();
  }

  // テストの開始・終了。fromPeer が true なら相手から届いた指示なので送り返さない
  function setTest(on, fromPeer) {
    shared.test = on;
    if (!fromPeer && ctl) ctl.send({ t: 'test', on: on });
    latSamples = [];
    if (shared.recv) shared.recv.latency = null;
    clearInterval(clockTimer);
    clockTimer = null;
    if (on) {
      // 端末の時刻を10ms単位で表示する
      clockTimer = setInterval(() => { $('tc-note').textContent = 'この端末の時刻 ' + clockText(new Date()); }, 40);
      lastBarAt = Date.now();
    } else {
      $('tc-note').textContent = '';
    }
    view.update();
  }

  function onControl(m) {
    if (m.t === 'pong') {
      const t1 = Date.now();
      const rtt = t1 - m.t0;
      clockSamples.push({ rtt: rtt, offset: m.ts - (m.t0 + t1) / 2 });
      if (clockSamples.length > 10) clockSamples.shift();
    } else if (m.t === 'test') {
      if (!!m.on !== shared.test) setTest(!!m.on, true);
    } else if (m.t === 'stats' && m.side === 'send') {
      shared.send = m.data;
      view.update();
    } else if (m.t === 'bye') {
      onBye();
    }
  }

  async function handleOffer(m) {
    closePc();
    view.kicked = false;
    senderId = m.from;
    answeredAt = Date.now();
    const p = new RTCPeerConnection({ iceServers: [] });
    pc = p;
    view.phase = 'connecting';
    view.update();
    ctl = openControl(p, onControl, (open) => {
      if (p !== pc) return;
      view.testReady = open;
      view.update();
    });
    p.addEventListener('track', (e) => {
      if (p !== pc) return;
      const s = (e.streams && e.streams[0]) || new MediaStream([e.track]);
      if (video.srcObject !== s) video.srcObject = s;
      playVideo();
    });
    p.addEventListener('connectionstatechange', () => { if (p === pc) onPcState(p); });
    try {
      // 途中で次の接続が始まったら（p !== pc）、古い接続の処理は結果を出さずに終える
      await p.setRemoteDescription({ type: 'offer', sdp: filterSdp(m.sdp) });
      if (p !== pc) return;
      p.getTransceivers().forEach(preferH264);
      const answer = await p.createAnswer();
      if (p !== pc) return;
      await p.setLocalDescription(answer);
      if (p !== pc) return;
      await waitGathering(p, 3000);
      if (p !== pc) return;
      const sdp = filterSdp(p.localDescription.sdp);
      view.noLan = countCandidates(sdp) === 0;
      if (view.noLan) {
        view.detail('peer', 'LAN内のアドレスの候補がありません');
        closePc();
        return;
      }
      await signal.send({ t: 'answer', to: m.from, sid: m.sid, sdp: sdp });
    } catch (e) {
      if (p === pc) view.detail('peer', '接続を準備できません：' + e.message);
    }
  }

  function onPcState(p) {
    const s = p.connectionState;
    view.detail('peer', s);
    if (s === 'connected') {
      clearTimeout(discTimer);
      view.phase = 'connected';
      view.expand(EXPAND_MS);
    } else if (s === 'disconnected') {
      view.phase = 'disconnected';
      clearTimeout(discTimer);
      discTimer = setTimeout(() => {
        if (pc === p && p.connectionState !== 'connected') {
          closePc();
          sayHello(true);
        }
      }, 8000);
    } else if (s === 'failed' || s === 'closed') {
      // 別の端末への切り替えで切られた場合は、少し遅れて bye が届く。それを待ってから hello を送る
      closePc();
      helloHoldUntil = Date.now() + RETRY_AFTER_CLOSE_MS;
      clearTimeout(retryTimer);
      retryTimer = setTimeout(() => sayHello(true), RETRY_AFTER_CLOSE_MS + 10);
    } else {
      view.phase = 'connecting';
    }
    view.update();
  }

  $('btn-test').addEventListener('click', (e) => {
    e.stopPropagation();
    keepAwake.onTap();
    if (ctl && ctl.isOpen()) setTest(!shared.test, false);
  });

  // 画面のどこかをタップ：状態バーを5秒大きく出す
  $('stage').addEventListener('click', () => {
    keepAwake.onTap();
    if (view.needsPlay) playVideo();
    view.expand(EXPAND_MS);
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    signal.kick();
    keepAwake.refresh();
    if (!connected()) sayHello(true);
  });

  setInterval(sayHello, 3000);

  // 1秒ごと：時計合わせの ping、自分の統計の読み取りと送信
  setInterval(async () => {
    if (!connected() || !pc) return;
    if (ctl) ctl.send({ t: 'ping', t0: Date.now() });
    try {
      const p = pc;
      const r = await readStats(p, 'inbound-rtp', statsPrev);
      if (p !== pc) return;
      statsPrev = r;
      // 映像の統計がまだ無い（映像が一度も届いていない）ときも、届いていないと数える
      const noRtp = r.raw.ts == null;
      stallSec = r.kbps === 0 || noRtp ? stallSec + 1 : 0;
      const st = myStats();
      st.w = r.w; st.h = r.h; st.fps = r.fps; st.kbps = r.kbps;
      st.lossPct = r.lossPct != null ? r.lossPct : null;
      st.stallSec = stallSec;
      st.route = r.route;
      st.lanOk = r.lanOk;
      const best = bestClock();
      st.offset = best ? r10(best.offset) : null;
      st.rtt = best ? r10(best.rtt) : null;
      if (ctl) ctl.send({ t: 'stats', side: 'recv', data: st });
      view.update();
    } catch (e) { /* 次の回に読み直す */ }
  }, 1000);

  // テスト中：0.5秒ごとに映像の帯を読み、遅延を計算する（docs/DESIGN.md「遅延の計算」）
  setInterval(() => {
    if (!shared.test || !connected()) return;
    const now = Date.now();
    // 帯を読めない状態が2秒続いたら、遅延の表示を消して「読み取れません」に戻す
    if (now - lastBarAt > 2000 && latSamples.length) {
      latSamples = [];
      myStats().latency = null;
      view.update();
    }
    let v = null;
    try { v = readBar(); } catch (e) { v = null; }
    if (v == null) return;
    const best = bestClock();
    if (!best) return; // 時計の差をまだ測れていない
    let d = (now + best.offset - v) % TIME_MOD;
    if (d > TIME_MOD / 2) d -= TIME_MOD;
    if (d < -TIME_MOD / 2) d += TIME_MOD;
    if (d < 0 || d > 60000) return; // 読み違い
    lastBarAt = now;
    latSamples.push(d);
    if (latSamples.length > 9) latSamples.shift();
    const sorted = latSamples.slice().sort((a, b) => a - b);
    myStats().latency = r10(sorted[Math.floor(sorted.length / 2)]);
    view.update();
  }, 500);

  if (DEV) window.lancamDebug = { pc: () => pc, signal: signal, shared: shared, view: view };

  await signal.start();
}

// ---------------------------------------------------------------- 開始

const route = parseHash();
if (!route) showSetup();
else if (!route.role) showChoose(route.pass);
else if (route.role === 'send') runSender(route.pass);
else runReceiver(route.pass);
