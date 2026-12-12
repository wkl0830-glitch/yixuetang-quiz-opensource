// 益學堂題庫系統 API（由 GAS 移植）
// POST /api/quiz  { fn, args, token } -> { ok, result } / { ok:false, error }
// 台灣時間夜間鎖：23:00–06:00 拒絕所有 quiz API（與前端一致）

import { callZenChat } from './ai-gateway.js';

const READING_STAR_LIMIT = 3;

function twNow() {
  return new Date(Date.now() + 8 * 3600 * 1000);
}

export function nightLocked() {
  const n = twNow();
  const h = n.getUTCHours();
  return h < 6 || h >= 23;
}

async function sha256hex(s) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function orderOrShuffleOptions(rawOpts) {
  const opts = rawOpts.map((o) => String(o || '').trim()).filter(Boolean);
  const labelRe = /^\(?\s*([1-4]|[A-D])\s*\)?$/;
  if (opts.length >= 2 && opts.every((o) => labelRe.test(o))) {
    return [...opts].sort((a, b) => a.localeCompare(b, 'en'));
  }
  return shuffle(opts);
}

function mergeDetailOptions(answersJson, questionsJson) {
  let details = [];
  let qs = [];
  try { details = JSON.parse(answersJson || '[]'); } catch { details = []; }
  try { qs = JSON.parse(questionsJson || '[]'); } catch { qs = []; }
  const qMap = new Map(qs.map((q) => [q.question, q]));
  return details.map((d) => {
    const src = qMap.get(d.question);
    return {
      ...d,
      options: Array.isArray(d.options) && d.options.length > 0 ? d.options : (src?.options || []),
      article: d.article || src?.article || null,
    };
  });
}

const splitGroups = (s) => String(s || '').split(/[,，]/).map((g) => g.trim()).filter(Boolean);

const GRADE_LABELS = ['一年級', '二年級', '三年級', '四年級', '五年級', '六年級', '七年級', '八年級', '九年級'];
const GRADE_CN_CHARS = ['一', '二', '三', '四', '五', '六', '七', '八', '九'];

// 年級由班級首碼推導：101 → 一年級、505 → 五年級、601 → 六年級、701 → 七年級
function gradeOf(className) {
  const c = String(className || '').trim();
  const m = c.match(/^([1-9])/);
  return m ? GRADE_LABELS[Number(m[1]) - 1] : '';
}

// 全部科目時的顯示順序；閱讀測驗歸在國語，排在國語卷之後
const SUBJECT_ORDER = ['國語', '數學', '社會', '自然', '英語'];
function subjectRankOf(quiz) {
  if (quiz.isReading) return 0;
  const i = SUBJECT_ORDER.findIndex((s) => String(quiz.name || '').includes(s));
  return i < 0 ? SUBJECT_ORDER.length : i;
}

// 新試卷若沒指定年級，用卷名推測（如 一上/一下/一年級 → 一年級、五上/五下/五年級 → 五年級）
function inferGrade(name) {
  const n = String(name || '');
  for (let i = 0; i < GRADE_CN_CHARS.length; i++) {
    const ch = GRADE_CN_CHARS[i];
    if (new RegExp(`${ch}[上下]|${ch}年級`).test(n)) {
      return GRADE_LABELS[i];
    }
  }
  return '';
}

async function getUserByToken(db, token) {
  if (!token) return null;
  const s = await db.prepare('SELECT username, expires_at FROM quiz_sessions WHERE token=?').bind(token).first();
  if (!s || s.expires_at < new Date().toISOString()) return null;
  return db.prepare('SELECT username, role, class_name AS className, name, diff_group AS diffGroup FROM quiz_users WHERE username=?').bind(s.username).first();
}

async function honorOf(db, studentName) {
  const h = await db.prepare('SELECT gold, blue FROM quiz_honor WHERE student_name=?').bind(studentName).first();
  return { goldStars: h ? h.gold : 0, blueStars: h ? h.blue : 0 };
}

async function attemptsOf(db, studentName, quizName) {
  let q = 'SELECT id, created_at, student_name, quiz_name, mode, accuracy, question_count, details FROM quiz_attempts WHERE student_name=?';
  const params = [studentName];
  if (quizName) { q += ' AND quiz_name=?'; params.push(quizName); }
  q += ' ORDER BY id ASC';
  return (await db.prepare(q).bind(...params).all()).results || [];
}

function fmtDate(created_at) {
  // created_at 已是 +8 時間字串 'YYYY-MM-DD HH:mm:ss'
  const m = String(created_at).match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})/);
  return m ? `${m[1]} ${m[2]}` : String(created_at);
}

function fmtAccuracy(a) {
  a = String(a ?? '').trim();
  if (!a) return '';
  if (a.includes('%')) return a;
  const n = parseFloat(a);
  if (isNaN(n)) return a;
  return Math.round(n <= 1 ? n * 100 : n) + '%';
}

let _quizMetaMem = null;
let _quizMetaMemAt = 0;
const QUIZ_META_MEM_TTL = 60 * 1000;
const QUIZ_META_KV_TTL = 10 * 60 * 1000;

async function getQuizMetaSummary(db) {
  const now = Date.now();
  if (_quizMetaMem && now - _quizMetaMemAt < QUIZ_META_MEM_TTL) return _quizMetaMem;
  try {
    const kv = await db.prepare("SELECT v FROM app_kv WHERE k='quiz_meta_summary'").first();
    if (kv && kv.v) {
      const parsed = JSON.parse(kv.v);
      if (parsed && parsed.data && now - (parsed.updatedAt || 0) < QUIZ_META_KV_TTL) {
        _quizMetaMem = parsed.data;
        _quizMetaMemAt = now;
        return _quizMetaMem;
      }
    }
  } catch { /* fallback to query */ }

  const rows = (await db.prepare(
    "SELECT quiz_name, COUNT(*) AS total_questions, MAX(CASE WHEN TRIM(COALESCE(article,''))<>'' THEN 1 ELSE 0 END) AS is_reading FROM quiz_questions GROUP BY quiz_name"
  ).all()).results || [];
  const data = {};
  for (const r of rows) {
    data[r.quiz_name] = { totalQuestions: Number(r.total_questions || 0), isReading: !!r.is_reading };
  }
  _quizMetaMem = data;
  _quizMetaMemAt = now;
  try {
    await db.prepare(
      "INSERT INTO app_kv (k, v) VALUES ('quiz_meta_summary', ?) ON CONFLICT(k) DO UPDATE SET v=excluded.v"
    ).bind(JSON.stringify({ updatedAt: now, data })).run();
  } catch { /* ignore kv write error */ }
  return data;
}

async function invalidateQuizMetaSummary(db) {
  _quizMetaMem = null;
  _quizMetaMemAt = 0;
  try { await db.prepare("DELETE FROM app_kv WHERE k='quiz_meta_summary'").run(); } catch { /* ignore */ }
}

