// СВЕРКА С 1С — загрузка выгрузки из 1С (Excel .xls/.xlsx) только по «своим» сотрудникам.
//
// Правила:
//  - Новых сотрудников НЕ создаём. Работаем только с теми, кто уже есть на сайте.
//  - Точное совпадение (№ пропуска, ранее подтверждённая связь, ФИО без расхождений) —
//    данные обновляются сразу, автоматически.
//  - Данные «чуть-чуть отличаются» (казахские буквы, латиница/кириллица, опечатка, другой № пропуска
//    при том же ФИО и т.п.) — сайт спрашивает: «Это этот человек?». Ответ «Да» запоминается
//    (№ пропуска записывается сотруднику + связь в import1c_links), «Нет» — тоже, чтобы не спрашивать снова.
//  - Остальные строки файла (чужие сотрудники) пропускаются.
//  - Свои сотрудники, которых нет в файле, показываются отдельным списком — сайт с ними ничего не делает.
//
// Что обновляется: № пропуска (если пусто), пол (если пусто). ИИН пока не загружается (колонка игнорируется),
// ежегодный медосмотр (дата прохождения / дата следующего), если такие колонки есть в файле
// и на сайте нет более свежей даты. Отдел и должность НЕ меняются (в 1С своя структура),
// расхождения только показываются.
//
//   POST /api/import-1c/upload   — загрузить файл: автоматическое обновление + список вопросов
//   POST /api/import-1c/confirm  — ответы «Да/Нет» на вопросы { preview_id, answers:[{qid, user_id, same}], rename }
const express = require('express');
const router = express.Router();
const crypto = require('crypto');
const XLSX = require('xlsx');
const { query } = require('../db');
const { authRequired, requireRole } = require('./auth');
const { hasFunction } = require('../lib/adminFunctions');
const { logAction } = require('../lib/audit');
const { makeMemoryUploader } = require('../upload');
const { normalizeFio, computeFioFields } = require('../lib/fio');
const mb = require('../lib/medbook');

const upload = makeMemoryUploader({ maxSizeMB: 20 });
const STAFF = [requireRole('admin', 'superadmin')];

let tableReady = null;
function ensureTable() {
  if (!tableReady) {
    tableReady = query(`
      CREATE TABLE IF NOT EXISTS import1c_links (
        ext_key TEXT NOT NULL,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        same BOOLEAN NOT NULL,
        created_by INTEGER,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (ext_key, user_id)
      );`).catch((e) => { tableReady = null; throw e; });
  }
  return tableReady;
}

// ---------- сеансы загрузки (в памяти, 3 часа) ----------
const SESSIONS = new Map();
const TTL = 3 * 3600 * 1000;
function cleanup() { const now = Date.now(); for (const [k, s] of SESSIONS) if (now - s.at > TTL) SESSIONS.delete(k); }

// ---------- сравнение ФИО ----------
const SK = { 'а': 'a', 'б': 'b', 'в': 'v', 'г': 'g', 'д': 'd', 'е': 'e', 'ё': 'e', 'ж': 'zh', 'з': 'z', 'и': 'i', 'й': 'i', 'к': 'k', 'л': 'l',
  'м': 'm', 'н': 'n', 'о': 'o', 'п': 'p', 'р': 'r', 'с': 's', 'т': 't', 'у': 'u', 'ф': 'f', 'х': 'h', 'ц': 'ts', 'ч': 'ch', 'ш': 'sh', 'щ': 'sh',
  'ъ': '', 'ы': 'i', 'ь': '', 'э': 'e', 'ю': 'iu', 'я': 'ia', 'ә': 'a', 'ғ': 'g', 'қ': 'k', 'ң': 'n', 'ө': 'o', 'ұ': 'u', 'ү': 'u', 'һ': 'h', 'і': 'i' };
