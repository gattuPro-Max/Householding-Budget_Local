// レシートの文字列から「店名・日付・合計金額」を取り出す。
// ネットには一切アクセスしない、端末内だけの処理。
(function (root) {
  'use strict';

  const SEPARATOR = '@@RECEIPT@@';

  // 全角英数・記号を半角に、よくあるOCRの揺れをそろえる
  function normalize(text) {
    return String(text || '')
      .replace(/[０-９Ａ-Ｚａ-ｚ]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
      .replace(/[，、]/g, ',')
      .replace(/[．]/g, '.')
      .replace(/[／]/g, '/')
      .replace(/[－−ー―](?=\d)/g, '-')
      .replace(/[：]/g, ':')
      .replace(/[￥]/g, '¥')
      .replace(/\\(?=\s*\d)/g, '¥')
      .replace(/\r/g, '');
  }

  // 1行から金額らしい数値をすべて拾う（"1,234" "¥ 1 234" "1234円" など）
  function amountsIn(line) {
    const out = [];
    const re = /(?:¥\s*)?(\d{1,3}(?:[,.\s]\d{3})+|\d+)\s*(?:円)?/g;
    let m;
    while ((m = re.exec(line)) !== null) {
      const raw = m[1];
      const n = parseInt(raw.replace(/[,.\s]/g, ''), 10);
      if (!Number.isFinite(n)) continue;
      const hasYen = /¥/.test(m[0]) || /円/.test(m[0]);
      out.push({ value: n, hasYen, raw });
    }
    return out;
  }

  const TOTAL_KEYS = [
    /総合計|合計金額|お買[上い]+(?:げ)?(?:金額|計|合計)|御?買上計|ご?請求(?:額|金額)?|お会計|お支払(?:い)?(?:金額|額|合計)|領収金額/,
    /合\s*計|^\s*計\s/,
  ];
  const NOT_TOTAL = /小\s*計|内\s*税|消費税|税\s*額|対象|点数|件数|ポイント|値引|割引|お預|預\s*り|釣|おつり|電話|TEL|Tel|No\.|番号|登録/;
  const NOT_AMOUNT_LINE = /お預|預\s*り|釣|おつり|電話|TEL|Tel|〒|登録番号|No\.|レジ|担当|ポイント|会員|カード番号|\d{2}:\d{2}/;

  function findTotal(lines) {
    for (const key of TOTAL_KEYS) {
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!key.test(line) || NOT_TOTAL.test(line)) continue;
        // 同じ行に金額があればそれ、なければ次の2行を見る（OCRで行が割れることがある）
        const here = amountsIn(line.replace(/\d+\s*点/g, '')).filter((a) => a.value > 0);
        if (here.length) return here[here.length - 1].value;
        for (let j = i + 1; j <= i + 2 && j < lines.length; j++) {
          if (NOT_AMOUNT_LINE.test(lines[j])) continue;
          const next = amountsIn(lines[j]).filter((a) => a.value > 0);
          if (next.length) return next[next.length - 1].value;
        }
      }
    }
    // 見つからなければ「¥付きの金額のうち最大のもの」（お預り・お釣りの行は除く）
    let best = 0;
    for (const line of lines) {
      if (NOT_AMOUNT_LINE.test(line)) continue;
      for (const a of amountsIn(line)) {
        if (a.hasYen && a.value > best && a.value < 10000000) best = a.value;
      }
    }
    return best || null;
  }

  function pad(n) { return String(n).padStart(2, '0'); }

  function validDate(y, m, d) {
    if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
    return `${y}-${pad(m)}-${pad(d)}`;
  }

  function findDate(text) {
    let m;
    // 2026年12月12日 / 2026/12/12 / 2026-12-12 / 2026.12.12
    m = text.match(/(20\d{2})\s*[年/.\-]\s*(\d{1,2})\s*[月/.\-]\s*(\d{1,2})/);
    if (m) { const r = validDate(+m[1], +m[2], +m[3]); if (r) return r; }
    // 令和8年12月12日 / R8.12.12
    m = text.match(/(?:令和|R)\s*(\d{1,2})\s*[年/.\-]\s*(\d{1,2})\s*[月/.\-]\s*(\d{1,2})/);
    if (m) { const r = validDate(2018 + +m[1], +m[2], +m[3]); if (r) return r; }
    // 26/12/12 のような2桁年
    m = text.match(/(?:^|[^\d])(\d{2})\/(\d{1,2})\/(\d{1,2})(?:[^\d]|$)/);
    if (m) { const r = validDate(2000 + +m[1], +m[2], +m[3]); if (r) return r; }
    return null;
  }

  const NOT_STORE = /領収|レシート|receipt|TEL|Tel|電話|〒|http|www|登録番号|ありがとう|いらっしゃい|毎度|ようこそ|^\s*[\d\s\-:/.,¥*#()]+\s*$/i;

  function findStore(lines) {
    for (const line of lines.slice(0, 8)) {
      const s = line.trim();
      if (s.length < 2 || NOT_STORE.test(s)) continue;
      // 文字の半分以上が数字や記号なら店名ではない
      const letters = s.replace(/[\d\s\-:/.,¥*#()]/g, '');
      if (letters.length < Math.max(2, s.length / 2)) continue;
      return s.replace(/\s+/g, ' ').slice(0, 40);
    }
    return '';
  }

  function parseReceipt(text) {
    const norm = normalize(text);
    const lines = norm.split('\n').map((l) => l.trim()).filter(Boolean);
    return {
      store: findStore(lines),
      date: findDate(norm),
      amount: findTotal(lines),
      raw: String(text || '').trim(),
    };
  }

  // ショートカットから来た文字列を1枚ずつに分ける
  function splitReceipts(text) {
    const t = String(text || '').replace(/\r/g, '');
    const parts = t.includes(SEPARATOR) ? t.split(SEPARATOR) : [t];
    return parts.map((p) => p.trim()).filter((p) => p.length > 0);
  }

  // ---- 費目の自動分類 ----
  const DEFAULT_RULES = [
    ['外食', /マクドナルド|マック|すき家|吉野家|松屋|なか卯|スターバックス|スタバ|ドトール|タリーズ|コメダ|サイゼリヤ|ガスト|バーミヤン|ジョナサン|デニーズ|モスバーガー|ケンタッキー|KFC|丸亀|はなまる|CoCo壱|ココイチ|くら寿司|スシロー|はま寿司|かっぱ寿司|大戸屋|日高屋|餃子の王将|リンガーハット|ラーメン|食堂|カフェ|CAFE|Cafe/i],
    ['食費', /イオン|AEON|西友|ライフ|イトーヨーカドー|ヨーカドー|業務スーパー|まいばすけっと|オーケー|OKストア|マルエツ|サミット|ベルク|ヤオコー|成城石井|コープ|生協|スーパー|SUPER|セブン|7-ELEVEN|ローソン|LAWSON|ファミリーマート|FamilyMart|ファミマ|ミニストップ|デイリーヤマザキ|セイコーマート|肉|精肉|青果|鮮魚/i],
    ['日用品', /マツモトキヨシ|マツキヨ|ウエルシア|スギ薬局|ツルハ|サンドラッグ|ココカラファイン|ドラッグ|ダイソー|DAISO|セリア|Seria|キャンドゥ|ニトリ|無印良品|MUJI|カインズ|コーナン|ホームセンター/i],
    ['交通', /ENEOS|エネオス|出光|apollostation|コスモ石油|ガソリン|JR|鉄道|駅|バス|タクシー|パーキング|駐車|タイムズ|Times/i],
    ['衣服', /ユニクロ|UNIQLO|GU|ジーユー|しまむら|ZARA|H&M|ワークマン/i],
    ['趣味', /ヨドバシ|ビックカメラ|ヤマダ電機|ケーズデンキ|エディオン|Amazon|アマゾン|ブックオフ|紀伊國屋|TSUTAYA|書店|ゲーム|スポーツ|ゴールドジム|ジム/i],
    ['医療', /病院|医院|クリニック|歯科|調剤|薬局/],
  ];

  function guessCategory(store, learned) {
    const key = storeKey(store);
    if (key && learned && learned[key]) return learned[key];
    for (const [cat, re] of DEFAULT_RULES) {
      if (re.test(store || '')) return cat;
    }
    return 'その他';
  }

  // 学習用のキー：空白や支店名の揺れを減らす
  function storeKey(store) {
    return String(store || '')
      .replace(/\s+/g, '')
      .replace(/(本店|支店|店舗?)$/, '')
      .toLowerCase()
      .slice(0, 20);
  }

  const api = { SEPARATOR, normalize, parseReceipt, splitReceipts, guessCategory, storeKey, findDate, findTotal, amountsIn };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.ReceiptParser = api;
})(typeof self !== 'undefined' ? self : this);
