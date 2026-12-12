-- 益學堂開源題庫系統：Cloudflare D1 (SQLite) 建表腳本
-- 執行方式：npx wrangler d1 execute <DB_NAME> --remote --file=schema/d1-sqlite.sql

CREATE TABLE IF NOT EXISTS app_kv (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS quiz_users (
  username      TEXT PRIMARY KEY,
  role          TEXT NOT NULL,                -- 學生 / 老師 / 學年代表
  class_name    TEXT NOT NULL DEFAULT '',
  name          TEXT NOT NULL,
  diff_group    TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  school_year   TEXT NOT NULL DEFAULT '115'
);
CREATE INDEX IF NOT EXISTS idx_qu_role_class ON quiz_users(role, class_name);

CREATE TABLE IF NOT EXISTS quiz_configs (
  quiz_name    TEXT PRIMARY KEY,
  target_group TEXT NOT NULL DEFAULT '',
  status       TEXT NOT NULL DEFAULT '關閉', -- 開啟 / 關閉
  code         TEXT NOT NULL DEFAULT '',
  grade        TEXT NOT NULL DEFAULT ''      -- 年級隔離（空字串代表全校/共用）
);

CREATE TABLE IF NOT EXISTS quiz_questions (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  quiz_name TEXT NOT NULL,
  question  TEXT NOT NULL,
  opt1      TEXT NOT NULL DEFAULT '',        -- 預設第一個選項為正解
  opt2      TEXT NOT NULL DEFAULT '',
  opt3      TEXT NOT NULL DEFAULT '',
  opt4      TEXT NOT NULL DEFAULT '',
  answer    TEXT NOT NULL,
  article   TEXT NOT NULL DEFAULT ''         -- 閱讀文本（有值即為閱讀測驗）
);
CREATE INDEX IF NOT EXISTS idx_qq_name ON quiz_questions(quiz_name);
CREATE INDEX IF NOT EXISTS idx_qq_question ON quiz_questions(question);

CREATE TABLE IF NOT EXISTS quiz_attempts (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at     TEXT NOT NULL DEFAULT '',
  student_name   TEXT NOT NULL,
  quiz_name      TEXT NOT NULL,
  mode           TEXT NOT NULL,              -- practice / test
  accuracy       TEXT NOT NULL DEFAULT '',
  question_count INTEGER NOT NULL DEFAULT 0,
  details        TEXT NOT NULL DEFAULT '{}',
  school_year    TEXT NOT NULL DEFAULT '115'
);
CREATE INDEX IF NOT EXISTS idx_qa_sq ON quiz_attempts(student_name, quiz_name);
CREATE INDEX IF NOT EXISTS idx_qa_quiz_student ON quiz_attempts(quiz_name, student_name);

CREATE TABLE IF NOT EXISTS quiz_honor (
  student_name TEXT PRIMARY KEY,
  class_name   TEXT NOT NULL DEFAULT '',
  gold         INTEGER NOT NULL DEFAULT 0,
  blue         INTEGER NOT NULL DEFAULT 0,
  wrong_cleared_rewarded INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS quiz_sessions (
  token      TEXT PRIMARY KEY,
  username   TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT '',
  expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_qs_user ON quiz_sessions(username);

CREATE TABLE IF NOT EXISTS quiz_wrong_book (
  id                  INTEGER PRIMARY KEY AUTOINCREMENT,
  student_name        TEXT NOT NULL,
  quiz_name           TEXT NOT NULL,
  question            TEXT NOT NULL,
  wrong_count         INTEGER NOT NULL DEFAULT 1,
  consecutive_correct INTEGER NOT NULL DEFAULT 0,
  status              TEXT NOT NULL DEFAULT 'active', -- active / cleared
  last_wrong_at       TEXT NOT NULL DEFAULT '',
  last_correct_date   TEXT NOT NULL DEFAULT '',
  cleared_at          TEXT NOT NULL DEFAULT '',
  from_live           INTEGER NOT NULL DEFAULT 0,
  UNIQUE(student_name, quiz_name, question)
);
CREATE INDEX IF NOT EXISTS idx_qwb_student ON quiz_wrong_book(student_name, status);
CREATE INDEX IF NOT EXISTS idx_qwb_quiz ON quiz_wrong_book(quiz_name, status);

CREATE TABLE IF NOT EXISTS quiz_live_sessions (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  class_name       TEXT NOT NULL,
  quiz_name        TEXT NOT NULL,
  title            TEXT NOT NULL DEFAULT '',
  status           TEXT NOT NULL DEFAULT 'active', -- active / ended
  show_answer_mode TEXT NOT NULL DEFAULT 'immediate',
  allow_makeup     INTEGER NOT NULL DEFAULT 0,
  question_count   INTEGER NOT NULL DEFAULT 0,
  questions_json   TEXT NOT NULL DEFAULT '[]',
  created_by       TEXT NOT NULL DEFAULT '',
  created_at       TEXT NOT NULL DEFAULT '',
  ended_at         TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_qls_class ON quiz_live_sessions(class_name, status);

CREATE TABLE IF NOT EXISTS quiz_live_submissions (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id   INTEGER NOT NULL,
  student_name TEXT NOT NULL,
  score        INTEGER NOT NULL DEFAULT 0,
  total        INTEGER NOT NULL DEFAULT 0,
  answers_json TEXT NOT NULL DEFAULT '[]',
  submitted_at TEXT NOT NULL DEFAULT '',
  UNIQUE(session_id, student_name)
);
CREATE INDEX IF NOT EXISTS idx_qlsub_sess ON quiz_live_submissions(session_id);

CREATE TABLE IF NOT EXISTS quiz_live_progress (
  session_id     INTEGER NOT NULL,
  student_name   TEXT NOT NULL,
  answered_count INTEGER NOT NULL DEFAULT 0,
  total_count    INTEGER NOT NULL DEFAULT 0,
  updated_at     TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (session_id, student_name)
);

CREATE TABLE IF NOT EXISTS quiz_ai_cache (
  cache_key  TEXT PRIMARY KEY,
  kind       TEXT NOT NULL,
  payload    TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS quiz_ai_usage (
  student_name TEXT NOT NULL,
  usage_date   TEXT NOT NULL,
  explain_cnt  INTEGER NOT NULL DEFAULT 0,
  similar_cnt  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (student_name, usage_date)
);

CREATE TABLE IF NOT EXISTS quiz_ai_logs (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  class_name       TEXT NOT NULL DEFAULT '',
  student_name     TEXT NOT NULL,
  kind             TEXT NOT NULL,
  quiz_name        TEXT NOT NULL DEFAULT '',
  question         TEXT NOT NULL,
  response_summary TEXT NOT NULL DEFAULT '',
  full_context     TEXT NOT NULL DEFAULT '',
  cached           INTEGER NOT NULL DEFAULT 0,
  created_at       TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_qal_class ON quiz_ai_logs(class_name, id DESC);

CREATE TABLE IF NOT EXISTS api_usage_logs (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  date_str           TEXT NOT NULL,
  student_code       TEXT NOT NULL,
  model_used         TEXT NOT NULL,
  prompt_tokens      INTEGER NOT NULL DEFAULT 0,
  completion_tokens  INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd REAL NOT NULL DEFAULT 0,
  created_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_aul_date ON api_usage_logs(date_str);
CREATE INDEX IF NOT EXISTS idx_aul_stu_time ON api_usage_logs(student_code, date_str, created_at);