function skel(s) {
  let out = '';
  for (const ch of String(s || '').toLowerCase()) out += Object.prototype.hasOwnProperty.call(SK, ch) ? SK[ch] : ch;
  return out.replace(/kh/g, 'h').replace(/y/g, 'i').replace(/j/g, 'zh').replace(/q/g, 'k').replace(/w/g, 'u').replace(/x/g, 'ks')
    .replace(/[^a-z ]/g, '').replace(/(.)\1+/g, '$1').replace(/\s+/g, ' ').trim();
}
// Расстояние Левенштейна с ранним выходом (> max → max + 1)
function lev(a, b, max) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < best) best = cur[j];
    }
    if (best > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}
function splitFio(fio) {
  const p = String(fio || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  return { last: p[0] || '', first: p[1] || '', middle: p.slice(2).join(' ') };
}

// ---------- чтение файла ----------
function headKey(v) {
  const h = String(v || '').toLowerCase().replace(/ё/g, 'е').replace(/[.:№#]/g, ' ').replace(/\s+/g, ' ').trim();
  if (!h) return null;
  if (/^(сотрудник|фио|ф и о|физическое лицо|работник|фамилия имя отчество)$/.test(h)) return 'fio';
  if (h === 'фамилия') return 'last';
  if (h === 'имя') return 'first';
  if (h.includes('пропуск')) return 'badge';
  if (h.includes('табельн')) return 'tab';
  if (h === 'пол') return 'gender';
  if (h.includes('следующ') || h.includes('действует до') || h.includes('годен до')) return 'next';
  if (h.includes('прохожд') || h === 'дата медосмотра' || h === 'дата мед осмотра') return 'exam';
  if (h.includes('департамент') || h.includes('подразделение') || h === 'отдел') return 'dept';
  if (h.includes('должность')) return 'pos';
  if (h.includes('расположение') || h.includes('место работы')) return 'loc';
  return null;
}

function ymdUTC(d) { return isNaN(d) ? null : `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`; }
// order: 'MDY' | 'DMY' — определяется по всему файлу (1С часто выгружает 2/24/2026)
function parseDate(v, order) {
  if (v === undefined || v === null || v === '') return null;
  if (v instanceof Date) return ymdUTC(new Date(v.getTime() + 12 * 3600 * 1000));
  if (typeof v === 'number') return ymdUTC(new Date(Math.round((v - 25569) * 86400 * 1000)));
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) return ymdUTC(new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])));
  m = s.match(/^(\d{1,2})[.\/-](\d{1,2})[.\/-](\d{2}|\d{4})\b/);
  if (m) {
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    const slash = s.includes('/');
    const [mo, d] = (slash ? order === 'DMY' : order === 'MDY') ? [+m[2], +m[1]] : [+m[1], +m[2]];
    if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
    return ymdUTC(new Date(Date.UTC(y, mo - 1, d)));
  }
  return null;
}
function detectOrder(values) {
  let mdy = 0, dmy = 0;
  values.forEach((v) => {
    if (typeof v !== 'string') return;
    const m = v.trim().match(/^(\d{1,2})\/(\d{1,2})\//);
    if (!m) return;
    if (+m[1] > 12) dmy++;
    if (+m[2] > 12) mdy++;
  });
  return dmy > mdy ? 'DMY' : 'MDY';
}

function readRows(buffer) {
  const wb = XLSX.read(buffer, { type: 'buffer', cellDates: true });
  for (const name of wb.SheetNames) {
    const sheet = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, defval: '', raw: true });
    const h = sheet.slice(0, 30).findIndex((r) => (r || []).some((v) => ['fio', 'last'].includes(headKey(v))));
    if (h < 0) continue;
    const col = {};
    sheet[h].forEach((v, i) => { const k = headKey(v); if (k && !(k in col)) col[k] = i; });
    const cell = (row, k) => (k in col ? row[col[k]] : '');
    const txt = (row, k) => String(cell(row, k) ?? '').replace(/\s+/g, ' ').trim();
    const dateVals = [];
    sheet.slice(h + 1).forEach((r) => { dateVals.push(cell(r || [], 'exam'), cell(r || [], 'next')); });
    const order = detectOrder(dateVals);
    const rows = [];
    for (let r = h + 1; r < sheet.length; r++) {
      const row = sheet[r] || [];
      let last = txt(row, 'last'), first = txt(row, 'first'), middle = '';
      const fio = txt(row, 'fio');
      if (fio && (!last || !first)) { const p = splitFio(fio); last = last || p.last; first = first || p.first; middle = p.middle; }
      if (!last && !first) continue;
      const g = txt(row, 'gender');
      rows.push({
        row: r + 1, last, first, middle, fio: fio || `${last} ${first}`.trim(),
        badge: txt(row, 'badge').replace(/\s+/g, ''), tab: txt(row, 'tab').replace(/\s+/g, ''), iin: '', // ИИН пока не загружаем
        gender: /^(ж|f)/i.test(g) ? 'female' : /^(м|m)/i.test(g) ? 'male' : '',
        dept: txt(row, 'dept'), pos: txt(row, 'pos'), loc: txt(row, 'loc'),
        exam: parseDate(cell(row, 'exam'), order), next: parseDate(cell(row, 'next'), order)
      });
    }
    return { rows, cols: Object.keys(col), hasDates: 'exam' in col || 'next' in col };
  }
  return null;
}
function extKeys(r) {
  const k = [];
  if (r.badge) k.push('b:' + r.badge);
  if (r.iin) k.push('i:' + r.iin);
  if (r.tab) k.push('t:' + r.tab);
  k.push('n:' + skel(`${r.last} ${r.first} ${r.middle}`));
  return k;
}

