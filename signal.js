// 合言葉式のシグナリング。
// 公開MQTTブローカー（WebSocket）を複数同時に使い、どれか1つが動いていれば繋がる。
// ブローカーに渡るのは「合言葉のハッシュから作ったトピック名」と「AES-GCMの暗号文」だけで、
// 合言葉そのものとSDPの中身はブローカーからは読めない。
// iOS 15のSafariで動くよう、ES2020までの構文とSafari 11以降のAPIだけを使う。

export const BROKERS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
  'wss://test.mosquitto.org:8081/mqtt',
];

const enc = new TextEncoder();
const dec = new TextDecoder();

export function randomId(bytes) {
  const a = crypto.getRandomValues(new Uint8Array(bytes || 8));
  return Array.prototype.map.call(a, (b) => b.toString(16).padStart(2, '0')).join('');
}

// 合言葉用のランダム文字列（base64url、16バイト = 128ビット）
export function newPassphrase() {
  const a = crypto.getRandomValues(new Uint8Array(16));
  let s = '';
  for (let i = 0; i < a.length; i++) s += String.fromCharCode(a[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function toHex(buf) {
  return Array.prototype.map.call(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
}

async function deriveRoom(pass) {
  const topicHash = await crypto.subtle.digest('SHA-256', enc.encode('lancam-topic-v1:' + pass));
  const base = await crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveKey']);
  const key = await crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: enc.encode('lancam-key-v1'), iterations: 100000, hash: 'SHA-256' },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
  return { topic: 'lancam/v1/' + toHex(topicHash).slice(0, 40), key: key };
}

// ---- MQTT 3.1.1 over WebSocket（QoS 0 の購読と配信だけ） ----

function encodeLength(n) {
  const out = [];
  do {
    let b = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) b |= 0x80;
    out.push(b);
  } while (n > 0);
  return out;
}

function mqttString(s) {
  const b = enc.encode(s);
  return [b.length >> 8, b.length & 0xff].concat(Array.from(b));
}

function packet(type, body) {
  const head = [type].concat(encodeLength(body.length));
  const out = new Uint8Array(head.length + body.length);
  out.set(head, 0);
  out.set(body, head.length);
  return out;
}

class MqttConn {
  constructor(url, topic, onPayload, onChange) {
    this.url = url;
    this.topic = topic;
    this.onPayload = onPayload;
    this.onChange = onChange;
    this.up = false;
    this.closed = false;
    this.retryMs = 2000;
    this.buf = new Uint8Array(0);
    this.open();
  }

  open() {
    if (this.closed) return;
    let ws;
    try {
      ws = new WebSocket(this.url, ['mqtt']);
    } catch (e) {
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => {
      const clientId = 'lc' + randomId(8);
      const body = mqttString('MQTT').concat([4, 0x02, 0, 30], mqttString(clientId));
      ws.send(packet(0x10, body));
    };
    ws.onmessage = (ev) => this.receive(new Uint8Array(ev.data));
    ws.onclose = () => this.lost();
    ws.onerror = () => {
      try { ws.close(); } catch (e) { /* 何もしない */ }
    };
  }

  receive(chunk) {
    const merged = new Uint8Array(this.buf.length + chunk.length);
    merged.set(this.buf, 0);
    merged.set(chunk, this.buf.length);
    this.buf = merged;
    for (;;) {
      if (this.buf.length < 2) return;
      let len = 0, mul = 1, i = 1, b;
      do {
        if (i >= this.buf.length) return;
        b = this.buf[i++];
        len += (b & 0x7f) * mul;
        mul *= 128;
      } while (b & 0x80);
      if (this.buf.length < i + len) return;
      const type = this.buf[0];
      const body = this.buf.subarray(i, i + len);
      this.buf = this.buf.slice(i + len);
      this.handle(type, body);
    }
  }

  handle(type, body) {
    const kind = type & 0xf0;
    if (kind === 0x20) { // CONNACK
      if (body[1] !== 0) { this.ws.close(); return; }
      const sub = [0, 1].concat(mqttString(this.topic), [0]);
      this.ws.send(packet(0x82, sub));
    } else if (kind === 0x90) { // SUBACK
      this.up = true;
      this.retryMs = 2000;
      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => this.sendRaw(new Uint8Array([0xc0, 0])), 20000);
      this.onChange();
    } else if (kind === 0x30) { // PUBLISH
      const qos = (type >> 1) & 3;
      const tlen = (body[0] << 8) | body[1];
      const start = 2 + tlen + (qos > 0 ? 2 : 0);
      this.onPayload(body.slice(start));
    }
  }

  sendRaw(bytes) {
    if (this.ws && this.ws.readyState === 1) this.ws.send(bytes);
  }

  publish(payload) {
    if (!this.up) return;
    const t = mqttString(this.topic);
    const body = new Uint8Array(t.length + payload.length);
    body.set(t, 0);
    body.set(payload, t.length);
    this.sendRaw(packet(0x30, body));
  }

  lost() {
    clearInterval(this.pingTimer);
    const was = this.up;
    this.up = false;
    this.buf = new Uint8Array(0);
    if (was) this.onChange();
    this.scheduleRetry();
  }

  scheduleRetry() {
    if (this.closed) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.open(), this.retryMs);
    this.retryMs = Math.min(this.retryMs * 2, 30000);
  }

  // 画面復帰時などに、待たずにすぐ繋ぎ直す
  kick() {
    if (this.closed || this.up) return;
    if (this.ws && this.ws.readyState <= 1) return;
    this.retryMs = 2000;
    clearTimeout(this.retryTimer);
    this.open();
  }

  close() {
    this.closed = true;
    clearInterval(this.pingTimer);
    clearTimeout(this.retryTimer);
    if (this.ws) try { this.ws.close(); } catch (e) { /* 何もしない */ }
  }
}

// ---- 暗号化したメッセージのやり取り ----

const MAX_AGE_MS = 5 * 60 * 1000;

export class Signal {
  // onMessage(obj): 自分以外から届いた、復号できたメッセージ
  // onStatus(upCount, total): 繋がっているブローカーの数が変わったとき
  constructor(pass, onMessage, onStatus) {
    this.pass = pass;
    this.onMessage = onMessage;
    this.onStatus = onStatus;
    this.me = randomId(8);
    this.seen = new Map();
    this.conns = [];
  }

  async start() {
    const room = await deriveRoom(this.pass);
    this.key = room.key;
    this.conns = BROKERS.map((url) => new MqttConn(
      url,
      room.topic,
      (p) => { this.receive(p); },
      () => this.onStatus(this.upCount(), this.conns.length)
    ));
    this.onStatus(0, this.conns.length);
  }

  upCount() {
    return this.conns.filter((c) => c.up).length;
  }

  kick() {
    this.conns.forEach((c) => c.kick());
  }

  async send(obj) {
    const msg = Object.assign({}, obj, { from: this.me, id: randomId(8), ts: Date.now() });
    this.seen.set(msg.id, msg.ts);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, this.key, enc.encode(JSON.stringify(msg))));
    const payload = new Uint8Array(12 + ct.length);
    payload.set(iv, 0);
    payload.set(ct, 12);
    this.conns.forEach((c) => c.publish(payload));
  }

  async receive(payload) {
    if (payload.length < 13) return;
    let msg;
    try {
      const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: payload.subarray(0, 12) }, this.key, payload.subarray(12));
      msg = JSON.parse(dec.decode(pt));
    } catch (e) {
      return; // 合言葉が違う、または壊れたメッセージ
    }
    if (!msg || msg.from === this.me || this.seen.has(msg.id)) return;
    const now = Date.now();
    if (Math.abs(now - msg.ts) > MAX_AGE_MS) return; // 古いメッセージの再送を無視する
    this.seen.set(msg.id, msg.ts);
    if (this.seen.size > 500) {
      this.seen.forEach((ts, id) => { if (now - ts > MAX_AGE_MS) this.seen.delete(id); });
    }
    this.onMessage(msg);
  }

  close() {
    this.conns.forEach((c) => c.close());
  }
}