const FNS = {
  async login(db, [username, password]) {
    const u = await db.prepare('SELECT username, role, class_name, name, diff_group, password_hash FROM quiz_users WHERE username=?').bind(String(username).trim()).first();
    if (!u || u.password_hash !== (await sha256hex(String(password)))) return null;
    const token = [...crypto.getRandomValues(new Uint8Array(24))].map((b) => b.toString(16).padStart(2, '0')).join('');
    const exp = new Date(Date.now() + 7 * 86400 * 1000).toISOString().slice(0, 19).replace('T', ' ');
    const nowIso = new Date().toISOString().slice(0, 19).replace('T', ' ');
    await db.batch([
      db.prepare('DELETE FROM quiz_sessions WHERE expires_at < ?').bind(nowIso),
      db.prepare('INSERT INTO quiz_sessions (token, username, expires_at) VALUES (?,?,?)').bind(token, u.username, exp),
    ]);
    const stars = u.role === '學生' ? await honorOf(db, u.name) : { goldStars: 0, blueStars: 0 };
    return { role: u.role, className: u.class_name, name: u.name, username: u.username, diffGroup: u.diff_group, ...stars, token };
  },

  async getOpenQuizzes(db, [subject], me) {
    const metaObj = await getQuizMetaSummary(db);
    const meta = new Map(Object.entries(metaObj));
    const cfgs = (await db.prepare("SELECT quiz_name, target_group, status, code, grade FROM quiz_configs WHERE status='開啟'").all()).results || [];
    const myGroups = splitGroups(me.diffGroup);
    const isRemedialStudent = myGroups.includes('學習扶助') || String(me.diffGroup || '').includes('學習扶助');
    const myGrade = gradeOf(me.className);
    const subjList = splitGroups(subject);
    const out = [];
    for (const c of cfgs) {
      const grade = String(c.grade || '').trim();
      if (grade && grade !== myGrade) continue;  // 年級完全隔離；空字串為共用卷
      const g = String(c.target_group || '').trim();
      const isRemedialQuiz = g === '學習扶助' || c.quiz_name.includes('學習扶助');
      if (isRemedialQuiz && !isRemedialStudent && me.role === '學生') continue;
      if (!(g === '' || g === '全部' || myGroups.includes(g))) continue;
      const m = meta.get(c.quiz_name) || { totalQuestions: 0, isReading: false };
      let match = false;
      if (!subject || subject === '全部' || subject === 'all') match = true;
      else if (subject === '閱讀測驗') match = m.isReading;
      else {
        match = subjList.some((s) => {
          if (s === '學習扶助') return isRemedialQuiz;
          if (s === '閱讀測驗') return m.isReading;
          return c.quiz_name.includes(s);
        });
      }
      if (!match) continue;
      out.push({ name: c.quiz_name, hasCode: !!String(c.code || '').trim(), totalQuestions: m.totalQuestions, isReading: m.isReading, correctCount: 0, readingStarCount: 0, readingStarLimit: READING_STAR_LIMIT });
    }
    if (out.length === 0) return [];
    // 精熟度 / 閱讀星星（與 GAS 同邏輯）
    const atts = await attemptsOf(db, me.name);
    const correctSets = new Map(out.map((o) => [o.name, new Set()]));
    const readCounts = new Map();
    for (const a of atts) {
      if (!correctSets.has(a.quiz_name)) continue;
      try {
        const d = JSON.parse(a.details);
        if (d.questions && Array.isArray(d.questions)) {
          d.questions.forEach((qq) => { if (qq.isCorrect) correctSets.get(a.quiz_name).add(qq.question); });
          const quiz = out.find((o) => o.name === a.quiz_name);
          if (quiz && quiz.isReading) {
            const t = d.questions.length, c = d.questions.filter((qq) => qq.isCorrect).length;
            if (t > 0 && (c / t) * 100 >= 80) readCounts.set(a.quiz_name, Math.min(3, (readCounts.get(a.quiz_name) || 0) + 1));
          }
        }
      } catch { /* ignore */ }
    }
    for (const o of out) {
      o.correctCount = correctSets.get(o.name).size;
      o.readingStarCount = Math.min(3, readCounts.get(o.name) || 0);
    }
    // 同科目集中，順序：國語（含閱讀測驗）→ 數學 → 社會 → 自然 → 英語 → 其他
    return out
      .map((o, i) => ({ o, i }))
      .sort((a, b) => subjectRankOf(a.o) - subjectRankOf(b.o)
        || (a.o.isReading ? 1 : 0) - (b.o.isReading ? 1 : 0)
        || a.i - b.i)
      .map((x) => x.o);
  },

  async checkQuizCode(db, [quizName, code]) {
    if (!quizName || !code) return false;
    const c = await db.prepare('SELECT code FROM quiz_configs WHERE quiz_name=?').bind(String(quizName).trim()).first();
    return !!c && String(c.code || '').trim() === String(code).trim();
  },

  async getQuestions(db, [quizName, count], me) {
    const rows = (await db.prepare('SELECT question, opt1, opt2, opt3, opt4, answer, article FROM quiz_questions WHERE quiz_name=? ORDER BY id').bind(quizName).all()).results || [];
    const all = rows.map((r) => ({
      question: r.question,
      answer: r.answer,
      options: orderOrShuffleOptions([r.opt1, r.opt2, r.opt3, r.opt4]),
      article: String(r.article || '').trim() || null,
    }));
    const isReading = all.some((qq) => qq.article);
    const keepOrder = isReading || /篩選測驗/.test(String(quizName || '')) || all.some((qq) => /<audio\b/i.test(qq.question));
    if (keepOrder) return count === 'all' || count > all.length ? all : all.slice(0, count);
    if (!me || all.length === 0) {
      const s = shuffle(all);
      return count === 'all' || count > s.length ? s : s.slice(0, count);
    }
    const seen = new Set();
    for (const a of await attemptsOf(db, me.name, quizName)) {
      try {
        const d = JSON.parse(a.details);
        (d.questions || []).forEach((qq) => { if (qq.question) seen.add(qq.question); });
      } catch { /* ignore */ }
    }
    const fresh = shuffle(all.filter((qq) => !seen.has(qq.question)));
    const old = shuffle(all.filter((qq) => seen.has(qq.question)));
    if (count === 'all') return [...fresh, ...old];
    let fin = [...fresh];
    if (fin.length < count) fin = fin.concat(old.slice(0, count - fin.length));
    return shuffle(fin.slice(0, count));
  },

  async getStudentRecords(db, _args, me) {
    const name = me.role === '學生' ? me.name : _args[0];
    const rows = (await db.prepare('SELECT created_at, quiz_name, mode, accuracy, question_count FROM quiz_attempts WHERE student_name=? ORDER BY id DESC').bind(name).all()).results || [];
    return rows.map((r) => ({ date: fmtDate(r.created_at), quizName: r.quiz_name, mode: r.mode, accuracy: fmtAccuracy(r.accuracy), questionCount: r.question_count }));
  },

  async saveRecord(db, [record], me) {
    const studentName = me.role === '學生' ? me.name : record.studentName;
    const quizName = record.quizName;
    const totalQ = (await db.prepare('SELECT COUNT(*) AS c FROM quiz_questions WHERE quiz_name=?').bind(quizName).first()).c || 0;
    const artRow = await db.prepare("SELECT COUNT(*) AS c FROM quiz_questions WHERE quiz_name=? AND article<>''").bind(quizName).first();
    const isReading = (artRow.c || 0) > 0;

    const prior = await attemptsOf(db, studentName, quizName);
    const todayStr = twNow().toISOString().slice(0, 10);
    let daily = 0, priorNonArcade = 0, hasMastered = false, readStars = 0;
    const pastCorrect = new Set();
    for (const a of prior) {
      if (a.mode !== 'arcade') {
        priorNonArcade++;
        if (String(a.created_at).slice(0, 10) === todayStr) daily++;
      }
      try {
        const d = JSON.parse(a.details);
        const qs = d.questions || [];
        if (isReading) {
          if (qs.length > 0 && (qs.filter((qq) => qq.isCorrect).length / qs.length) * 100 >= 80) readStars++;
        } else {
          qs.forEach((qq) => { if (qq.isCorrect && qq.question) pastCorrect.add(qq.question); });
        }
      } catch { /* ignore */ }
    }
    if (!isReading && totalQ > 0 && pastCorrect.size >= totalQ) hasMastered = true;
    readStars = Math.min(READING_STAR_LIMIT, readStars);

    const qs = (record.details && record.details.questions) || [];
    const correct = qs.filter((qq) => qq.isCorrect).length;
    const accuracy = qs.length > 0 ? (correct / qs.length) * 100 : 0;
    const isArcade = record.mode === 'arcade';

    let limitReached = false, limitMessage = '';
    if (hasMastered) {
      limitReached = true;
      limitMessage = '🌟 太棒了！您已將這份題庫的所有題目都答對過了，達到「完全精熟」等級，後續複習將不再重複發放星星，去挑戰新試卷吧！';
    } else if (isArcade) {
      if (qs.length < 10) limitReached = true;
    } else if (isReading) {
      if (readStars >= READING_STAR_LIMIT) {
        limitReached = true;
        limitMessage = `📖 此篇閱讀測驗已累積取得 ${READING_STAR_LIMIT}/${READING_STAR_LIMIT} 次星星。之後仍可繼續練習，但本篇不再獲得星星。`;
      }
    } else if (priorNonArcade >= 10) {
      limitReached = true;
      limitMessage = '⚠️ 此試卷作答已達歷史總次數上限(10次)，本次作答不計入星星獎勵。';
    } else if (daily >= 3) {
      limitReached = true;
      limitMessage = '⚠️ 本日此試卷作答次數已達上限(3次)，請讓眼睛休息，明天再來挑戰！';
    }

    const nowTw = twNow().toISOString().slice(0, 19).replace('T', ' ');
    await db.prepare('INSERT INTO quiz_attempts (created_at,student_name,quiz_name,mode,accuracy,question_count,details) VALUES (?,?,?,?,?,?,?)')
      .bind(nowTw, studentName, quizName, record.mode, record.accuracy, qs.length, JSON.stringify(record.details || {})).run();

    await syncWrongBookOnSave(db, studentName, quizName, qs, nowTw);

    let starsEarned = 0;
    if (accuracy >= 80 && !limitReached) {
      starsEarned = isReading ? 1 : Math.max(1, Math.floor(correct / 10));
      if (isReading) readStars = Math.min(READING_STAR_LIMIT, readStars + 1);
      const h = await db.prepare('SELECT student_name, class_name FROM quiz_honor WHERE student_name=?').bind(studentName).first();
      if (h) {
        const col = record.mode === 'test' ? 'gold' : 'blue';
        await db.prepare(`UPDATE quiz_honor SET ${col}=${col}+? WHERE student_name=?`).bind(starsEarned, studentName).run();
      } else {
        const u = await db.prepare("SELECT class_name FROM quiz_users WHERE role='學生' AND name=?").bind(studentName).first();
        const cls = u ? u.class_name : '未知';
        await db.prepare('INSERT INTO quiz_honor (student_name,class_name,gold,blue) VALUES (?,?,?,?)')
          .bind(studentName, cls, record.mode === 'test' ? starsEarned : 0, record.mode === 'test' ? 0 : starsEarned).run();
      }
    }
    const starData = await honorOf(db, studentName);
    return { starData, starsEarned, isReadingQuiz: isReading, readingStarCount: readStars, readingStarLimit: READING_STAR_LIMIT, readingStarLimitReached: isReading && readStars >= READING_STAR_LIMIT, limitReached, limitMessage };
  },

  async getHonorRoll(db, [userClass], me) {
    const rows = (await db.prepare('SELECT student_name, class_name, gold, blue FROM quiz_honor').all()).results || [];
    const all = rows.map((r) => ({ name: r.student_name, className: r.class_name || '未知', goldStars: r.gold, blueStars: r.blue })).filter((s) => s.name);
    const top = (arr, k) => [...arr].filter((s) => s[k] > 0).sort((a, b) => b[k] - a[k]).slice(0, 5);
    const cls = all.filter((s) => s.className === String(userClass || '').trim());
    // 全校榜只排同年級，避免五年級與六年級混榜
    const grade = gradeOf(me ? me.className : userClass);
    const school = grade ? all.filter((s) => gradeOf(s.className) === grade) : all;
    return { classGold: top(cls, 'goldStars'), classBlue: top(cls, 'blueStars'), schoolGold: top(school, 'goldStars'), schoolBlue: top(school, 'blueStars') };
  },

  teacherScope(me, cls) {
    const target = String(cls || '').trim() || me.className || '';
    if (me.role === '學年代表') return target;
    if (me.role === '老師' && String(me.diffGroup || '').includes('科任')) {
      const myGrade = gradeOf(me.className);
      if (myGrade && target && gradeOf(target) !== myGrade) {
        throw new Error('科任老師僅可切換同一年級班級');
      }
      return target;
    }
    return me.className;
  },

  canTeacherAccessClass(me, cls) {
    if (!me) return false;
    if (me.role === '學年代表') return true;
    if (me.role !== '老師') return false;
    const target = String(cls || '').trim();
    if (!target || target === me.className) return true;
    if (String(me.diffGroup || '').includes('科任')) {
      const myGrade = gradeOf(me.className);
      return !myGrade || gradeOf(target) === myGrade;
    }
    return false;
  },

  async getClassStudentsData(db, [teacherClass], me) {
    const cls = FNS.teacherScope(me, teacherClass);
    const users = (await db.prepare("SELECT name, diff_group FROM quiz_users WHERE role='學生' AND class_name=?").bind(cls).all()).results || [];
    const honors = (await db.prepare('SELECT student_name, gold, blue FROM quiz_honor').all()).results || [];
    const hm = new Map(honors.map((h) => [h.student_name, h]));
    return users.map((u) => ({ name: u.name, group: u.diff_group || '', gold: hm.get(u.name)?.gold || 0, blue: hm.get(u.name)?.blue || 0 }));
  },

  async getClassQuizOverview(db, [teacherClass], me) {
    const cls = FNS.teacherScope(me, teacherClass);
    const students = (await db.prepare("SELECT name, diff_group FROM quiz_users WHERE role='學生' AND class_name=? ORDER BY name").bind(cls).all()).results || [];
    const quizzes = (await db.prepare("SELECT quiz_name, COUNT(*) AS total_questions, SUM(CASE WHEN TRIM(COALESCE(article,''))<>'' THEN 1 ELSE 0 END) AS reading_questions FROM quiz_questions GROUP BY quiz_name ORDER BY quiz_name").all()).results || [];
    const cfgs = (await db.prepare('SELECT quiz_name, target_group, status FROM quiz_configs').all()).results || [];
    const attempts = (await db.prepare("SELECT a.student_name, a.quiz_name, a.accuracy, a.created_at, a.details FROM quiz_attempts a JOIN quiz_users u ON u.name=a.student_name WHERE u.role='學生' AND u.class_name=? ORDER BY a.id ASC").bind(cls).all()).results || [];

    const cfgMap = new Map(cfgs.map((c) => [c.quiz_name, c]));
    const attemptsByQuiz = new Map();
    for (const a of attempts) {
      if (!attemptsByQuiz.has(a.quiz_name)) attemptsByQuiz.set(a.quiz_name, new Map());
      const perStudent = attemptsByQuiz.get(a.quiz_name);
      if (!perStudent.has(a.student_name)) perStudent.set(a.student_name, []);
      perStudent.get(a.student_name).push(a);
    }

    const totalStudents = students.length;
    return quizzes.map((q) => {
      const isReading = (q.reading_questions || 0) > 0;
      const totalQuestions = q.total_questions || 0;
      const cfg = cfgMap.get(q.quiz_name) || {};
      const perStudent = attemptsByQuiz.get(q.quiz_name) || new Map();
      let answeredCount = 0, attemptCount = 0, accuracySum = 0, masteredCount = 0, lastDate = '';
      const rows = students.map((s) => {
        const list = perStudent.get(s.name) || [];
        attemptCount += list.length;
        let bestAccuracy = 0, lastAccuracy = 0, lastAt = '', readingStars = 0;
        const correctSet = new Set();
        for (const a of list) {
          let details = null;
          try { details = JSON.parse(a.details); } catch { /* ignore */ }
          const qs = (details && Array.isArray(details.questions)) ? details.questions : [];
          const acc = qs.length > 0
            ? (qs.filter((qq) => qq.isCorrect).length / qs.length) * 100
            : (parseFloat(fmtAccuracy(a.accuracy)) || 0);
          bestAccuracy = Math.max(bestAccuracy, acc);
          lastAccuracy = acc;
          if (isReading && qs.length > 0 && acc >= 80) readingStars++;
          qs.forEach((qq) => { if (qq.isCorrect && qq.question) correctSet.add(qq.question); });
          lastAt = fmtDate(a.created_at);
        }
        const mastered = !isReading && totalQuestions > 0 && correctSet.size >= totalQuestions;
        const stars = Math.min(READING_STAR_LIMIT, readingStars);
        let status = '未作答';
        if (list.length > 0) status = isReading ? `已作答（${stars}/${READING_STAR_LIMIT} 星）` : (mastered ? '已精熟' : '已作答');
        if (list.length > 0) answeredCount++;
        if (mastered || (isReading && stars >= READING_STAR_LIMIT)) masteredCount++;
        if (list.length > 0) accuracySum += bestAccuracy;
        if (lastAt && lastAt > lastDate) lastDate = lastAt;
        return {
          name: s.name, group: s.diff_group || '', attempts: list.length,
          lastDate: lastAt, bestAccuracy: Math.round(bestAccuracy),
          lastAccuracy: Math.round(lastAccuracy), mastered, readingStars: stars,
          status,
        };
      });
      return {
        name: q.quiz_name,
        group: cfg.target_group || '',
        configStatus: cfg.status || '未派卷',
        isReading,
        totalQuestions,
        totalStudents,
        answeredCount,
        rate: totalStudents > 0 ? Math.round((answeredCount / totalStudents) * 100) : 0,
        attemptCount,
        avgBestAccuracy: answeredCount > 0 ? Math.round(accuracySum / answeredCount) : 0,
        masteredCount,
        lastDate,
        students: rows,
      };
    });
  },

  async updateStudentGroup(db, [studentName, newGroup], me) {
    const s = await db.prepare("SELECT name, class_name FROM quiz_users WHERE role='學生' AND name=?").bind(studentName).first();
    if (!s) return false;
    if (me.role === '老師' && s.class_name !== me.className) throw new Error('無權限');
    await db.prepare('UPDATE quiz_users SET diff_group=? WHERE username IN (SELECT username FROM quiz_users WHERE role=? AND name=?)').bind(String(newGroup || ''), '學生', studentName).run();
    return true;
  },

  async getAllStudents(db, [teacherClass], me) {
    const cls = FNS.teacherScope(me, teacherClass);
    const rows = (await db.prepare("SELECT DISTINCT name FROM quiz_users WHERE role='學生' AND class_name=?").bind(cls).all()).results || [];
    return rows.map((r) => r.name);
  },

  async getAllUniqueQuizzes(db) {
    const metaObj = await getQuizMetaSummary(db);
    return Object.keys(metaObj).sort();
  },

  async getManageableQuizzes(db) {
    const rows = (await db.prepare('SELECT quiz_name, target_group, status, code, grade FROM quiz_configs ORDER BY quiz_name').all()).results || [];
    return rows.map((r) => ({ name: r.quiz_name, group: r.target_group || '', status: r.status || '關閉', code: r.code || '', grade: r.grade || '' }));
  },

  async saveQuizConfig(db, [config], me) {
    if (me.role !== '學年代表') throw new Error('無權限');
    const existed = await db.prepare('SELECT grade FROM quiz_configs WHERE quiz_name=?').bind(config.name).first();
    const grade = config.grade === undefined || config.grade === null
      ? (existed ? existed.grade || '' : inferGrade(config.name))
      : String(config.grade).trim();
    await db.prepare(
      'INSERT INTO quiz_configs (quiz_name,target_group,status,code,grade) VALUES (?,?,?,?,?) ' +
      'ON CONFLICT(quiz_name) DO UPDATE SET target_group=excluded.target_group, status=excluded.status, code=excluded.code, grade=excluded.grade'
    ).bind(config.name, config.group || '', config.status || '關閉', config.code || '', grade).run();
    return true;
  },

  async deleteQuizConfig(db, [quizName], me) {
    if (me.role !== '學年代表') throw new Error('無權限');
    await db.prepare('DELETE FROM quiz_configs WHERE quiz_name=?').bind(quizName).run();
    return true;
  },

  // ===== 帳號管理（學年代表專用） =====
  async listUsers(db) {
    const rows = (await db.prepare('SELECT username, role, class_name, name, diff_group FROM quiz_users ORDER BY role, class_name, name').all()).results || [];
    return rows.map((r) => ({ username: r.username, role: r.role, className: r.class_name || '', name: r.name || '', diffGroup: r.diff_group || '' }));
  },

  async createUser(db, [u]) {
    const username = String(u.username || '').trim();
    const password = String(u.password || '');
    const role = String(u.role || '').trim();
    if (!username || !password || !role) throw new Error('帳號、密碼、身份為必填');
    if (password.length < 4) throw new Error('密碼至少 4 碼');
    if (!['學生', '老師', '學年代表'].includes(role)) throw new Error('身份錯誤');
    const exists = await db.prepare('SELECT username FROM quiz_users WHERE username=?').bind(username).first();
    if (exists) throw new Error('帳號已存在');
    await db.prepare('INSERT INTO quiz_users (username, role, class_name, name, diff_group, password_hash) VALUES (?,?,?,?,?,?)')
      .bind(username, role, String(u.className || '').trim(), String(u.name || '').trim(), String(u.diffGroup || '').trim(), await sha256hex(password)).run();
    return true;
  },

  async deleteUser(db, [username], me) {
    username = String(username || '').trim();
    if (!username) throw new Error('缺少帳號');
    if (username === me.username) throw new Error('不能刪除自己的帳號');
    const target = await db.prepare('SELECT role FROM quiz_users WHERE username=?').bind(username).first();
    if (!target) throw new Error('帳號不存在');
    await db.batch([
      db.prepare('DELETE FROM quiz_sessions WHERE username=?').bind(username),
      db.prepare('DELETE FROM quiz_users WHERE username=?').bind(username),
    ]);
    return true;
  },

  async resetPassword(db, [username, newPassword]) {
    username = String(username || '').trim();
    newPassword = String(newPassword || '');
    if (!username || !newPassword) throw new Error('帳號與新密碼為必填');
    if (newPassword.length < 4) throw new Error('密碼至少 4 碼');
    const target = await db.prepare('SELECT username FROM quiz_users WHERE username=?').bind(username).first();
    if (!target) throw new Error('帳號不存在');
    await db.batch([
      db.prepare('UPDATE quiz_users SET password_hash=? WHERE username=?').bind(await sha256hex(newPassword), username),
      db.prepare('DELETE FROM quiz_sessions WHERE username=?').bind(username),  // 強制該帳號重新登入
    ]);
    return true;
  },

  async changeMyPassword(db, [oldPassword, newPassword], me) {
    const oldP = String(oldPassword || '');
    const newP = String(newPassword || '');
    if (!oldP || !newP) throw new Error('請輸入目前密碼與新密碼');
    if (newP.length < 4) throw new Error('新密碼至少需要 4 碼');
    const row = await db.prepare('SELECT password_hash FROM quiz_users WHERE username=?').bind(me.username).first();
    if (!row || row.password_hash !== (await sha256hex(oldP))) {
      throw new Error('目前密碼不正確');
    }
    await db.prepare('UPDATE quiz_users SET password_hash=? WHERE username=?')
      .bind(await sha256hex(newP), me.username).run();
    return { ok: true };
  },

  // ===== 初次架設：建立第一位學年代表（僅當資料庫尚無學年代表時有效） =====
  async bootstrapAdmin(db, [{ username = 'admin', name = '系統管理員', password } = {}], _me, env) {
    const existing = await db.prepare("SELECT COUNT(*) AS cnt FROM quiz_users WHERE role='學年代表'").first();
    if (Number(existing?.cnt || 0) > 0) {
      throw new Error('系統已存在管理員帳號，請直接登入');
    }
    const rawPass = String(password || env?.DEFAULT_ADMIN_PASSWORD || '').trim();
    if (rawPass.length < 4) throw new Error('請提供至少 4 碼的管理員密碼（或設定 DEFAULT_ADMIN_PASSWORD）');
    const uname = String(username || 'admin').trim();
    const dname = String(name || '系統管理員').trim();
    const schoolYear = String(env?.SCHOOL_YEAR || '115').trim();
    await db.prepare(
      'INSERT INTO quiz_users (username, role, class_name, name, diff_group, password_hash, school_year) VALUES (?,?,?,?,?,?,?)'
    ).bind(uname, '學年代表', '', dname, '', await sha256hex(rawPass), schoolYear).run();
    return { username: uname, role: '學年代表', name: dname };
  },

  // ===== 批次匯入使用者（學年代表專用，供網頁上傳 CSV） =====
  // users: [{ username, role, className, name, diffGroup, password }]
  async importUsersBatch(db, [{ users = [], schoolYear } = {}], _me, env) {
    if (!Array.isArray(users) || users.length === 0) throw new Error('請提供使用者資料');
    const sy = String(schoolYear || env?.SCHOOL_YEAR || '115').trim();
    const stmts = [];
    for (const u of users) {
      const username = String(u?.username || '').trim();
      const name = String(u?.name || '').trim();
      const password = String(u?.password || '').trim();
      if (!username || !name || !password) continue;
      const role = ['學生', '老師', '學年代表'].includes(u?.role) ? u.role : '學生';
      const className = String(u?.className || '').trim();
      const diffGroup = String(u?.diffGroup || '').trim();
      const hash = await sha256hex(password);
      stmts.push(
        db.prepare(
          'INSERT INTO quiz_users (username, role, class_name, name, diff_group, password_hash, school_year) VALUES (?,?,?,?,?,?,?) ' +
          'ON CONFLICT(username) DO UPDATE SET role=excluded.role, class_name=excluded.class_name, name=excluded.name, diff_group=excluded.diff_group, password_hash=excluded.password_hash, school_year=excluded.school_year'
        ).bind(username, role, className, name, diffGroup, hash, sy)
      );
    }
    if (stmts.length === 0) throw new Error('沒有有效的使用者資料');
    await db.batch(stmts);
    return { imported: stmts.length, schoolYear: sy };
  },

  // ===== 跨學年升級／結業封存（學年代表專用） =====
  // classMap: { "501": "601", "502": "602" }, graduateClasses: ["601", "602"]
  async rolloverSchoolYear(db, [{ newSchoolYear, classMap = {}, graduateClasses = [], clearWrongBook = false } = {}]) {
    const sy = String(newSchoolYear || '').trim();
    if (!sy) throw new Error('請指定新學年度（例如 116）');
    const stmts = [];
    for (const cls of graduateClasses) {
      const c = String(cls || '').trim();
      if (!c) continue;
      stmts.push(db.prepare("DELETE FROM quiz_sessions WHERE username IN (SELECT username FROM quiz_users WHERE role='學生' AND class_name=?)").bind(c));
      stmts.push(db.prepare("DELETE FROM quiz_users WHERE role='學生' AND class_name=?").bind(c));
    }
    for (const [oldCls, newCls] of Object.entries(classMap || {})) {
      const o = String(oldCls || '').trim();
      const n = String(newCls || '').trim();
      if (!o || !n) continue;
      stmts.push(db.prepare("UPDATE quiz_users SET class_name=?, school_year=? WHERE role='學生' AND class_name=?").bind(n, sy, o));
      stmts.push(db.prepare('UPDATE quiz_honor SET class_name=? WHERE class_name=?').bind(n, o));
    }
    if (clearWrongBook) {
      stmts.push(db.prepare("UPDATE quiz_wrong_book SET status='cleared' WHERE status='active'"));
    }
    if (stmts.length > 0) await db.batch(stmts);
    return { newSchoolYear: sy, operations: stmts.length };
  },

  // ===== CSV 題庫匯入（學年代表專用） =====
  // questions: [{question, opt1..opt4, article}]，opt1 視為正解（與 add-quiz.mjs 同格式）
  // mode: 'append' 疊加 / 'replace' 整卷取代（含派卷設定重建）
  async importQuestions(db, [{ quiz, questions, mode, group, status, code, grade }]) {
    quiz = String(quiz || '').trim();
    if (!quiz) throw new Error('缺少試卷名稱');
    if (!Array.isArray(questions) || questions.length === 0) throw new Error('沒有題目');
    if (questions.length > 100) throw new Error('單次最多 100 題，請分批上傳');
    const existed = await db.prepare('SELECT grade FROM quiz_configs WHERE quiz_name=?').bind(quiz).first();
    const g = grade === undefined || grade === null
      ? (existed ? existed.grade || '' : inferGrade(quiz))
      : String(grade).trim();
    const stmts = [];
    if (mode === 'replace') {
      stmts.push(db.prepare('DELETE FROM quiz_questions WHERE quiz_name=?').bind(quiz));
    }
    for (const q of questions) {
      const text = String(q.question || '').trim();
      const o1 = String(q.opt1 || '').trim();
      if (!text || !o1) continue;
      stmts.push(db.prepare('INSERT INTO quiz_questions (quiz_name,question,opt1,opt2,opt3,opt4,answer,article) VALUES (?,?,?,?,?,?,?,?)')
        .bind(quiz, text, o1, String(q.opt2 || '').trim(), String(q.opt3 || '').trim(), String(q.opt4 || '').trim(), o1, String(q.article || '').trim()));
    }
    if (stmts.length === 0) throw new Error('沒有有效題目');
    stmts.push(db.prepare(
      'INSERT INTO quiz_configs (quiz_name,target_group,status,code,grade) VALUES (?,?,?,?,?) ' +
      'ON CONFLICT(quiz_name) DO UPDATE SET target_group=excluded.target_group, status=excluded.status, code=excluded.code, grade=excluded.grade'
    ).bind(quiz, String(group || ''), status === '關閉' ? '關閉' : '開啟', String(code || ''), g));
    await db.batch(stmts);
    await invalidateQuizMetaSummary(db);
    return { quiz, added: stmts.length - (mode === 'replace' ? 2 : 1) };
  },

  async getMe(_db, _args, me) {
    return me;
  },

  async getWrongBook(db, [subject], me) {
    const todayStr = twNow().toISOString().slice(0, 10);
    const rows = (await db.prepare(
      'SELECT id, quiz_name, question, wrong_count, consecutive_correct, status, last_wrong_at, last_correct_date, cleared_at, COALESCE(from_live, 0) AS from_live FROM quiz_wrong_book WHERE student_name=? ORDER BY last_wrong_at DESC'
    ).bind(me.name).all()).results || [];

    const activeRows = rows.filter((r) => r.status === 'active');
    const clearedCount = rows.filter((r) => r.status === 'cleared').length;
    const h = await db.prepare('SELECT wrong_cleared_rewarded FROM quiz_honor WHERE student_name=?').bind(me.name).first();
    const rewarded = h ? (h.wrong_cleared_rewarded || 0) : 0;

    // 撈出題庫對應選項（自動剝除任何殘留的 (錯題練習) 後綴，並支援題幹 fallback）
    const cleanName = (s) => String(s || '').replace(/(?:\s*\(錯題練習\))+$/, '').trim();
    const quizNames = [...new Set(activeRows.flatMap((r) => [r.quiz_name, cleanName(r.quiz_name)]))];
    const qMap = new Map();
    for (const qn of quizNames) {
      if (!qn) continue;
      const qRows = (await db.prepare('SELECT question, opt1, opt2, opt3, opt4, answer, article FROM quiz_questions WHERE quiz_name=?').bind(qn).all()).results || [];
      for (const qr of qRows) {
        qMap.set(`${qn}|||${qr.question}`, qr);
      }
    }

    const subj = String(subject || '').trim();
    const matchSubj = (r) => !subj || subj === 'all' || r.quiz_name.includes(subj);

    const filteredActive = activeRows.filter(matchSubj);
    const items = [];
    for (const r of filteredActive) {
      const cn = cleanName(r.quiz_name);
      let qInfo = qMap.get(`${r.quiz_name}|||${r.question}`) || qMap.get(`${cn}|||${r.question}`);
      if (!qInfo) {
        qInfo = await db.prepare('SELECT question, opt1, opt2, opt3, opt4, answer, article FROM quiz_questions WHERE question=? LIMIT 1')
          .bind(r.question).first();
      }
      const options = qInfo ? orderOrShuffleOptions([qInfo.opt1, qInfo.opt2, qInfo.opt3, qInfo.opt4]) : [];
      items.push({
        id: r.id,
        quizName: cn || r.quiz_name,
        question: r.question,
        wrongCount: r.wrong_count,
        consecutiveCorrect: r.consecutive_correct,
        status: 'active',
        lastWrongAt: r.last_wrong_at,
        lastCorrectDate: r.last_correct_date,
        fromLive: !!r.from_live,
        canChallengeToday: r.last_correct_date !== todayStr && options.length > 0,
        alreadyDoneToday: r.last_correct_date === todayStr,
        options,
        answer: qInfo ? qInfo.answer : '',
        article: qInfo && String(qInfo.article || '').trim() ? qInfo.article : null,
      });
    }
    items.sort((a, b) => (b.canChallengeToday - a.canChallengeToday) || ((b.fromLive ? 1 : 0) - (a.fromLive ? 1 : 0)) || (b.wrongCount - a.wrongCount));

    const clearedItems = rows
      .filter((r) => r.status === 'cleared' && matchSubj(r))
      .sort((a, b) => String(b.cleared_at || '').localeCompare(String(a.cleared_at || '')))
      .slice(0, 50)
      .map((r) => ({
        id: r.id,
        quizName: r.quiz_name,
        question: r.question,
        wrongCount: r.wrong_count,
        consecutiveCorrect: 2,
        status: 'cleared',
        lastWrongAt: r.last_wrong_at,
        clearedAt: r.cleared_at,
        canChallengeToday: false,
        alreadyDoneToday: false,
        options: [],
        answer: '',
        article: null,
      }));

    return {
      todayStr,
      activeCount: activeRows.length,
      clearedCount,
      rewardedStars: rewarded,
      nextRewardIn: 5 - (clearedCount % 5),
      items,
      clearedItems,
    };
  },

  async submitWrongBookPractice(db, [results], me) {
    const list = Array.isArray(results) ? results : [];
    const nowTw = twNow().toISOString().slice(0, 19).replace('T', ' ');
    const todayStr = nowTw.slice(0, 10);
    const outcomes = [];
    let newlyClearedCount = 0;

    for (const item of list) {
      const qn = String(item.quizName || '').trim();
      const qt = String(item.question || '').trim();
      if (!qn || !qt) continue;

      const cur = await db.prepare(
        'SELECT id, consecutive_correct, last_correct_date, status FROM quiz_wrong_book WHERE student_name=? AND quiz_name=? AND question=?'
      ).bind(me.name, qn, qt).first();
      if (!cur) continue;

      if (!item.isCorrect) {
        await db.prepare(
          "UPDATE quiz_wrong_book SET wrong_count=wrong_count+1, consecutive_correct=0, status='active', last_wrong_at=?, last_correct_date='', cleared_at='' WHERE id=?"
        ).bind(nowTw, cur.id).run();
        outcomes.push({ question: qt, result: 'wrong' });
      } else if (cur.status === 'active') {
        if ((cur.consecutive_correct || 0) === 0) {
          await db.prepare('UPDATE quiz_wrong_book SET consecutive_correct=1, last_correct_date=? WHERE id=?')
            .bind(todayStr, cur.id).run();
          outcomes.push({ question: qt, result: 'step1' });
        } else if (cur.last_correct_date !== todayStr) {
          await db.prepare("UPDATE quiz_wrong_book SET consecutive_correct=2, status='cleared', last_correct_date=?, cleared_at=? WHERE id=?")
            .bind(todayStr, nowTw, cur.id).run();
          newlyClearedCount += 1;
          outcomes.push({ question: qt, result: 'cleared' });
        } else {
          outcomes.push({ question: qt, result: 'same_day' });
        }
      }
    }

    const counts = await db.prepare(
      "SELECT SUM(CASE WHEN status='cleared' THEN 1 ELSE 0 END) AS cleared_cnt, SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) AS active_cnt FROM quiz_wrong_book WHERE student_name=?"
    ).bind(me.name).first();
    const totalCleared = counts?.cleared_cnt || 0;
    const activeRemaining = counts?.active_cnt || 0;

    const targetStars = Math.floor(totalCleared / 5);
    let bonusStars = 0;
    const h = await db.prepare('SELECT student_name, wrong_cleared_rewarded FROM quiz_honor WHERE student_name=?').bind(me.name).first();
    const prevRewarded = h ? (h.wrong_cleared_rewarded || 0) : 0;
    if (targetStars > prevRewarded) {
      bonusStars = targetStars - prevRewarded;
      if (h) {
        await db.prepare('UPDATE quiz_honor SET blue=blue+?, wrong_cleared_rewarded=? WHERE student_name=?')
          .bind(bonusStars, targetStars, me.name).run();
      } else {
        await db.prepare('INSERT INTO quiz_honor (student_name, class_name, gold, blue, wrong_cleared_rewarded) VALUES (?,?,0,?,?)')
          .bind(me.name, me.className || '未知', bonusStars, targetStars).run();
      }
    }
    const starData = await honorOf(db, me.name);
    return { outcomes, newlyClearedCount, bonusStars, totalCleared, activeRemaining, starData };
  },

  async getClassWrongBookSummary(db, [teacherClass], me) {
    const cls = FNS.teacherScope(me, teacherClass);
    const students = (await db.prepare("SELECT name, diff_group FROM quiz_users WHERE role='學生' AND class_name=? ORDER BY name").bind(cls).all()).results || [];
    const studentSet = new Set(students.map((s) => s.name));
    if (studentSet.size === 0) {
      return { className: cls, classTotals: { totalActive: 0, totalCleared: 0, studentCountWithActive: 0 }, studentStats: [], topWrongQuestions: [] };
    }

    const placeholders = students.map(() => '?').join(',');
    const rows = (await db.prepare(
      `SELECT student_name, quiz_name, question, wrong_count, consecutive_correct, status, last_wrong_at FROM quiz_wrong_book WHERE student_name IN (${placeholders})`
    ).bind(...students.map((s) => s.name)).all()).results || [];

    const sMap = new Map(students.map((s) => [s.name, { name: s.name, group: s.diff_group || '', activeCount: 0, clearedCount: 0, totalWrongCount: 0 }]));
    const qMap = new Map();
    let totalActive = 0;
    let totalCleared = 0;

    for (const r of rows) {
      const st = sMap.get(r.student_name);
      if (st) {
        st.totalWrongCount += r.wrong_count || 0;
        if (r.status === 'active') { st.activeCount += 1; totalActive += 1; }
        else if (r.status === 'cleared') { st.clearedCount += 1; totalCleared += 1; }
      }
      if (r.status === 'active') {
        const key = `${r.quiz_name}|||${r.question}`;
        if (!qMap.has(key)) {
          qMap.set(key, { quizName: r.quiz_name, question: r.question, activeStudentsCount: 0, totalWrongCount: 0, students: [] });
        }
        const qEntry = qMap.get(key);
        qEntry.activeStudentsCount += 1;
        qEntry.totalWrongCount += r.wrong_count || 0;
        qEntry.students.push(r.student_name);
      }
    }

    const studentStats = [...sMap.values()].sort((a, b) => (b.activeCount - a.activeCount) || (b.totalWrongCount - a.totalWrongCount));
    const topWrongQuestions = [...qMap.values()]
      .sort((a, b) => (b.activeStudentsCount - a.activeStudentsCount) || (b.totalWrongCount - a.totalWrongCount))
      .slice(0, 10);

    return {
      className: cls,
      classTotals: {
        totalActive,
        totalCleared,
        studentCountWithActive: studentStats.filter((s) => s.activeCount > 0).length,
      },
      studentStats,
      topWrongQuestions,
    };
  },

  async startLiveExam(db, [quizName, count, title, teacherClass, showAnswerMode], me) {
    const cls = FNS.teacherScope(me, teacherClass);
    const qn = String(quizName || '').trim();
    if (!cls || !qn) throw new Error('請選擇班級與考卷');
    const ansMode = showAnswerMode === 'after_end' ? 'after_end' : 'immediate';

    const rows = (await db.prepare(
      'SELECT question, opt1, opt2, opt3, opt4, answer, article FROM quiz_questions WHERE quiz_name=?'
    ).bind(qn).all()).results || [];
    if (rows.length === 0) throw new Error('此考卷尚無題目');

    const all = rows.map((r) => ({
      question: r.question,
      answer: r.answer,
      options: orderOrShuffleOptions([r.opt1, r.opt2, r.opt3, r.opt4]),
      article: String(r.article || '').trim() || null,
    }));
    const isReading = all.some((qq) => qq.article);
    const cnt = count === 'all' || !count ? all.length : Math.min(all.length, Math.max(1, Number(count) || all.length));
    const picked = (isReading ? all : shuffle(all)).slice(0, cnt);

    const nowTw = twNow().toISOString().slice(0, 19).replace('T', ' ');
    // 將該班先前的 active 場次設為結束（若為 after_end 模式則補寫入答題紀錄與錯題本）
    const prevActive = (await db.prepare(
      "SELECT id, quiz_name, status, show_answer_mode FROM quiz_live_sessions WHERE class_name=? AND status='active'"
    ).bind(cls).all()).results || [];
    for (const ps of prevActive) {
      await finalizeLiveSessionRecords(db, ps, nowTw);
    }
    await db.prepare("UPDATE quiz_live_sessions SET status='ended', ended_at=? WHERE class_name=? AND status='active'")
      .bind(nowTw, cls).run();

    const sessTitle = String(title || '').trim() || `${qn} 課堂評量`;
    const res = await db.prepare(
      "INSERT INTO quiz_live_sessions (class_name, quiz_name, title, status, show_answer_mode, question_count, questions_json, created_by, created_at) VALUES (?,?,?,'active',?,?,?,?,?)"
    ).bind(cls, qn, sessTitle, ansMode, picked.length, JSON.stringify(picked), me.name, nowTw).run();

    return {
      sessionId: res.meta?.last_row_id,
      className: cls,
      quizName: qn,
      title: sessTitle,
      questionCount: picked.length,
    };
  },

  async endLiveExam(db, [sessionId], me) {
    const sid = Number(sessionId);
    const sess = await db.prepare('SELECT id, class_name, quiz_name, status, show_answer_mode FROM quiz_live_sessions WHERE id=?').bind(sid).first();
    if (!sess) throw new Error('找不到場次');
    if (!FNS.canTeacherAccessClass(me, sess.class_name)) throw new Error('無權操作其他班級場次');

    const nowTw = twNow().toISOString().slice(0, 19).replace('T', ' ');
    await finalizeLiveSessionRecords(db, sess, nowTw);
    await db.prepare("UPDATE quiz_live_sessions SET status='ended', ended_at=? WHERE id=?").bind(nowTw, sid).run();
    return { ok: true, endedAt: nowTw };
  },

  async deleteLiveExam(db, [sessionId], me) {
    const sid = Number(sessionId);
    const sess = await db.prepare('SELECT id, class_name FROM quiz_live_sessions WHERE id=?').bind(sid).first();
    if (!sess) throw new Error('找不到場次');
    if (!FNS.canTeacherAccessClass(me, sess.class_name)) throw new Error('無權刪除其他班級場次');

    await db.batch([
      db.prepare('DELETE FROM quiz_live_progress WHERE session_id=?').bind(sid),
      db.prepare('DELETE FROM quiz_live_submissions WHERE session_id=?').bind(sid),
      db.prepare('DELETE FROM quiz_live_sessions WHERE id=?').bind(sid),
    ]);
    return { ok: true };
  },

  async toggleLiveExamMakeup(db, [sessionId], me) {
    const sid = Number(sessionId);
    const sess = await db.prepare('SELECT id, class_name, allow_makeup FROM quiz_live_sessions WHERE id=?').bind(sid).first();
    if (!sess) throw new Error('找不到場次');
    if (!FNS.canTeacherAccessClass(me, sess.class_name)) throw new Error('無權操作其他班級場次');
    const next = sess.allow_makeup ? 0 : 1;
    await db.prepare('UPDATE quiz_live_sessions SET allow_makeup=? WHERE id=?').bind(next, sid).run();
    return { ok: true, allowMakeup: next };
  },

  async getStudentMakeupExams(db, _args, me) {
    if (!me.className) return [];
    const rows = (await db.prepare(
      "SELECT s.id, s.title, s.quiz_name, s.question_count, s.created_at FROM quiz_live_sessions s " +
      "WHERE s.class_name=? AND s.status='ended' AND s.allow_makeup=1 " +
      "AND NOT EXISTS (SELECT 1 FROM quiz_live_submissions sub WHERE sub.session_id=s.id AND sub.student_name=?) " +
      "ORDER BY s.id DESC"
    ).bind(me.className, me.name).all()).results || [];
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      quizName: r.quiz_name,
      questionCount: r.question_count,
      createdAt: r.created_at,
    }));
  },

  async getMakeupLiveExam(db, [sessionId], me) {
    const sid = Number(sessionId);
    const sess = await db.prepare(
      "SELECT id, class_name, quiz_name, title, status, allow_makeup, question_count, questions_json, created_at FROM quiz_live_sessions WHERE id=?"
    ).bind(sid).first();
    if (!sess || !sess.allow_makeup) throw new Error('此場次未開放補考');
    if (me.role === '學生' && sess.class_name !== me.className) throw new Error('非本班評量場次');
    const sub = await db.prepare('SELECT id FROM quiz_live_submissions WHERE session_id=? AND student_name=?')
      .bind(sid, me.name).first();
    if (sub) throw new Error('你已經完成這場測驗囉！');

    const questions = JSON.parse(sess.questions_json || '[]').map((q) => ({
      question: q.question,
      options: q.options,
      article: q.article || null,
    }));
    return {
      id: sess.id,
      className: sess.class_name,
      quizName: sess.quiz_name,
      title: sess.title,
      questionCount: sess.question_count,
      createdAt: sess.created_at,
      alreadySubmitted: false,
      questions,
    };
  },

  async getActiveLiveExam(db, _args, me) {
    if (!me.className) return null;
    const sess = await db.prepare(
      "SELECT id, class_name, quiz_name, title, status, show_answer_mode, question_count, questions_json, created_at FROM quiz_live_sessions WHERE class_name=? AND status='active' ORDER BY id DESC LIMIT 1"
    ).bind(me.className).first();
    if (!sess) return null;

    const sub = await db.prepare(
      'SELECT score, total, answers_json, submitted_at FROM quiz_live_submissions WHERE session_id=? AND student_name=?'
    ).bind(sess.id, me.name).first();
    const revealAnswer = !(sess.show_answer_mode === 'after_end' && sess.status === 'active');

    let questions = [];
    try {
      questions = JSON.parse(sess.questions_json || '[]').map((q) => ({
        question: q.question,
        options: q.options,
        article: q.article || null,
      }));
    } catch { /* ignore */ }

    return {
      id: sess.id,
      className: sess.class_name,
      quizName: sess.quiz_name,
      title: sess.title,
      showAnswerMode: sess.show_answer_mode || 'immediate',
      questionCount: sess.question_count,
      createdAt: sess.created_at,
      alreadySubmitted: !!sub,
      submission: sub
        ? {
            revealAnswer,
            score: revealAnswer ? sub.score : null,
            total: sub.total,
            submittedAt: sub.submitted_at,
            details: revealAnswer ? mergeDetailOptions(sub.answers_json, sess.questions_json) : [],
          }
        : null,
      questions: sub ? [] : questions,
    };
  },

  async getStudentLiveExamHistory(db, _args, me) {
    const rows = (await db.prepare(
      'SELECT s.id, s.title, s.quiz_name, s.question_count, s.status, s.show_answer_mode, s.questions_json, sub.score, sub.total, sub.answers_json, sub.submitted_at ' +
      'FROM quiz_live_submissions sub JOIN quiz_live_sessions s ON sub.session_id=s.id ' +
      'WHERE sub.student_name=? ORDER BY sub.id DESC LIMIT 10'
    ).bind(me.name).all()).results || [];

    return rows.map((r) => {
      const revealAnswer = !(r.show_answer_mode === 'after_end' && r.status === 'active');
      return {
        sessionId: r.id,
        title: r.title,
        quizName: r.quiz_name,
        status: r.status,
        showAnswerMode: r.show_answer_mode || 'immediate',
        revealAnswer,
        score: revealAnswer ? r.score : null,
        total: r.total,
        submittedAt: r.submitted_at,
        details: revealAnswer ? mergeDetailOptions(r.answers_json, r.questions_json) : [],
      };
    });
  },

  async submitLiveExam(db, [sessionId, userAnswers], me) {
    const sid = Number(sessionId);
    const sess = await db.prepare(
      'SELECT id, class_name, quiz_name, status, show_answer_mode, questions_json FROM quiz_live_sessions WHERE id=?'
    ).bind(sid).first();
    if (!sess) throw new Error('找不到此課堂評量場次');
    if (sess.class_name !== me.className && me.role === '學生') throw new Error('非本班評量場次');
    const revealAnswer = !(sess.show_answer_mode === 'after_end' && sess.status === 'active');

    const dup = await db.prepare(
      'SELECT score, total, answers_json, submitted_at FROM quiz_live_submissions WHERE session_id=? AND student_name=?'
    ).bind(sid, me.name).first();
    if (dup) {
      return {
        alreadySubmitted: true,
        revealAnswer,
        score: revealAnswer ? dup.score : null,
        total: dup.total,
        details: revealAnswer ? JSON.parse(dup.answers_json || '[]') : [],
      };
    }

    const questions = JSON.parse(sess.questions_json || '[]');
    const ansMap = new Map((Array.isArray(userAnswers) ? userAnswers : []).map((a) => [a.question, a.userAnswer]));
    let correct = 0;
    const details = questions.map((q) => {
      const ua = String(ansMap.get(q.question) ?? '');
      const isCorrect = ua === q.answer;
      if (isCorrect) correct += 1;
      return {
        question: q.question,
        options: q.options || [],
        article: q.article || null,
        userAnswer: ua,
        correctAnswer: q.answer,
        isCorrect,
      };
    });

    const total = questions.length;
    const score = total > 0 ? Math.round((correct / total) * 100) : 0;
    const nowTw = twNow().toISOString().slice(0, 19).replace('T', ' ');

    await db.prepare(
      'INSERT INTO quiz_live_submissions (session_id, student_name, score, total, answers_json, submitted_at) VALUES (?,?,?,?,?,?)'
    ).bind(sid, me.name, score, total, JSON.stringify(details), nowTw).run();

    // 僅在立即公布答案模式下即時寫入答題紀錄與錯題本；after_end 模式等老師收卷時統一入庫以防提前洩題
    if (revealAnswer) {
      await db.prepare(
        'INSERT INTO quiz_attempts (created_at, student_name, quiz_name, mode, accuracy, question_count, details) VALUES (?,?,?,?,?,?,?)'
      ).bind(nowTw, me.name, sess.quiz_name, 'test', `${score}%`, total, JSON.stringify({ questions: details })).run();

      await syncWrongBookOnSave(db, me.name, sess.quiz_name, details, nowTw, true);
    }

    return {
      alreadySubmitted: false,
      revealAnswer,
      score: revealAnswer ? score : null,
      correct: revealAnswer ? correct : null,
      total,
      details: revealAnswer ? details : [],
    };
  },

  async reportLiveProgress(db, [sessionId, answeredCount, totalCount], me) {
    const sid = Number(sessionId);
    if (!sid || !me || !me.name) return { ok: false };
    const nowTw = twNow().toISOString().slice(0, 19).replace('T', ' ');
    const ansCnt = Math.max(0, Number(answeredCount) || 0);
    const totCnt = Math.max(1, Number(totalCount) || 1);
    await db.prepare(
      'INSERT INTO quiz_live_progress (session_id, student_name, answered_count, total_count, updated_at) VALUES (?,?,?,?,?) ' +
      'ON CONFLICT(session_id, student_name) DO UPDATE SET answered_count=excluded.answered_count, total_count=excluded.total_count, updated_at=excluded.updated_at'
    ).bind(sid, me.name, ansCnt, totCnt, nowTw).run();
    return { ok: true };
  },

  async previewQuizQuestions(db, [quizName]) {
    const qn = String(quizName || '').trim();
    if (!qn) throw new Error('請選擇試卷');
    const rows = (await db.prepare(
      'SELECT question, opt1, opt2, opt3, opt4, answer, article FROM quiz_questions WHERE quiz_name=? ORDER BY id ASC'
    ).bind(qn).all()).results || [];
    const cfg = await db.prepare('SELECT status, grade, target_group FROM quiz_configs WHERE quiz_name=?').bind(qn).first();
    return {
      quizName: qn,
      status: cfg?.status || '未設定',
      grade: cfg?.grade || '',
      targetGroup: cfg?.target_group || '',
      totalQuestions: rows.length,
      questions: rows.map((r, i) => ({
        index: i + 1,
        question: r.question,
        options: [r.opt1, r.opt2, r.opt3, r.opt4].filter((o) => String(o || '') !== ''),
        answer: r.answer,
        article: String(r.article || '').trim() || null,
      })),
    };
  },

  async listLiveExams(db, [teacherClass], me) {
    const cls = FNS.teacherScope(me, teacherClass);
    const sessions = (await db.prepare(
      'SELECT id, class_name, quiz_name, title, status, allow_makeup, question_count, created_at, ended_at FROM quiz_live_sessions WHERE class_name=? ORDER BY id DESC LIMIT 20'
    ).bind(cls).all()).results || [];

    const counts = new Map();
    for (const s of sessions) {
      const c = await db.prepare('SELECT COUNT(*) AS cnt FROM quiz_live_submissions WHERE session_id=?').bind(s.id).first();
      counts.set(s.id, c?.cnt || 0);
    }

    const grade = gradeOf(cls);
    const metaObj = await getQuizMetaSummary(db);
    const cfgRows = (await db.prepare('SELECT quiz_name, grade FROM quiz_configs').all()).results || [];
    const gradeMap = new Map(cfgRows.map((c) => [c.quiz_name, String(c.grade || '')]));
    const allQuizzes = Object.entries(metaObj)
      .map(([quiz_name, m]) => ({ quiz_name, qcount: m.totalQuestions || 0, grade: gradeMap.get(quiz_name) || '' }))
      .sort((a, b) => a.quiz_name.localeCompare(b.quiz_name));
    const quizzes = grade
      ? allQuizzes.filter((q) => !q.grade || q.grade === grade || inferGrade(q.quiz_name) === grade)
      : allQuizzes;

    const classRows = (await db.prepare(
      "SELECT DISTINCT class_name FROM quiz_users WHERE role='學生' AND TRIM(COALESCE(class_name,''))<>'' ORDER BY class_name"
    ).all()).results || [];
    const availableClasses = classRows
      .map((r) => String(r.class_name || '').trim())
      .filter((c) => FNS.canTeacherAccessClass(me, c));

    return {
      className: cls,
      availableClasses,
      sessions: sessions.map((s) => ({ ...s, submittedCount: counts.get(s.id) || 0 })),
      quizzes: quizzes.map((q) => ({ quizName: q.quiz_name, count: q.qcount })),
    };
  },

  async getLiveExamAnalysis(db, [sessionId], me) {
    const sid = Number(sessionId);
    const sess = await db.prepare('SELECT * FROM quiz_live_sessions WHERE id=?').bind(sid).first();
    if (!sess) throw new Error('找不到場次');
    if (!FNS.canTeacherAccessClass(me, sess.class_name)) throw new Error('無權檢視其他班級場次');

    const students = (await db.prepare(
      "SELECT name FROM quiz_users WHERE role='學生' AND class_name=? ORDER BY username ASC"
    ).bind(sess.class_name).all()).results || [];
    const subs = (await db.prepare(
      'SELECT student_name, score, total, answers_json, submitted_at FROM quiz_live_submissions WHERE session_id=? ORDER BY submitted_at ASC'
    ).bind(sid).all()).results || [];
    const progs = (await db.prepare(
      'SELECT student_name, answered_count, total_count, updated_at FROM quiz_live_progress WHERE session_id=?'
    ).bind(sid).all()).results || [];

    const subMap = new Map(subs.map((s) => [s.student_name, s]));
    const progMap = new Map(progs.map((p) => [p.student_name, p]));
    const submittedSet = new Set(subs.map((s) => s.student_name));
    const missingStudents = students.map((s) => s.name).filter((n) => !submittedSet.has(n));

    const studentProgress = students.map((s) => {
      const sub = subMap.get(s.name);
      if (sub) {
        return { name: s.name, submitted: true, score: sub.score, answeredCount: sess.question_count, totalCount: sess.question_count, pct: 100 };
      }
      const p = progMap.get(s.name);
      const ansCnt = p ? (p.answered_count || 0) : 0;
      const totCnt = p ? (p.total_count || sess.question_count || 1) : (sess.question_count || 1);
      const pct = Math.min(99, Math.round((ansCnt / Math.max(1, totCnt)) * 100));
      return { name: s.name, submitted: false, score: null, answeredCount: ansCnt, totalCount: totCnt, pct };
    });
    const questions = JSON.parse(sess.questions_json || '[]');
    const submissionRows = subs.map((s) => ({
      studentName: s.student_name,
      score: s.score,
      details: JSON.parse(s.answers_json || '[]'),
    }));

    const avgScore = subs.length > 0 ? Math.round(subs.reduce((a, b) => a + b.score, 0) / subs.length) : 0;
    return {
      mode: 'live',
      session: {
        id: sess.id,
        className: sess.class_name,
        quizName: sess.quiz_name,
        title: sess.title,
        status: sess.status,
        questionCount: sess.question_count,
        createdAt: sess.created_at,
        endedAt: sess.ended_at,
      },
      totalStudents: students.length,
      submittedCount: subs.length,
      avgScore,
      submittedStudents: subs.map((s) => {
        const details = JSON.parse(s.answers_json || '[]');
        const correctCount = details.filter((d) => d.isCorrect).length;
        return {
          name: s.student_name,
          score: s.score,
          correctCount,
          totalCount: details.length || sess.question_count || 0,
          submittedAt: s.submitted_at,
          details,
        };
      }),
      missingStudents,
      rosterOrder: students.map((s) => s.name),
      studentProgress,
      questionAnalysis: buildQuestionAnalysis(questions, submissionRows),
    };
  },

  async getAttemptExamAnalysis(db, [quizName, dateStr, teacherClass], me) {
    const cls = FNS.teacherScope(me, teacherClass);
    const qn = String(quizName || '').trim();
    if (!cls || !qn) throw new Error('請選擇班級與考卷');

    const students = (await db.prepare(
      "SELECT name FROM quiz_users WHERE role='學生' AND class_name=? ORDER BY username ASC"
    ).bind(cls).all()).results || [];
    if (students.length === 0) throw new Error('該班級尚無學生名單');

    const qRows = (await db.prepare(
      'SELECT question, opt1, opt2, opt3, opt4, answer, article FROM quiz_questions WHERE quiz_name=?'
    ).bind(qn).all()).results || [];
    const questions = qRows.map((r) => ({
      question: r.question,
      answer: r.answer,
      options: [r.opt1, r.opt2, r.opt3, r.opt4].filter((o) => String(o || '') !== ''),
      article: String(r.article || '').trim() || null,
    }));

    const placeholders = students.map(() => '?').join(',');
    const dFilter = String(dateStr || '').trim();
    const sql = dFilter && dFilter !== 'all'
      ? `SELECT student_name, accuracy, details, created_at FROM quiz_attempts WHERE quiz_name=? AND student_name IN (${placeholders}) AND substr(created_at,1,10)=? ORDER BY id DESC`
      : `SELECT student_name, accuracy, details, created_at FROM quiz_attempts WHERE quiz_name=? AND student_name IN (${placeholders}) ORDER BY id DESC`;
    const binds = dFilter && dFilter !== 'all'
      ? [qn, ...students.map((s) => s.name), dFilter]
      : [qn, ...students.map((s) => s.name)];
    const attempts = (await db.prepare(sql).bind(...binds).all()).results || [];

    // 每位學生取該篩選條件下最新一次作答
    const latestByStudent = new Map();
    for (const a of attempts) {
      if (!latestByStudent.has(a.student_name)) latestByStudent.set(a.student_name, a);
    }

    const submissionRows = [];
    const submittedStudents = [];
    for (const [sName, a] of latestByStudent.entries()) {
      let qs = [];
      try { qs = JSON.parse(a.details || '{}').questions || []; } catch { qs = []; }
      const okCnt = qs.filter((q) => q.isCorrect).length;
      const score = qs.length > 0 ? Math.round((okCnt / qs.length) * 100) : 0;
      submissionRows.push({ studentName: sName, score, details: qs });
      submittedStudents.push({
        name: sName,
        score,
        correctCount: okCnt,
        totalCount: qs.length,
        submittedAt: a.created_at,
        details: qs,
      });
    }

    const missingStudents = students.map((s) => s.name).filter((n) => !latestByStudent.has(n));
    const avgScore = submittedStudents.length > 0
      ? Math.round(submittedStudents.reduce((a, b) => a + b.score, 0) / submittedStudents.length)
      : 0;

    return {
      mode: 'attempts',
      session: {
        className: cls,
        quizName: qn,
        title: `${qn}（${dFilter && dFilter !== 'all' ? dFilter : '最近一次'} 作答分析）`,
        status: 'ended',
        questionCount: questions.length,
      },
      totalStudents: students.length,
      submittedCount: submittedStudents.length,
      avgScore,
      submittedStudents,
      missingStudents,
      rosterOrder: students.map((s) => s.name),
      questionAnalysis: buildQuestionAnalysis(questions, submissionRows),
    };
  },

  async getAiExplanation(db, [quizName, question, userAnswer, correctAnswer, article], me, env) {
    const qText = String(question || '').trim();
    const uAns = String(userAnswer || '').trim();
    const cAns = String(correctAnswer || '').trim();
    if (!qText || !cAns) throw new Error('缺少題目或正解資訊');

    const cacheKey = await sha256hex(`explain|||${qText}|||${uAns}|||${cAns}`);
    const cached = await db.prepare('SELECT payload FROM quiz_ai_cache WHERE cache_key=?').bind(cacheKey).first();
    if (cached) {
      const parsed = JSON.parse(cached.payload);
      await logAiInteraction(db, me, 'explain', quizName, qText, parsed.socraticHint, 1);
      return { ...parsed, cached: true };
    }

    const stuCode = me.username || me.name;
    const isGeometry = /幾何|圖形|面積|體積|周長|角度|三角形|四邊形|圓形/.test(`${quizName || ''} ${qText}`);
    const sysPrompt = [
      '你是一位親切、有耐心的台灣國小高年級老師，擅長用「蘇格拉底式提問法」引導學生自己想通錯題。',
      '請只輸出合法 JSON 物件，欄位固定為：socraticHint, keyClue, fullExplanation（皆使用繁體中文台灣用語）。',
      '規定：',
      '1. socraticHint（2~3句）：先溫柔肯定思考，點出錯選項與題意的落差（若有提供），再給生活化提示與「引導反問句」，絕不直接爆雷正確答案。',
      '2. keyClue（1句）：簡短關鍵線索或解題口訣。',
      '3. fullExplanation（2~3句）：清楚白話說明為什麼正確答案是對的。',
    ].join('\n');

    const userPrompt = [
      `單元名稱：${quizName || '國小練習'}`,
      article ? `閱讀文本（節錄）：${String(article).slice(0, 600)}` : '',
      `題目：${qText}`,
      uAns ? `學生錯選的答案：${uAns}` : '',
      `正確答案：${cAns}`,
    ].filter(Boolean).join('\n');

    const zenRes = await callZenChat({
      db,
      env,
      studentCode: stuCode,
      action: 'socratic_chat',
      has_image: false,
      is_geometry: isGeometry,
      systemPrompt: sysPrompt,
      messages: [{ role: 'user', content: userPrompt }],
      temperature: 0.6,
      expectJson: true,
    });
    const data = zenRes.data || {};
    const payload = {
      socraticHint: String(data.socraticHint || '再仔細看看題目裡的關鍵字喔！'),
      keyClue: String(data.keyClue || '找出題幹的關鍵條件'),
      fullExplanation: String(data.fullExplanation || `正確答案是「${cAns}」。`),
    };
    const nowTw = twNow().toISOString().slice(0, 19).replace('T', ' ');
    await db.prepare(
      'INSERT INTO quiz_ai_cache (cache_key, kind, payload, created_at) VALUES (?,?,?,?) ' +
      'ON CONFLICT(cache_key) DO UPDATE SET kind=excluded.kind, payload=excluded.payload, created_at=excluded.created_at'
    ).bind(cacheKey, 'explain', JSON.stringify(payload), nowTw).run();

    await logAiInteraction(db, me, 'explain', quizName, qText, payload.socraticHint, 0);
    return { ...payload, cached: false, model: zenRes.model };
  },

  async generateSimilarQuestion(db, [quizName, question, correctAnswer, article], me, env) {
    const qText = String(question || '').trim();
    const cAns = String(correctAnswer || '').trim();
    if (!qText || !cAns) throw new Error('缺少題目資訊');

    const stuCode = me.username || me.name;
    const sysPrompt = [
      '你是一位台灣國小高年級命題老師。請根據原題的核心考點與難度，設計 1 題「考點相同、情境或數字不同」的四選一單選題。',
      '請只輸出合法 JSON 物件，欄位固定為：question, options, answer, explanation（繁體中文台灣用語）。',
      '規定：',
      '1. 若為數學分數題，可使用 HTML <math><mfrac><mn>分子</mn><mn>分母</mn></mfrac></math> 格式；請務必仔細驗算確保唯一正解。',
      '2. options 必須是剛好 4 個彼此不重複的字串選項。',
      '3. answer 必須與 options 中的某一個字串完全一模一樣。',
      '4. explanation（1~2句）：簡短白話解析，供學生作答後查看。',
    ].join('\n');

    const userPrompt = [
      `單元名稱：${quizName || '國小練習'}`,
      article ? `參考閱讀文本：${String(article).slice(0, 600)}` : '',
      `原題目：${qText}`,
      `原正解：${cAns}`,
    ].filter(Boolean).join('\n');

    const zenRes = await callZenChat({
      db,
      env,
      studentCode: stuCode,
      action: 'generate_similar_problem',
      has_image: false,
      is_geometry: false,
      systemPrompt: sysPrompt,
      messages: [{ role: 'user', content: userPrompt }],
      temperature: 0.7,
      expectJson: true,
    });
    const data = zenRes.data || {};
    const opts = Array.isArray(data.options) ? data.options.map((o) => String(o).trim()).filter(Boolean) : [];
    const ans = String(data.answer || '').trim();
    if (opts.length < 2 || !opts.includes(ans)) {
      throw new Error('AI 產生的類題格式異常，請再試一次');
    }

    const out = {
      question: String(data.question || '').trim(),
      options: shuffle(opts),
      answer: ans,
      explanation: String(data.explanation || `正確答案是「${ans}」。`).trim(),
      model: zenRes.model,
    };
    const simCtx = JSON.stringify({ type: 'similar', originalQuestion: qText, generated: out });
    await logAiInteraction(db, me, 'similar', quizName, qText, out.question, 0, simCtx);
    return out;
  },

  async aiChat(db, [reqPayload], me, env) {
    const p = reqPayload || {};
    const stuCode = me.username || me.name;
    // 嚴禁外部參數覆寫模型，僅允許傳入 action / has_image / is_geometry / messages / image_base64
    const zenRes = await callZenChat({
      db,
      env,
      studentCode: stuCode,
      action: String(p.action || ''),
      has_image: Boolean(p.has_image || p.image_base64),
      is_geometry: Boolean(p.is_geometry),
      systemPrompt: p.systemPrompt,
      messages: Array.isArray(p.messages) ? p.messages : [],
      imageBase64: p.image_base64 || '',
      temperature: 0.5,
      expectJson: p.expectJson !== false,
    });
    return {
      model: zenRes.model,
      content: zenRes.content,
      data: zenRes.data,
      usage: zenRes.usage,
    };
  },

  async socraticChatTurn(db, [quizName, question, userAnswer, correctAnswer, article, history], me, env) {
    const qText = String(question || '').trim();
    const uAns = String(userAnswer || '').trim();
    const cAns = String(correctAnswer || '').trim();
    if (!qText || !cAns) throw new Error('缺少題目或正解資訊');

    const stuCode = me.username || me.name;
    const isGeometry = /幾何|圖形|面積|體積|周長|角度|三角形|四邊形|圓形/.test(`${quizName || ''} ${qText}`);

    // 固定 systemPrompt 以最大化觸發 Prompt Caching 90% 折扣
    const sysPrompt = [
      '你是一位親切、有耐心的台灣國小高年級老師，擅長用「蘇格拉底式一問一答」逐步引導學生自己想通錯題。',
      '請使用繁體中文（台灣用語），只輸出合法 JSON 物件，欄位固定為：reply（字串）、solved（布林值）、fullExplanation（字串，簡短1~2句總結解析）。',
      '對話規則：',
      '1. 每次 reply 務必簡短好讀（1~2句回饋 + 1個具體引導小問題），絕對不要長篇大論，也不要直接說出正確答案。',
      '2. 若是對話第1輪：先溫柔指出錯選項與題意的小落差，再問一個最關鍵的線索問題。',
      '3. 若學生在後續對話中回答出正確方向或正確答案：熱情稱讚他並將 solved 設為 true，並在 reply 總結他的想法。',
      '4. 若學生回答「不知道」或答偏了：先鼓勵他，再給更生活化、更小一步的提示繼續引導，solved 維持 false。',
      '5. 數學分數格式規定：絕對不要使用 LaTeX 語法（如 $、\\frac）。請一律使用 HTML <math><mfrac><mn>分子</mn><mn>分母</mn></mfrac></math>（帶分數寫為整數+<math>不加又），或使用中文「分之」表達。',
    ].join('\n');

    const contextHeader = [
      `【題目背景】單元：${quizName || '國小練習'}`,
      article ? `閱讀文本：${String(article).slice(0, 500)}` : '',
      `題目：${qText}`,
      uAns ? `學生原本錯選：${uAns}` : '',
      `正確答案（僅供老師參考，不可直接爆雷）：${cAns}`,
    ].filter(Boolean).join('\n');

    const hist = Array.isArray(history) ? history : [];
    const messages = hist.length === 0
      ? [{ role: 'user', content: `${contextHeader}\n\n請開始第 1 輪引導提問。` }]
      : [
          { role: 'user', content: `${contextHeader}\n\n請開始第 1 輪引導提問。` },
          ...hist.map((m) => ({
            role: m.role === 'assistant' ? 'assistant' : 'user',
            content: String(m.content || '').slice(0, 400),
          })),
        ];

    const zenRes = await callZenChat({
      db,
      env,
      studentCode: stuCode,
      action: 'socratic_chat',
      has_image: false,
      is_geometry: isGeometry,
      systemPrompt: sysPrompt,
      messages,
      temperature: 0.6,
      expectJson: true,
    });

    const data = zenRes.data || {};
    const reply = String(data.reply || '我們再一起看看題目裡的關鍵字，你覺得哪個線索最重要呢？').trim();
    const solved = Boolean(data.solved);
    const fullExplanation = String(data.fullExplanation || `正確答案是「${cAns}」。`).trim();

    const lastUserMsg = hist.length > 0 ? String(hist[hist.length - 1]?.content || '') : '(開場引導)';
    const chatCtx = JSON.stringify({
      type: 'socratic',
      question: qText,
      userAnswer: uAns,
      correctAnswer: cAns,
      solved,
      fullExplanation,
      messages: [
        ...hist.map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: String(m.content || '') })),
        { role: 'assistant', content: reply },
      ],
    });
    await logAiInteraction(db, me, 'explain', quizName, qText, `[學生] ${lastUserMsg} → [AI] ${reply}`, 0, chatCtx);

    return { reply, solved, fullExplanation, model: zenRes.model };
  },

  async parseWrongQuestionFromImage(db, [imageBase64, subjectHint], me, env) {
    const img = String(imageBase64 || '').trim();
    if (!img) throw new Error('請先選擇或拍攝一張錯題照片');
    const stuCode = me.username || me.name;

    const sysPrompt = [
      '你是一位台灣國小高年級老師，擅長辨識學生拍照上傳的紙本考卷或習作錯題，並將其轉化為精簡的數位選擇題（不儲存圖片，只保留純文字以節省空間）。',
      '請只輸出合法 JSON 物件，欄位固定為：subject, question, options, answer, note（繁體中文台灣用語）。',
      '規定：',
      '1. subject：從「國語、數學、社會、自然、英語、其他」中擇一。',
      '2. question：清晰完整轉錄照片中的題目文字（若為數學分數可用 <math><mfrac><mn>分子</mn><mn>分母</mn></mfrac></math>）。',
      '3. options：必須剛好 4 個選項字串。若原題是選擇題就照實轉錄 4 個選項；若原題是計算題或填充題，請保留正確答案並設計 3 個國小生常見的錯誤誘答選項湊成 4 選 1。',
      '4. answer：必須與 options 中的某一個字串完全一模一樣。',
      '5. note：若有看到學生手寫錯誤算式或答案，用 1 句話指出可能錯在哪；若無則填「拍照匯入錯題」。',
    ].join('\n');

    const userPrompt = subjectHint
      ? `這是一題「${subjectHint}」的錯題照片，請幫我辨識並轉成 JSON 題目。`
      : '請幫我辨識這張錯題照片中的主要題目，並轉成 JSON 題目。';

    // has_image: true -> 嚴格路由至 gemini-3.8-flash，並受 300KB 上限、熔斷與限流保護
    const zenRes = await callZenChat({
      db,
      env,
      studentCode: stuCode,
      action: 'ocr_wrong_question',
      has_image: true,
      is_geometry: false,
      systemPrompt: sysPrompt,
      messages: [{ role: 'user', content: userPrompt }],
      imageBase64: img,
      temperature: 0.3,
      expectJson: true,
    });

    const data = zenRes.data || {};
    const opts = Array.isArray(data.options) ? data.options.map((o) => String(o).trim()).filter(Boolean) : [];
    const ans = String(data.answer || '').trim();
    if (!data.question || opts.length < 2 || !opts.includes(ans)) {
      throw new Error('照片辨識失敗或題目不夠清晰，請對焦題目後再拍一次');
    }

    return {
      subject: String(data.subject || subjectHint || '其他').trim(),
      question: String(data.question).trim(),
      options: opts.slice(0, 4),
      answer: ans,
      note: String(data.note || '拍照匯入錯題').trim(),
      model: zenRes.model,
    };
  },

  async savePhotoWrongQuestion(db, [item], me) {
    const subj = String(item?.subject || '其他').trim();
    const qText = String(item?.question || '').trim();
    const ans = String(item?.answer || '').trim();
    const rawOpts = Array.isArray(item?.options) ? item.options.map((o) => String(o).trim()).filter(Boolean) : [];
    if (!qText || !ans || rawOpts.length < 2) throw new Error('題目或選項資料不完整');

    // 確保 opt1 為正解（符合 quiz_questions 規範）
    const distractors = rawOpts.filter((o) => o !== ans);
    const o1 = ans;
    const o2 = distractors[0] || '';
    const o3 = distractors[1] || '';
    const o4 = distractors[2] || '';
    const quizName = `拍照錯題-${subj}`;
    const nowTw = twNow().toISOString().slice(0, 19).replace('T', ' ');

    const existingQ = await db.prepare('SELECT id FROM quiz_questions WHERE quiz_name=? AND question=?')
      .bind(quizName, qText).first();
    if (!existingQ) {
      await db.prepare(
        'INSERT INTO quiz_questions (quiz_name, question, opt1, opt2, opt3, opt4, answer, article) VALUES (?,?,?,?,?,?,?,?)'
      ).bind(quizName, qText, o1, o2, o3, o4, ans, '').run();
      await invalidateQuizMetaSummary(db);
    }

    await db.prepare(
      "INSERT INTO quiz_wrong_book (student_name, quiz_name, question, wrong_count, consecutive_correct, status, last_wrong_at, last_correct_date, cleared_at) VALUES (?,?,?,1,0,'active',?,'','') " +
      "ON CONFLICT(student_name, quiz_name, question) DO UPDATE SET wrong_count=quiz_wrong_book.wrong_count+1, consecutive_correct=0, status='active', last_wrong_at=excluded.last_wrong_at, last_correct_date='', cleared_at=''"
    ).bind(me.name, quizName, qText, nowTw).run();

    const ocrCtx = JSON.stringify({ type: 'ocr', subject: subj, question: qText, options: [o1, o2, o3, o4].filter(Boolean), answer: ans, note: String(item?.note || '') });
    await logAiInteraction(db, me, 'ocr', quizName, qText, String(item?.note || '拍照匯入純文字錯題'), 0, ocrCtx);
    return { ok: true, quizName };
  },

  async getClassAiLogs(db, [teacherClass], me) {
    const cls = FNS.teacherScope(me, teacherClass);
    const todayStr = twNow().toISOString().slice(0, 10);
    const students = (await db.prepare(
      "SELECT username, name FROM quiz_users WHERE role='學生' AND class_name=? ORDER BY name"
    ).bind(cls).all()).results || [];
    if (students.length === 0) return { className: cls, todayCostUsd: 0, usageSummary: [], logs: [] };

    const codes = students.flatMap((s) => [s.username, s.name]).filter(Boolean);
    const placeholders = codes.map(() => '?').join(',');
    const usages = (await db.prepare(
      `SELECT student_code, model_used, COUNT(*) AS cnt, SUM(estimated_cost_usd) AS cost FROM api_usage_logs WHERE date_str=? AND student_code IN (${placeholders}) GROUP BY student_code, model_used`
    ).bind(todayStr, ...codes).all()).results || [];

    const costRow = await db.prepare('SELECT COALESCE(SUM(estimated_cost_usd), 0) AS total_cost FROM api_usage_logs WHERE date_str=?').bind(todayStr).first();
    const todayCostUsd = Number((costRow?.total_cost || 0).toFixed(5));

    const logs = (await db.prepare(
      `SELECT student_name, kind, quiz_name, question, response_summary, full_context, cached, created_at FROM quiz_ai_logs WHERE class_name=? ORDER BY id DESC LIMIT 80`
    ).bind(cls).all()).results || [];

    const totalByStu = new Map();
    for (const l of logs) totalByStu.set(l.student_name, (totalByStu.get(l.student_name) || 0) + 1);

    const uByStu = new Map();
    for (const u of usages) {
      const stu = students.find((s) => s.username === u.student_code || s.name === u.student_code);
      if (!stu) continue;
      if (!uByStu.has(stu.name)) uByStu.set(stu.name, { ex: 0, sim: 0 });
      const entry = uByStu.get(stu.name);
      if (u.model_used === 'gemini-3.5-flash-lite') entry.ex += u.cnt || 0;
      else entry.sim += u.cnt || 0;
    }

    const usageSummary = students.map((s) => {
      const u = uByStu.get(s.name) || { ex: 0, sim: 0 };
      return {
        name: s.name,
        todayExplain: u.ex,
        todaySimilar: u.sim,
        todayTotal: u.ex + u.sim,
        recentLogsCount: totalByStu.get(s.name) || 0,
      };
    }).filter((x) => x.todayTotal > 0 || x.recentLogsCount > 0)
      .sort((a, b) => (b.todayTotal - a.todayTotal) || (b.recentLogsCount - a.recentLogsCount));

    return { className: cls, todayStr, todayCostUsd, usageSummary, logs };
  },
};