// ---------- загрузка данных сайта ----------
async function loadSite() {
  const users = (await query(`
    SELECT u.id, u.last_name, u.first_name, u.tco_badge, u.iin, u.gender, u.object, u.department, u.position,
           COALESCE(u.employment_status, 'active') AS employment_status,
           to_char(r.exam_date, 'YYYY-MM-DD') AS me_exam, to_char(r.expires_date, 'YYYY-MM-DD') AS me_expires
      FROM users u LEFT JOIN medexam_records r ON r.user_id = u.id
     WHERE u.role = 'employee' AND u.active = 1`)).rows;
  users.forEach((u) => {
    u.id = Number(u.id);
    u._norm = normalizeFio(`${u.last_name} ${u.first_name}`);
    u._s1 = skel(`${u.last_name} ${u.first_name}`);
    u._s2 = skel(`${u.first_name} ${u.last_name}`);
    u._sl = skel(u.last_name); u._sf = skel(u.first_name);
  });
  const links = (await query('SELECT ext_key, user_id, same FROM import1c_links')).rows;
  return { users, links };
}
function pubUser(u) {
  return { id: u.id, name: `${u.last_name} ${u.first_name}`.trim(), badge: u.tco_badge || '', object: u.object || '', department: u.department || '',
    position: u.position || '', archived: u.employment_status !== 'active', me_exam: u.me_exam || null };
}
function pubRow(r) {
  return { row: r.row, fio: r.fio, badge: r.badge, iin: r.iin ? '••••' + r.iin.slice(-4) : '', dept: r.dept, pos: r.pos, loc: r.loc, exam: r.exam, next: r.next };
}

// Похожесть ФИО строки и сотрудника: 'strong' (те же буквы с точностью до казахских/латиницы/порядка), 'weak' (опечатка), null
function similarity(r, u) {
  const s = skel(`${r.last} ${r.first}`);
  if (s && (s === u._s1 || s === u._s2)) return 'strong';
  const sl = skel(r.last), sf = skel(r.first);
  if (!sl || !sf) return null;
  if (sl[0] !== u._sl[0] && sl[0] !== u._sf[0] && sf[0] !== u._sf[0]) return null;
  if (lev(s, u._s1, 2) <= 2 || lev(s, u._s2, 2) <= 2) return 'weak';
  if (sl === u._sl && sf.length >= 3 && u._sf.length >= 3 && (sf.startsWith(u._sf) || u._sf.startsWith(sf))) return 'weak';
  if (sl === u._sl && lev(sf, u._sf, 2) <= 2) return 'weak';
  if (sf === u._sf && sl.length >= 5 && lev(sl, u._sl, 2) <= 2) return 'weak';
  return null;
}
function namesClose(r, u) {
  if (similarity(r, u)) return true;
  const sl = skel(r.last), sf = skel(r.first);
  return sl === u._sl || sf === u._sf || sl === u._sf || sf === u._sl;
}

