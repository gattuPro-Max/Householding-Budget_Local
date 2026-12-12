// 家計簿PWA本体。データはIndexedDB（端末内）にだけ保存し、外部とは通信しない。
(function () {
  'use strict';

  const P = window.ReceiptParser;
  const CATEGORIES = ['食費', '外食', '日用品', '交通', '住居・光熱', '通信', '衣服', '趣味', '医療', '交際', 'その他'];
  const DEFAULT_SHORTCUT = '家計簿レシート';

  // ---------------- IndexedDB ----------------
  const DB_NAME = 'kakeibo';
  let dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        const s = db.createObjectStore('entries', { keyPath: 'id', autoIncrement: true });
        s.createIndex('date', 'date');
        db.createObjectStore('kv', { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  async function tx(store, mode, fn) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const t = db.transaction(store, mode);
      const s = t.objectStore(store);
      let result;
      Promise.resolve(fn(s)).then((r) => { result = r; });
      t.oncomplete = () => resolve(result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }

  function reqP(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  const db = {
    async all() {
      return tx('entries', 'readonly', (s) => reqP(s.getAll()));
    },
    async byMonth(ym) {
      return tx('entries', 'readonly', (s) =>
        reqP(s.index('date').getAll(IDBKeyRange.bound(ym + '-01', ym + '-31'))));
    },
    async put(entry) {
      return tx('entries', 'readwrite', (s) => reqP(s.put(entry)));
    },
    async addMany(entries) {
      return tx('entries', 'readwrite', (s) => { entries.forEach((e) => s.add(e)); });
    },
    async remove(id) {
      return tx('entries', 'readwrite', (s) => reqP(s.delete(id)));
    },
    async clearAll() {
      await tx('entries', 'readwrite', (s) => reqP(s.clear()));
      await tx('kv', 'readwrite', (s) => reqP(s.clear()));
    },
    async getKV(key, fallback) {
      const r = await tx('kv', 'readonly', (s) => reqP(s.get(key)));
      return r ? r.value : fallback;
    },
    async setKV(key, value) {
      return tx('kv', 'readwrite', (s) => reqP(s.put({ key, value })));
    },
  };

  // ---------------- 小物 ----------------
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));
  const yen = (n) => '¥' + Math.round(n || 0).toLocaleString('ja-JP');
  const pad = (n) => String(n).padStart(2, '0');
  const today = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
  const thisMonth = () => today().slice(0, 7);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  function shiftMonth(ym, step) {
    const [y, m] = ym.split('-').map(Number);
    const d = new Date(y, m - 1 + step, 1);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  }
  function monthLabel(ym) { const [y, m] = ym.split('-'); return `${y}年${Number(m)}月`; }

  let toastTimer = null;
  function toast(msg) {
    const t = $('#toast');
    t.textContent = msg;
    t.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hidden'), 2400);
  }

  function fillCategorySelect(sel, value) {
    sel.innerHTML = CATEGORIES.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
    sel.value = CATEGORIES.includes(value) ? value : 'その他';
  }

  // ---------------- 状態 ----------------
  const state = {
    view: 'input',
    month: thisMonth(),
    learned: {},
    shortcutName: DEFAULT_SHORTCUT,
    review: [],
  };

  async function learn(store, category) {
    const key = P.storeKey(store);
    if (!key) return;
    if (state.learned[key] === category) return;
    state.learned[key] = category;
    await db.setKV('learned', state.learned);
  }

  // ---------------- 画面切り替え ----------------
  const TITLES = { input: '入力', list: '一覧', chart: 'グラフ', settings: '設定' };
  function showView(name) {
    state.view = name;
    $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name));
    $$('.tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
    $('#screen-title').textContent = TITLES[name];
    refresh();
    window.scrollTo(0, 0);
  }

  async function refresh() {
    const cur = await db.byMonth(thisMonth());
    $('#header-total').textContent = yen(cur.reduce((a, e) => a + e.amount, 0));
    $$('.month-label').forEach((el) => { el.textContent = monthLabel(state.month); });
    if (state.view === 'list') renderList();
    if (state.view === 'chart') renderChart();
    if (state.view === 'settings') renderSettings();
  }

  // ---------------- 手入力 ----------------
  function setupManual() {
    const f = $('#manual-form');
    fillCategorySelect(f.category, '食費');
    f.date.value = today();
    f.store.addEventListener('change', () => {
      const guess = P.guessCategory(f.store.value, state.learned);
      if (guess !== 'その他') f.category.value = guess;
    });
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const amount = parseInt(f.amount.value, 10);
      if (!amount || amount < 1) { toast('金額を入れてください'); return; }
      const entry = {
        date: f.date.value || today(), amount, category: f.category.value,
        store: f.store.value.trim(), memo: f.memo.value.trim(), source: 'manual', createdAt: Date.now(),
      };
      await db.addMany([entry]);
      await learn(entry.store, entry.category);
      f.amount.value = ''; f.store.value = ''; f.memo.value = '';
      toast(`${yen(amount)} を登録しました`);
      refresh();
    });
  }

  // ---------------- ショートカット連携 ----------------
  function setupShortcut() {
    $('#btn-run-shortcut').addEventListener('click', () => {
      sessionStorage.setItem('awaitingShortcut', '1');
      // ショートカットアプリを開いて、指定した名前のショートカットを実行する
      window.location.href = 'shortcuts://run-shortcut?name=' + encodeURIComponent(state.shortcutName);
    });

    // ショートカットから戻ってきたら「取り込む」を案内する
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && sessionStorage.getItem('awaitingShortcut')) {
        showView('input');
        $('#return-banner').classList.remove('hidden');
      }
    });

    $('#btn-import-clipboard').addEventListener('click', async () => {
      let text = '';
      try {
        if (!navigator.clipboard || !navigator.clipboard.readText) throw new Error('no clipboard api');
        // iOSでは「ペースト」の確認が出るので、それをタップする
        text = await navigator.clipboard.readText();
      } catch (e) {
        $('#paste-fallback').classList.remove('hidden');
        $('#paste-area').focus();
        return;
      }
      if (await importText(text)) await clearClipboard(false);
    });

    $('#btn-parse-paste').addEventListener('click', async () => {
      if (await importText($('#paste-area').value)) await clearClipboard(false);
    });

    $('#btn-clear-clipboard').addEventListener('click', () => clearClipboard(true));
    $('#btn-review-cancel').addEventListener('click', () => { state.review = []; renderReview(); });
    $('#btn-review-save').addEventListener('click', saveReview);
  }

  // 取り込んだあと、レシートの文字をクリップボードに残さない
  async function clearClipboard(fromButton) {
    const notice = $('#clipboard-notice');
    try {
      if (!navigator.clipboard || !navigator.clipboard.writeText) throw new Error('no clipboard api');
      await navigator.clipboard.writeText('');
      notice.classList.add('hidden');
      if (fromButton) toast('クリップボードを消しました');
      return true;
    } catch (e) {
      // 自動で消せなかったとき（iOSの制限など）はボタンで消してもらう
      notice.classList.remove('hidden');
      $('#clipboard-notice-text').textContent = fromButton
        ? '自動では消せませんでした。ほかの短い文字をコピーして上書きしてください。'
        : 'クリップボードにレシートの文字が残っています。';
      return false;
    }
  }

  async function importText(text) {
    const parts = P.splitReceipts(text);
    if (!parts.length) { toast('取り込める文字がありませんでした'); return false; }
    sessionStorage.removeItem('awaitingShortcut');
    $('#return-banner').classList.add('hidden');
    $('#paste-fallback').classList.add('hidden');
    $('#paste-area').value = '';

    const existing = await db.all();
    const seen = new Set(existing.map((e) => `${e.date}|${e.amount}`));
    state.review = parts.map((raw) => {
      const r = P.parseReceipt(raw);
      const date = r.date || today();
      return {
        date, amount: r.amount || '', store: r.store, raw,
        category: P.guessCategory(r.store, state.learned),
        include: !!r.amount,
        noDate: !r.date,
        dup: r.amount ? seen.has(`${date}|${r.amount}`) : false,
      };
    });
    // 登録済みらしいものは最初から外しておく
    state.review.forEach((it) => { if (it.dup) it.include = false; });
    renderReview();
    $('#review').scrollIntoView({ behavior: 'smooth', block: 'start' });
    return true;
  }

  function renderReview() {
    const box = $('#review');
    const list = $('#review-list');
    if (!state.review.length) { box.classList.add('hidden'); list.innerHTML = ''; return; }
    box.classList.remove('hidden');
    $('#review-count').textContent = `${state.review.length}枚`;
    list.innerHTML = state.review.map((it, i) => {
      const notes = [];
      if (!it.amount) notes.push('金額を読み取れませんでした');
      if (it.noDate) notes.push('日付が見つからないので今日にしています');
      if (it.dup) notes.push('同じ日付・金額のデータがすでにあります');
      return `
      <div class="review-item${it.include ? '' : ' excluded'}" data-i="${i}">
        <div class="review-head">
          <span>${i + 1}枚目</span>
          <label><input type="checkbox" data-f="include" ${it.include ? 'checked' : ''}>登録する</label>
        </div>
        ${notes.length ? `<p class="warn-text">${notes.map(esc).join('／')}</p>` : ''}
        <div class="grid2">
          <label>日付<input type="date" data-f="date" value="${esc(it.date)}"></label>
          <label>金額<input type="number" inputmode="numeric" data-f="amount" value="${esc(it.amount)}"></label>
        </div>
        <label>費目<select data-f="category"></select></label>
        <label>店名<input type="text" data-f="store" value="${esc(it.store)}"></label>
        <details><summary>読み取った文字を見る</summary><pre>${esc(it.raw)}</pre></details>
      </div>`;
    }).join('');
    list.querySelectorAll('.review-item').forEach((el) => {
      const it = state.review[Number(el.dataset.i)];
      fillCategorySelect(el.querySelector('select'), it.category);
      el.querySelectorAll('[data-f]').forEach((input) => {
        input.addEventListener('change', () => {
          const f = input.dataset.f;
          if (f === 'include') { it.include = input.checked; el.classList.toggle('excluded', !it.include); }
          else if (f === 'amount') { it.amount = parseInt(input.value, 10) || ''; if (it.amount) { it.include = true; el.classList.remove('excluded'); el.querySelector('[data-f=include]').checked = true; } }
          else if (f === 'store') {
            it.store = input.value;
            it.category = P.guessCategory(it.store, state.learned);
            el.querySelector('select').value = it.category;
          }
          else it[f] = input.value;
          updateReviewButton();
        });
      });
    });
    updateReviewButton();
  }

  function updateReviewButton() {
    const n = state.review.filter((it) => it.include && it.amount > 0).length;
    $('#btn-review-save').textContent = `まとめて登録（${n}件）`;
    $('#btn-review-save').disabled = n === 0;
  }

  async function saveReview() {
    const items = state.review.filter((it) => it.include && it.amount > 0);
    if (!items.length) return;
    const now = Date.now();
    await db.addMany(items.map((it, i) => ({
      date: it.date || today(), amount: Number(it.amount), category: it.category,
      store: (it.store || '').trim(), memo: '', source: 'receipt', createdAt: now + i,
    })));
    for (const it of items) await learn(it.store, it.category);
    toast(`${items.length}件を登録しました`);
    state.review = [];
    renderReview();
    refresh();
  }

  // ---------------- 一覧 ----------------
  async function renderList() {
    const entries = await db.byMonth(state.month);
    entries.sort((a, b) => (b.date.localeCompare(a.date)) || (b.createdAt - a.createdAt));
    $('#list-total').textContent = yen(entries.reduce((a, e) => a + e.amount, 0));
    const box = $('#entry-list');
    if (!entries.length) { box.innerHTML = '<p class="empty">この月のデータはありません</p>'; return; }
    const groups = new Map();
    entries.forEach((e) => { if (!groups.has(e.date)) groups.set(e.date, []); groups.get(e.date).push(e); });
    const wd = ['日', '月', '火', '水', '木', '金', '土'];
    box.innerHTML = Array.from(groups.entries()).map(([date, list]) => {
      const d = new Date(date + 'T00:00:00');
      const sum = list.reduce((a, e) => a + e.amount, 0);
      return `<div class="day-group"><h3><span>${d.getMonth() + 1}月${d.getDate()}日（${wd[d.getDay()]}）</span><span>${yen(sum)}</span></h3>
        ${list.map((e) => `<button class="entry" data-id="${e.id}">
          <span class="cat">${esc(e.category)}</span>
          <span class="store">${esc(e.store || e.memo || '（店名なし）')}</span>
          <span class="amt">${yen(e.amount)}</span></button>`).join('')}</div>`;
    }).join('');
    box.querySelectorAll('.entry').forEach((b) => {
      b.addEventListener('click', () => openEdit(entries.find((e) => e.id === Number(b.dataset.id))));
    });
  }

  // ---------------- 編集 ----------------
  let editing = null;
  function setupEdit() {
    const dlg = $('#edit-dialog');
    const f = $('#edit-form');
    fillCategorySelect(f.category);
    f.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const amount = parseInt(f.amount.value, 10);
      if (!amount || amount < 1) { toast('金額を入れてください'); return; }
      Object.assign(editing, {
        date: f.date.value, amount, category: f.category.value,
        store: f.store.value.trim(), memo: f.memo.value.trim(),
      });
      await db.put(editing);
      await learn(editing.store, editing.category);
      dlg.close();
      toast('保存しました');
      refresh();
    });
    $('#btn-edit-cancel').addEventListener('click', () => dlg.close());
    $('#btn-edit-delete').addEventListener('click', async () => {
      if (!confirm('このデータを削除しますか？')) return;
      await db.remove(editing.id);
      dlg.close();
      toast('削除しました');
      refresh();
    });
  }
  function openEdit(entry) {
    if (!entry) return;
    editing = { ...entry };
    const f = $('#edit-form');
    f.date.value = entry.date; f.amount.value = entry.amount;
    f.category.value = entry.category; f.store.value = entry.store || ''; f.memo.value = entry.memo || '';
    $('#edit-dialog').showModal();
  }

  // ---------------- グラフ ----------------
  async function renderChart() {
    const entries = await db.byMonth(state.month);
    const byCat = {};
    entries.forEach((e) => { byCat[e.category] = (byCat[e.category] || 0) + e.amount; });
    const rows = Object.entries(byCat).sort((a, b) => b[1] - a[1]);
    const max = rows.length ? rows[0][1] : 0;
    const box = $('#chart-category');
    if (!rows.length) { box.innerHTML = '<p class="empty">この月のデータはありません</p>'; }
    else {
      box.innerHTML = rows.map(([cat, v]) => `<div class="bar-row"><span>${esc(cat)}</span>
        <div class="bar-track"><div class="bar-fill" data-w="${max ? (v / max) * 100 : 0}"></div></div>
        <span class="bar-val">${yen(v)}</span></div>`).join('');
      box.querySelectorAll('.bar-fill').forEach((el) => { el.style.width = el.dataset.w + '%'; });
    }

    const months = [];
    for (let i = 5; i >= 0; i--) months.push(shiftMonth(state.month, -i));
    const totals = [];
    for (const m of months) {
      const es = await db.byMonth(m);
      totals.push(es.reduce((a, e) => a + e.amount, 0));
    }
    const mmax = Math.max(1, ...totals);
    const mbox = $('#chart-months');
    mbox.innerHTML = months.map((m, i) => `<div class="mcol${m === state.month ? ' current' : ''}">
      <span class="mval">${totals[i] ? yen(totals[i]) : ''}</span>
      <div class="mbar" data-h="${(totals[i] / mmax) * 100}"></div>
      <span class="mlabel">${Number(m.slice(5))}月</span></div>`).join('');
    mbox.querySelectorAll('.mbar').forEach((el) => { el.style.height = `calc((100% - 40px) * ${el.dataset.h / 100})`; });
  }

  // ---------------- 暗号化（端末内のWeb Cryptoだけを使う） ----------------
  const KDF_ITERATIONS = 600000;
  const b64 = {
    enc(buf) {
      const bytes = new Uint8Array(buf);
      let s = '';
      for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return btoa(s);
    },
    dec(str) {
      const bin = atob(str);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out;
    },
  };

  async function deriveKey(pass, salt, iterations) {
    const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(pass), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', hash: 'SHA-256', salt, iterations },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }

  async function encryptBackup(obj, pass) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveKey(pass, salt, KDF_ITERATIONS);
    const plain = new TextEncoder().encode(JSON.stringify(obj));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, plain);
    return {
      app: 'kakeibo', format: 'encrypted', version: 2,
      kdf: { name: 'PBKDF2', hash: 'SHA-256', iterations: KDF_ITERATIONS, salt: b64.enc(salt) },
      cipher: { name: 'AES-GCM', iv: b64.enc(iv) },
      data: b64.enc(data),
    };
  }

  async function decryptBackup(file, pass) {
    const iterations = Number(file.kdf && file.kdf.iterations);
    if (!iterations || iterations < 100000 || iterations > 10000000) throw new Error('format');
    const key = await deriveKey(pass, b64.dec(file.kdf.salt), iterations);
    const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64.dec(file.cipher.iv) }, key, b64.dec(file.data));
    return JSON.parse(new TextDecoder().decode(plain));
  }

  // 合言葉の入力（画面に表示されない入力欄を使う）
  function askPassphrase({ title, hint, confirm }) {
    return new Promise((resolve) => {
      const dlg = $('#pass-dialog');
      const f = $('#pass-form');
      const err = $('#pass-error');
      $('#pass-title').textContent = title;
      $('#pass-hint').textContent = hint;
      $('#pass2-label').classList.toggle('hidden', !confirm);
      f.pass1.value = ''; f.pass2.value = '';
      f.pass2.required = !!confirm;
      err.classList.add('hidden');
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        f.removeEventListener('submit', onSubmit);
        $('#btn-pass-cancel').removeEventListener('click', onCancel);
        dlg.removeEventListener('cancel', onCancel);
        f.pass1.value = ''; f.pass2.value = '';
        if (dlg.open) dlg.close();
        resolve(v);
      };
      const onSubmit = (ev) => {
        ev.preventDefault();
        const p1 = f.pass1.value;
        if (p1.length < 8) { err.textContent = '8文字以上にしてください'; err.classList.remove('hidden'); return; }
        if (confirm && p1 !== f.pass2.value) { err.textContent = '2回の入力が一致しません'; err.classList.remove('hidden'); return; }
        finish(p1);
      };
      const onCancel = (ev) => { if (ev) ev.preventDefault(); finish(null); };
      f.addEventListener('submit', onSubmit);
      $('#btn-pass-cancel').addEventListener('click', onCancel);
      dlg.addEventListener('cancel', onCancel);
      dlg.showModal();
      f.pass1.focus();
    });
  }

  // 復元するデータを1件ずつ点検し、おかしな値を取り除く
  function sanitizeEntries(list) {
    if (!Array.isArray(list)) return [];
    const out = [];
    for (const e of list) {
      if (!e || typeof e !== 'object') continue;
      const date = String(e.date || '');
      const amount = Math.round(Number(e.amount));
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(amount) || amount < 1 || amount > 100000000) continue;
      out.push({
        date, amount,
        category: CATEGORIES.includes(e.category) ? e.category : 'その他',
        store: String(e.store || '').slice(0, 100),
        memo: String(e.memo || '').slice(0, 200),
        source: e.source === 'receipt' ? 'receipt' : 'manual',
        createdAt: Number(e.createdAt) || Date.now(),
      });
    }
    return out;
  }

  function sanitizeLearned(obj) {
    const out = {};
    if (!obj || typeof obj !== 'object') return out;
    for (const [k, v] of Object.entries(obj)) {
      if (typeof k === 'string' && k.length <= 40 && CATEGORIES.includes(v)) out[k] = v;
    }
    return out;
  }

  // CSVを表計算ソフトで開いたとき、文字が数式として実行されないようにする
  function csvCell(s) {
    let v = String(s == null ? '' : s);
    if (/^[=+\-@\t\r]/.test(v)) v = "'" + v;
    return `"${v.replace(/"/g, '""')}"`;
  }

  // ---------------- 設定 ----------------
  function setupSettings() {
    const nameInput = $('#set-shortcut-name');
    nameInput.addEventListener('change', async () => {
      state.shortcutName = nameInput.value.trim() || DEFAULT_SHORTCUT;
      nameInput.value = state.shortcutName;
      await db.setKV('shortcutName', state.shortcutName);
      toast('保存しました');
    });

    $('#btn-export-json').addEventListener('click', async () => {
      const pass = await askPassphrase({
        title: 'バックアップの合言葉',
        hint: 'この合言葉でバックアップを暗号化します（8文字以上）。忘れると復元できません。',
        confirm: true,
      });
      if (!pass) return;
      try {
        const data = { app: 'kakeibo', exportedAt: new Date().toISOString(), entries: await db.all(), learned: state.learned, shortcutName: state.shortcutName };
        const file = await encryptBackup(data, pass);
        await saveFile(`kakeibo-backup-${today()}.json`, JSON.stringify(file), 'application/json');
      } catch (e) {
        toast('暗号化できませんでした');
      }
    });

    $('#btn-export-csv').addEventListener('click', async () => {
      if (!confirm('CSVは暗号化されず、誰でも中身を読めます。書き出しますか？')) return;
      const rows = (await db.all()).sort((a, b) => a.date.localeCompare(b.date));
      const csv = '﻿日付,金額,費目,店名,メモ\n' + rows.map((e) => [csvCell(e.date), Number(e.amount) || 0, csvCell(e.category), csvCell(e.store), csvCell(e.memo)].join(',')).join('\n');
      await saveFile(`kakeibo-${today()}.csv`, csv, 'text/csv');
    });

    $('#import-json').addEventListener('change', async (ev) => {
      const file = ev.target.files[0];
      ev.target.value = '';
      if (!file) return;
      let data;
      try {
        const parsed = JSON.parse(await file.text());
        if (!parsed || parsed.app !== 'kakeibo') throw new Error('format');
        if (parsed.format === 'encrypted') {
          const pass = await askPassphrase({ title: '復元の合言葉', hint: 'バックアップを書き出したときの合言葉を入れてください。', confirm: false });
          if (!pass) return;
          try { data = await decryptBackup(parsed, pass); }
          catch (e) { toast('合言葉が違うか、ファイルが壊れています'); return; }
        } else {
          // 暗号化前の古い形式（ver.1.0）のバックアップ
          data = parsed;
        }
      } catch (e) {
        toast('このファイルは読み込めませんでした');
        return;
      }
      const entries = sanitizeEntries(data.entries);
      if (!confirm(`${entries.length}件のデータで今のデータを置き換えます。よろしいですか？`)) return;
      await db.clearAll();
      await db.addMany(entries);
      state.learned = sanitizeLearned(data.learned);
      await db.setKV('learned', state.learned);
      if (typeof data.shortcutName === 'string' && data.shortcutName.trim()) {
        state.shortcutName = data.shortcutName.trim().slice(0, 60);
        await db.setKV('shortcutName', state.shortcutName);
      }
      toast('復元しました');
      refresh();
    });

    $('#btn-delete-all').addEventListener('click', async () => {
      if (!confirm('すべての家計データと設定を削除します。元に戻せません。よろしいですか？')) return;
      await db.clearAll();
      state.learned = {};
      state.shortcutName = DEFAULT_SHORTCUT;
      toast('削除しました');
      refresh();
    });
  }

  // ---------------- アプリの更新（手動承認） ----------------
  const updater = { reg: null, target: null };

  function askWorker(worker, type) {
    return new Promise((resolve) => {
      if (!worker) { resolve(null); return; }
      const onMsg = (ev) => {
        if (ev.data && (ev.data.type === type || (type === 'APPLY' && ev.data.type === 'APPLIED'))) {
          navigator.serviceWorker.removeEventListener('message', onMsg);
          resolve(ev.data);
        }
      };
      navigator.serviceWorker.addEventListener('message', onMsg);
      worker.postMessage({ type });
      setTimeout(() => { navigator.serviceWorker.removeEventListener('message', onMsg); resolve(null); }, 3000);
    });
  }

  async function checkUpdateStatus() {
    const statusEl = $('#version-status');
    const applyBtn = $('#btn-apply-update');
    const reg = updater.reg;
    if (!reg) { statusEl.textContent = 'オフライン保存の準備中です（もう一度開き直してください）'; return; }
    const active = await askWorker(navigator.serviceWorker.controller || reg.active, 'STATUS');
    const waiting = reg.waiting ? await askWorker(reg.waiting, 'STATUS') : null;
    const pinned = active ? active.pinned : null;
    let target = null; let newVer = null;
    if (waiting && waiting.available !== pinned) { target = reg.waiting; newVer = waiting.available; }
    else if (active && active.available !== pinned) { target = navigator.serviceWorker.controller || reg.active; newVer = active.available; }
    updater.target = target;
    if (target) {
      statusEl.textContent = `使用中：ver.${pinned || '?'}　新しいバージョン：ver.${newVer} があります`;
      statusEl.classList.add('alert');
      applyBtn.classList.remove('hidden');
    } else {
      statusEl.textContent = `使用中：ver.${pinned || (active && active.available) || '?'}（最新）`;
      statusEl.classList.remove('alert');
      applyBtn.classList.add('hidden');
    }
  }

  function setupUpdates() {
    if (!('serviceWorker' in navigator)) { $('#version-status').textContent = 'このブラウザは更新管理に対応していません'; return; }
    navigator.serviceWorker.startMessages();
    navigator.serviceWorker.register('sw.js').then((reg) => {
      updater.reg = reg;
      reg.addEventListener('updatefound', () => {
        const w = reg.installing;
        if (w) w.addEventListener('statechange', () => { if (w.state === 'installed') checkUpdateStatus(); });
      });
      navigator.serviceWorker.ready.then(checkUpdateStatus);
    }).catch(() => { $('#version-status').textContent = 'オフライン保存を準備できませんでした'; });

    $('#btn-check-update').addEventListener('click', async () => {
      if (!updater.reg) return;
      $('#version-status').textContent = '確認しています…';
      try { await updater.reg.update(); } catch (e) { /* オフラインなど */ }
      setTimeout(checkUpdateStatus, 1500);
    });

    $('#btn-apply-update').addEventListener('click', async () => {
      if (!updater.target) return;
      if (!confirm('新しいバージョンに更新します。自分で公開した更新ですか？身に覚えがなければ「キャンセル」を押してください。')) return;
      const res = await askWorker(updater.target, 'APPLY');
      if (res) location.reload();
      else toast('更新できませんでした。アプリを開き直してからもう一度試してください');
    });
  }

  async function saveFile(name, content, type) {
    const blob = new Blob([content], { type });
    const file = new File([blob], name, { type });
    // iPhoneでは共有シートから「"ファイル"に保存」を選べる
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file] }); return; } catch (e) { if (e.name === 'AbortError') return; }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }

  async function renderSettings() {
    if (updater.reg) checkUpdateStatus();
    $('#set-shortcut-name').value = state.shortcutName;
    const keys = Object.keys(state.learned).sort();
    const box = $('#learned-list');
    box.innerHTML = keys.length
      ? keys.map((k) => `<div class="learned-row"><span>${esc(k)} → ${esc(state.learned[k])}</span><button class="danger" data-k="${esc(k)}">忘れる</button></div>`).join('')
      : '<p class="hint">まだありません。登録するときの店名と費目を覚えていきます。</p>';
    box.querySelectorAll('button[data-k]').forEach((b) => b.addEventListener('click', async () => {
      delete state.learned[b.dataset.k];
      await db.setKV('learned', state.learned);
      renderSettings();
    }));
    if (navigator.storage && navigator.storage.persisted) {
      const p = await navigator.storage.persisted();
      $('#persist-status').textContent = p ? '保存領域：消されにくい設定になっています' : '保存領域：ホーム画面に追加して使うと消えにくくなります';
    }
  }

  // ---------------- 起動 ----------------
  async function init() {
    state.learned = await db.getKV('learned', {});
    state.shortcutName = await db.getKV('shortcutName', DEFAULT_SHORTCUT);

    $$('.tabbar button').forEach((b) => b.addEventListener('click', () => showView(b.dataset.view)));
    $$('[data-month-step]').forEach((b) => b.addEventListener('click', () => {
      state.month = shiftMonth(state.month, Number(b.dataset.monthStep));
      refresh();
    }));

    setupManual();
    setupShortcut();
    setupEdit();
    setupSettings();
    setupUpdates();
    refresh();

    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  }

  init();
})();