async function logAiInteraction(db, me, kind, quizName, question, responseSummary, cached, fullContext = '') {
  if (!me || !me.name) return;
  const nowTw = twNow().toISOString().slice(0, 19).replace('T', ' ');
  await db.prepare(
    'INSERT INTO quiz_ai_logs (class_name, student_name, kind, quiz_name, question, response_summary, full_context, cached, created_at) VALUES (?,?,?,?,?,?,?,?,?)'
  ).bind(
    me.className || '',
    me.name,
    kind,
    String(quizName || ''),
    String(question || '').slice(0, 300),
    String(responseSummary || '').slice(0, 500),
    String(fullContext || '').slice(0, 12000),
    cached ? 1 : 0,
    nowTw
  ).run();
}

async function finalizeLiveSessionRecords(db, sess, nowTw) {
  if (!sess || sess.status !== 'active' || sess.show_answer_mode !== 'after_end') return;
  const subs = (await db.prepare(
    'SELECT student_name, score, total, answers_json, submitted_at FROM quiz_live_submissions WHERE session_id=?'
  ).bind(sess.id).all()).results || [];
  for (const sub of subs) {
    let details = [];
    try { details = JSON.parse(sub.answers_json || '[]'); } catch { details = []; }
    const ts = sub.submitted_at || nowTw;
    await db.prepare(
      'INSERT INTO quiz_attempts (created_at, student_name, quiz_name, mode, accuracy, question_count, details) VALUES (?,?,?,?,?,?,?)'
    ).bind(ts, sub.student_name, sess.quiz_name, 'test', `${sub.score}%`, sub.total, JSON.stringify({ questions: details })).run();
    await syncWrongBookOnSave(db, sub.student_name, sess.quiz_name, details, ts, true);
  }
}