// ---------- запись изменений ----------
async function applyRow(req, u, r, opts) {
  const changes = [], warnings = [];
  const sets = [], params = [u.id];
  const set = (sql, v) => { params.push(v); sets.push(sql.replace('?', '$' + params.length)); };
  if (r.badge && r.badge !== (u.tco_badge || '') && (!u.tco_badge || opts.confirmed)) {
    const other = opts.site.users.find((x) => x.id !== u.id && String(x.tco_badge || '') === r.badge);
    if (other) warnings.push(`№ пропуска ${r.badge} уже записан у «${other.last_name} ${other.first_name}» — не изменён`);
    else { set('tco_badge = ?', r.badge); changes.push(u.tco_badge ? `№ пропуска ${u.tco_badge} → ${r.badge}` : `№ пропуска: ${r.badge}`); u.tco_badge = r.badge; }
  }
  if (r.gender && !u.gender) { set('gender = ?', r.gender); changes.push(r.gender === 'female' ? 'пол: жен.' : 'пол: муж.'); u.gender = r.gender; }
  if (opts.rename && r.last && r.first && `${u.last_name} ${u.first_name}` !== `${r.last} ${r.first}`) {
    const f = computeFioFields(r.last, r.first);
    set('last_name = ?', r.last); set('first_name = ?', r.first); set('full_name_normalized = ?', f.normalized); set('full_name_translit = ?', f.translit);
    changes.push(`ФИО: ${u.last_name} ${u.first_name} → ${r.last} ${r.first}`);
    u.last_name = r.last; u.first_name = r.first;
  }
  if (sets.length) await query(`UPDATE users SET ${sets.join(', ')} WHERE id = $1`, params);

  if (opts.canMedexam && (r.exam || r.next)) {
    const today = mb.todayYmd();
    let exam = r.exam, expires = r.next;
    if (!expires) expires = mb.addMonths(exam, 12);
    if (!exam) exam = mb.addMonths(expires, -12);
    if (exam > today) warnings.push(`медосмотр: дата прохождения ${exam} в будущем — не внесено`);
    else if (u.me_exam && u.me_exam > exam) warnings.push(`медосмотр: на сайте свежее (${u.me_exam}), в 1С ${exam} — оставлено как на сайте`);
    else if (u.me_exam !== exam || u.me_expires !== expires) {
      await query(
        `INSERT INTO medexam_records (user_id, exam_date, expires_date, updated_by, updated_at) VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (user_id) DO UPDATE SET exam_date = EXCLUDED.exam_date, expires_date = EXCLUDED.expires_date,
           updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
        [u.id, exam, expires, req.user.id]);
      changes.push(`медосмотр: ${exam} (до ${expires})`);
      u.me_exam = exam; u.me_expires = expires;
    }
  }
  return { changes, warnings };
}
async function saveLinks(req, r, userId, same) {
  for (const k of extKeys(r)) {
    await query(`INSERT INTO import1c_links (ext_key, user_id, same, created_by) VALUES ($1, $2, $3, $4)
                 ON CONFLICT (ext_key, user_id) DO UPDATE SET same = EXCLUDED.same, created_by = EXCLUDED.created_by, created_at = NOW()`,
    [k, userId, same, req.user.id]);
  }
}

// ---------- загрузка файла ----------
router.post('/upload', authRequired, STAFF, upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'no_file', message: 'Файл не выбран' });
  let parsed;
  try { parsed = readRows(req.file.buffer); }
  catch (e) { return res.status(400).json({ error: 'invalid_file', message: 'Не удалось прочитать файл. Нужен Excel (.xls или .xlsx) без пароля.' }); }
  if (!parsed) return res.status(400).json({ error: 'missing_columns', message: 'В файле не найдена колонка с ФИО («Сотрудник», «ФИО» или «Фамилия» + «Имя»).' });
  try {
    await ensureTable();
    cleanup();
    const site = await loadSite();
    const byId = new Map(site.users.map((u) => [u.id, u]));
    const linkSame = new Map(), linkNot = new Set();
    site.links.forEach((l) => {
      if (l.same) { if (!linkSame.has(l.ext_key)) linkSame.set(l.ext_key, new Set()); linkSame.get(l.ext_key).add(Number(l.user_id)); }
      else linkNot.add(l.ext_key + '|' + l.user_id);
    });
    const rejected = (r, u) => extKeys(r).some((k) => linkNot.has(k + '|' + u.id));
    const canMedexam = hasFunction(req.user, 'medexam');
    const opts = { site, canMedexam, confirmed: false, rename: false };

    // дубли строк в самом файле (одинаковые № пропуска + ФИО) — берём первую
    const seenRow = new Set();
    const rows = parsed.rows.filter((r) => { const k = r.badge + '|' + normalizeFio(r.fio); if (seenRow.has(k)) return false; seenRow.add(k); return true; });

    const taken = new Map(); // user_id -> row
    const auto = [], questions = [], pending = [];
    const ask = (r, cands, reason, kind) => questions.push({ qid: questions.length + 1, kind, reason, rowRef: r, cands: cands.map((c) => c.id) });

    // 1-й проход: точные совпадения
    for (const r of rows) {
      const norm = normalizeFio(`${r.last} ${r.first}`);
      let u = null, why = '';
      const linked = new Set();
      extKeys(r).forEach((k) => (linkSame.get(k) || []).forEach((id) => byId.has(id) && linked.add(id)));
      if (linked.size === 1) { u = byId.get([...linked][0]); why = 'подтверждено ранее'; }
      if (!u && r.iin) { const l = site.users.filter((x) => String(x.iin || '').replace(/\D/g, '') === r.iin); if (l.length === 1) { u = l[0]; why = 'ИИН'; } }
      if (!u && r.badge) {
        const l = site.users.filter((x) => String(x.tco_badge || '').replace(/\s+/g, '') === r.badge && !rejected(r, x));
        if (l.length === 1) {
          if (namesClose(r, l[0])) { u = l[0]; why = '№ пропуска'; }
          else { ask(r, l, '№ пропуска совпадает, но ФИО другое', 'weak'); continue; }
        }
      }
      if (!u) {
        let l = site.users.filter((x) => x._norm === norm && !rejected(r, x));
        if (l.length > 1 && r.badge) { const nb = l.filter((x) => x.tco_badge === r.badge); if (nb.length === 1) l = nb; }
        if (l.length === 1) {
          if (l[0].tco_badge && r.badge && l[0].tco_badge !== r.badge) { ask(r, l, `ФИО совпадает, но № пропуска другой: на сайте ${l[0].tco_badge}, в 1С ${r.badge}`, 'weak'); continue; }
          u = l[0]; why = 'ФИО';
        } else if (l.length > 1) { ask(r, l, 'На сайте несколько сотрудников с таким ФИО — выберите нужного', 'weak'); continue; }
      }
      if (!u) { pending.push(r); continue; }
      if (taken.has(u.id)) { ask(r, [u], `Этот сотрудник уже сопоставлен со строкой ${taken.get(u.id).row} файла`, 'weak'); continue; }
      taken.set(u.id, r);
      const resA = await applyRow(req, u, r, opts);
      auto.push({ row: pubRow(r), user: pubUser(u), why, changes: resA.changes, warnings: resA.warnings, pos_diff: !!(r.pos && u.position && normalizeFio(r.pos) !== normalizeFio(u.position)) });
    }
    // 2-й проход: похожие ФИО среди ещё не сопоставленных сотрудников
    const free = site.users.filter((u) => !taken.has(u.id));
    const skipped = [];
    for (const r of pending) {
      const cands = [];
      for (const u of free) {
        if (rejected(r, u)) continue;
        const s = similarity(r, u);
        if (s) cands.push({ u, s });
      }
      if (!cands.length) { skipped.push(r); continue; }
      cands.sort((a, b) => (a.s === b.s ? 0 : a.s === 'strong' ? -1 : 1));
      const top = cands.slice(0, 4).map((c) => c.u);
      const strong = cands.filter((c) => c.s === 'strong');
      const badgeConflict = strong.length === 1 && strong[0].u.tco_badge && r.badge && strong[0].u.tco_badge !== r.badge;
      ask(r, top, strong.length ? 'ФИО написано немного по-другому (казахские буквы, латиница, ь/ъ, порядок слов)' : 'ФИО похоже (возможна опечатка)',
        strong.length === 1 && cands.length === 1 && !badgeConflict ? 'strong' : 'weak');
    }

    const asked = new Set(); questions.forEach((q) => q.cands.forEach((id) => asked.add(id)));
    const notInFile = site.users.filter((u) => !taken.has(u.id) && !asked.has(u.id) && u.employment_status === 'active').map(pubUser)
      .sort((a, b) => a.name.localeCompare(b.name, 'ru'));

    const id = crypto.randomBytes(12).toString('hex');
    SESSIONS.set(id, { at: Date.now(), by: req.user.id, canMedexam, questions: new Map(questions.map((q) => [q.qid, q])), file: String(req.file.originalname || '') });

    const changed = auto.filter((a) => a.changes.length).length;
    await logAction(req, 'import_1c', { entityType: 'import_1c', entityName: String(req.file.originalname || ''),
      details: { rows: rows.length, matched: auto.length, changed, questions: questions.length, skipped: skipped.length, not_in_file: notInFile.length } });

    res.json({
      preview_id: id, file_rows: rows.length, columns: parsed.cols, has_dates: parsed.hasDates, can_medexam: canMedexam,
      auto, changed,
      questions: questions.map((q) => ({ qid: q.qid, kind: q.kind, reason: q.reason, row: pubRow(q.rowRef), candidates: q.cands.map((cid) => pubUser(byId.get(cid))) })),
      skipped_count: skipped.length,
      not_in_file: notInFile
    });
  } catch (e) {
    res.status(500).json({ error: 'import_failed', message: 'Не удалось выполнить сверку: ' + e.message });
  }
});

// ---------- ответы «Это этот человек?» ----------
router.post('/confirm', authRequired, STAFF, async (req, res) => {
  const b = req.body || {};
  const s = SESSIONS.get(String(b.preview_id || ''));
  if (!s || s.by !== req.user.id) return res.status(410).json({ error: 'expired', message: 'Сеанс сверки устарел. Загрузите файл ещё раз.' });
  const answers = Array.isArray(b.answers) ? b.answers.slice(0, 1000) : [];
  const rename = ['admin', 'superadmin'].includes(req.user.role) && !!b.rename;
  try {
    const site = await loadSite();
    const byId = new Map(site.users.map((u) => [u.id, u]));
    const opts = { site, canMedexam: s.canMedexam, confirmed: true, rename };
    const results = [];
    let yes = 0, no = 0;
    for (const a of answers) {
      const q = s.questions.get(Number(a.qid));
      const uid = Number(a.user_id);
      if (!q || q.done) { results.push({ qid: Number(a.qid), error: 'Вопрос уже закрыт' }); continue; }
      const u = byId.get(uid);
      if (!u || !q.cands.includes(uid)) { results.push({ qid: q.qid, error: 'Сотрудник не найден' }); continue; }
      if (a.same) {
        await saveLinks(req, q.rowRef, uid, true);
        const r = await applyRow(req, u, q.rowRef, opts);
        q.done = true; yes++;
        results.push({ qid: q.qid, same: true, user_id: uid, changes: r.changes, warnings: r.warnings });
      } else {
        await saveLinks(req, q.rowRef, uid, false);
        q.cands = q.cands.filter((x) => x !== uid);
        if (!q.cands.length) q.done = true;
        no++;
        results.push({ qid: q.qid, same: false, user_id: uid, closed: !!q.done });
      }
    }
    if (yes || no) await logAction(req, 'import_1c_confirm', { entityType: 'import_1c', entityName: s.file, details: { yes, no } });
    res.json({ results });
  } catch (e) {
    res.status(500).json({ error: 'confirm_failed', message: 'Не удалось сохранить ответ: ' + e.message });
  }
});

router._test = { readRows, similarity, skel, parseDate, detectOrder, extKeys };
module.exports = router;