function buildQuestionAnalysis(questions, submissionRows) {
  return questions.map((q, idx) => {
    const optCounts = new Map();
    for (const o of (q.options || [])) {
      optCounts.set(o, { option: o, isCorrect: o === q.answer, count: 0, students: [] });
    }
    let answered = 0;
    let correct = 0;
    const wrongStudents = [];

    for (const sub of submissionRows) {
      const hit = (sub.details || []).find((d) => d.question === q.question);
      if (!hit) continue;
      answered += 1;
      if (hit.isCorrect) {
        correct += 1;
      } else {
        wrongStudents.push(sub.studentName);
      }
      const ua = String(hit.userAnswer || '').trim();
      if (ua) {
        if (!optCounts.has(ua)) {
          optCounts.set(ua, { option: ua, isCorrect: ua === q.answer, count: 0, students: [] });
        }
        const entry = optCounts.get(ua);
        entry.count += 1;
        entry.students.push(sub.studentName);
      }
    }

    const correctRate = answered > 0 ? Math.round((correct / answered) * 100) : 0;
    const wrongRate = answered > 0 ? 100 - correctRate : 0;
    const optionStats = [...optCounts.values()].map((o) => ({
      ...o,
      pct: answered > 0 ? Math.round((o.count / answered) * 100) : 0,
    }));

    return {
      index: idx + 1,
      question: q.question,
      answer: q.answer,
      article: q.article || null,
      answered,
      correct,
      wrongCount: answered - correct,
      correctRate,
      wrongRate,
      wrongStudents,
      optionStats,
    };
  }).sort((a, b) => (b.wrongRate - a.wrongRate) || (b.wrongCount - a.wrongCount) || (a.index - b.index));
}

async function syncWrongBookOnSave(db, studentName, quizName, qs, nowTw, fromLive = false) {
  const baseQuiz = String(quizName || '').replace(/(?:\s*\(錯題練習\))+$/, '').trim();
  const isWrongPractice = /\(錯題練習\)$/.test(String(quizName || ''));
  const todayStr = nowTw.slice(0, 10);
  const liveFlag = fromLive ? 1 : 0;
  if (!baseQuiz || !studentName || !Array.isArray(qs)) return;

  for (const qq of qs) {
    const qText = String(qq.question || '').trim();
    if (!qText) continue;
    if (!qq.isCorrect) {
      await db.prepare(
        "INSERT INTO quiz_wrong_book (student_name, quiz_name, question, wrong_count, consecutive_correct, status, last_wrong_at, last_correct_date, cleared_at, from_live) VALUES (?,?,?,1,0,'active',?,'','',?) ON CONFLICT(student_name, quiz_name, question) DO UPDATE SET wrong_count=quiz_wrong_book.wrong_count+1, consecutive_correct=0, status='active', last_wrong_at=excluded.last_wrong_at, last_correct_date='', cleared_at='', from_live=CASE WHEN excluded.from_live=1 THEN 1 ELSE quiz_wrong_book.from_live END"
      ).bind(studentName, baseQuiz, qText, nowTw, liveFlag).run();
    } else if (isWrongPractice) {
      const cur = await db.prepare(
        "SELECT id, consecutive_correct, last_correct_date, status FROM quiz_wrong_book WHERE student_name=? AND quiz_name=? AND question=? AND status='active'"
      ).bind(studentName, baseQuiz, qText).first();
      if (cur) {
        if ((cur.consecutive_correct || 0) === 0) {
          await db.prepare('UPDATE quiz_wrong_book SET consecutive_correct=1, last_correct_date=? WHERE id=?')
            .bind(todayStr, cur.id).run();
        } else if (cur.last_correct_date !== todayStr) {
          await db.prepare("UPDATE quiz_wrong_book SET consecutive_correct=2, status='cleared', last_correct_date=?, cleared_at=? WHERE id=?")
            .bind(todayStr, nowTw, cur.id).run();
        }
      }
    }
  }
}

const NEED_AUTH = new Set(Object.keys(FNS).filter((k) => k !== 'login' && k !== 'bootstrapAdmin'));
const TEACHER_ONLY = new Set([
  'getClassStudentsData', 'getClassQuizOverview', 'updateStudentGroup', 'getAllStudents',
  'getAllUniqueQuizzes', 'getManageableQuizzes', 'getClassWrongBookSummary',
  'startLiveExam', 'endLiveExam', 'deleteLiveExam', 'toggleLiveExamMakeup', 'listLiveExams', 'previewQuizQuestions', 'getLiveExamAnalysis', 'getAttemptExamAnalysis',
  'getClassAiLogs', 'changeMyPassword',
]);
const GRADE_REP_ONLY = new Set(['saveQuizConfig', 'deleteQuizConfig', 'listUsers', 'createUser', 'deleteUser', 'resetPassword', 'importQuestions', 'importUsersBatch', 'rolloverSchoolYear']);

export async function handleQuiz(request, env) {
  let body;
  try { body = await request.json(); } catch { return Response.json({ ok: false, error: 'bad json' }, { status: 400 }); }
  const { fn, args = [], token } = body;
  if (!fn || !FNS[fn]) return Response.json({ ok: false, error: 'unknown fn' }, { status: 404 });
  if (nightLocked()) return Response.json({ ok: false, error: 'night_lock', message: '🌙 系統休息中（23:00–06:00），請於上午 6:00 後再使用。' }, { status: 403 });
  let me = null;
  if (NEED_AUTH.has(fn)) {
    me = await getUserByToken(env.DB, token);
    if (!me) return Response.json({ ok: false, error: 'auth', message: '登入已逾時，請重新登入。' }, { status: 401 });
    if (TEACHER_ONLY.has(fn) && me.role !== '老師' && me.role !== '學年代表') return Response.json({ ok: false, error: 'forbidden' }, { status: 403 });
    if (GRADE_REP_ONLY.has(fn) && me.role !== '學年代表') return Response.json({ ok: false, error: 'forbidden' }, { status: 403 });
  }
  try {
    const result = await FNS[fn](env.DB, args, me, env);
    return Response.json({ ok: true, result });
  } catch (e) {
    const status = Number(e?.status) >= 400 ? Number(e.status) : 200;
    return Response.json({ ok: false, error: String(e.message || e) }, { status });
  }
}
