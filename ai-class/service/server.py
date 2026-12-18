#!/usr/bin/env python3
"""
Мини-сервис для сайта занятия «Создаём игру и сайт с ChatGPT».
Без внешних библиотек: нужен только Python 3.8+.

Что делает:
  - вход ученика по логину и паролю из Бэкофиса (список импортируется из CSV);
  - фиксирует, что ученик был на занятии;
  - сохраняет: жанр и стиль игры, название, оценку урока (1-10), ответ про интенсив;
  - отдаёт выгрузку в CSV для педагогов (по секретному ключу).

Команды:
  python3 server.py import students.csv   загрузить/обновить учеников
  python3 server.py serve                 запустить сервис (по умолчанию 127.0.0.1:8081)

Настройки через переменные окружения:
  ADMIN_KEY   секретный ключ для выгрузки (обязательно задать!)
  SECRET      секрет для подписи токенов (если не задан, создаётся файл secret.key)
  PORT, HOST  порт и адрес (по умолчанию 8081 и 127.0.0.1)
  DB_PATH     путь к базе (по умолчанию lesson.db рядом со скриптом)
"""
import base64, csv, hashlib, hmac, io, json, os, secrets, sqlite3, sys, time
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

HERE = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.environ.get("DB_PATH", os.path.join(HERE, "lesson.db"))
ADMIN_KEY = os.environ.get("ADMIN_KEY", "")
CURATOR_PASSWORD = os.environ.get("CURATOR_PASSWORD", ADMIN_KEY)
TOKEN_TTL = 6 * 3600          # токен живёт 6 часов
MAX_BODY = 20_000
FAILS = {}                    # ip -> [время неудачных входов]


def secret():
    s = os.environ.get("SECRET")
    if s:
        return s.encode()
    p = os.path.join(HERE, "secret.key")
    if not os.path.exists(p):
        with open(p, "w") as f:
            f.write(secrets.token_hex(32))
        os.chmod(p, 0o600)
    return open(p).read().strip().encode()


SECRET = secret()


def db():
    c = sqlite3.connect(DB_PATH)
    c.row_factory = sqlite3.Row
    c.executescript("""
    CREATE TABLE IF NOT EXISTS students(
      login TEXT PRIMARY KEY, name TEXT, salt TEXT, pw_hash TEXT);
    CREATE TABLE IF NOT EXISTS results(
      login TEXT, lesson_date TEXT, first_login TEXT,
      game TEXT, style TEXT, game_name TEXT, rating INTEGER, intensive TEXT,
      updated_at TEXT, PRIMARY KEY(login, lesson_date));
    """)
    return c


def hash_pw(pw, salt):
    return hashlib.pbkdf2_hmac("sha256", pw.encode(), bytes.fromhex(salt), 120_000).hex()


def make_token(login):
    payload = base64.urlsafe_b64encode(json.dumps({"l": login, "e": int(time.time()) + TOKEN_TTL}).encode()).decode()
    sig = hmac.new(SECRET, payload.encode(), hashlib.sha256).hexdigest()
    return payload + "." + sig


def make_admin_token():
    payload = base64.urlsafe_b64encode(json.dumps(
        {"l": "curator", "r": "admin", "e": int(time.time()) + TOKEN_TTL}
    ).encode()).decode()
    sig = hmac.new(SECRET, payload.encode(), hashlib.sha256).hexdigest()
    return payload + "." + sig


def read_token(tok):
    try:
        payload, sig = tok.split(".")
        good = hmac.new(SECRET, payload.encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(sig, good):
            return None
        d = json.loads(base64.urlsafe_b64decode(payload))
        return d["l"] if d.get("r") != "admin" and d["e"] > time.time() else None
    except Exception:
        return None


def is_admin_token(tok):
    try:
        payload, sig = tok.split(".")
        good = hmac.new(SECRET, payload.encode(), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(sig, good):
            return False
        data = json.loads(base64.urlsafe_b64decode(payload))
        return data.get("r") == "admin" and data.get("e", 0) > time.time()
    except Exception:
        return False


def today():
    return datetime.now().strftime("%Y-%m-%d")


def now():
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def import_students(path):
    raw = open(path, encoding="utf-8-sig").read()
    dialect = csv.Sniffer().sniff(raw.split("\n")[0], delimiters=",;\t")
    rows = list(csv.DictReader(io.StringIO(raw), dialect=dialect))
    c = db()
    n = 0
    for r in rows:
        r = {(k or "").strip().lower(): (v or "").strip() for k, v in r.items()}
        login, pw = r.get("login") or r.get("логин"), r.get("password") or r.get("пароль")
        name = r.get("name") or r.get("имя") or r.get("фио") or login
        if not login or not pw:
            continue
        salt = secrets.token_hex(16)
        c.execute("INSERT INTO students(login,name,salt,pw_hash) VALUES(?,?,?,?) "
                  "ON CONFLICT(login) DO UPDATE SET name=excluded.name, salt=excluded.salt, pw_hash=excluded.pw_hash",
                  (login.lower(), name, salt, hash_pw(pw, salt)))
        n += 1
    c.commit()
    print("Загружено учеников:", n)


class H(BaseHTTPRequestHandler):
    server_version = "Lesson/1.0"

    def log_message(self, *a):
        pass

    def send(self, code, obj, ctype="application/json; charset=utf-8", extra=None):
        body = obj if isinstance(obj, (bytes, bytearray)) else json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(body)

    def body(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n > MAX_BODY:
            return {}
        try:
            return json.loads(self.rfile.read(n) or b"{}")
        except Exception:
            return {}

    def user(self):
        h = self.headers.get("Authorization", "")
        return read_token(h[7:]) if h.startswith("Bearer ") else None

    def is_curator(self):
        h = self.headers.get("Authorization", "")
        return bool(h.startswith("Bearer ") and is_admin_token(h[7:]))

    def ip(self):
        return self.headers.get("X-Real-IP") or self.headers.get("X-Forwarded-For", "").split(",")[0].strip() or self.client_address[0]

    def do_POST(self):
        path = urlparse(self.path).path
        d = self.body()
        c = db()
        if path == "/api/login":
            ip, t = self.ip(), time.time()
            FAILS[ip] = [x for x in FAILS.get(ip, []) if t - x < 600]
            if len(FAILS[ip]) >= 20:
                return self.send(429, {"error": "Слишком много попыток. Подожди пару минут."})
            login = str(d.get("login", "")).strip().lower()
            row = c.execute("SELECT * FROM students WHERE login=?", (login,)).fetchone()
            ok = row and hmac.compare_digest(hash_pw(str(d.get("password", "")), row["salt"]), row["pw_hash"])
            if not ok:
                FAILS[ip].append(t)
                return self.send(401, {"error": "Неверный логин или пароль"})
            c.execute("INSERT OR IGNORE INTO results(login,lesson_date,first_login,updated_at) VALUES(?,?,?,?)",
                      (login, today(), now(), now()))
            c.commit()
            return self.send(200, {"token": make_token(login), "name": row["name"]})
        if path == "/api/admin/login":
            ip, t = self.ip(), time.time()
            FAILS[ip] = [x for x in FAILS.get(ip, []) if t - x < 600]
            if len(FAILS[ip]) >= 20:
                return self.send(429, {"error": "Слишком много попыток. Подожди пару минут."})
            supplied = str(d.get("password", ""))
            if not CURATOR_PASSWORD or not hmac.compare_digest(supplied, CURATOR_PASSWORD):
                FAILS[ip].append(t)
                return self.send(401, {"error": "Неверный пароль"})
            return self.send(200, {"token": make_admin_token()})
        login = self.user()
        if not login:
            return self.send(401, {"error": "Нужно войти заново"})
        if path == "/api/save":
            c.execute("INSERT OR IGNORE INTO results(login,lesson_date,first_login,updated_at) VALUES(?,?,?,?)",
                      (login, today(), now(), now()))
            sets, vals = [], []
            for key, col, cast in (("game", "game", str), ("style", "style", str), ("gameName", "game_name", str),
                                   ("rating", "rating", int), ("intensive", "intensive", str)):
                if key in d and d[key] is not None:
                    try:
                        v = cast(d[key])
                    except Exception:
                        continue
                    if key == "rating" and not 1 <= v <= 10:
                        continue
                    if key == "intensive" and v not in ("yes", "no"):
                        continue
                    sets.append(col + "=?"); vals.append(v[:80] if isinstance(v, str) else v)
            if sets:
                c.execute("UPDATE results SET " + ",".join(sets) + ",updated_at=? WHERE login=? AND lesson_date=?",
                          vals + [now(), login, today()])
                c.commit()
            return self.send(200, {"ok": True})
        self.send(404, {"error": "not found"})

    def do_GET(self):
        u = urlparse(self.path)
        if u.path == "/api/admin/attendance":
            if not self.is_curator():
                return self.send(401, {"error": "Нужно войти как куратор"})
            q = parse_qs(u.query)
            date = q.get("date", [""])[0]
            sql = ("SELECT s.login, s.name, r.lesson_date, r.first_login, r.game, r.style, "
                   "r.game_name, r.rating, r.intensive FROM results r "
                   "JOIN students s ON s.login=r.login "
                   "WHERE substr(s.login,1,13) != '__site_check_' AND s.login != 'ai-test'")
            args = ()
            if date:
                sql += " AND r.lesson_date=?"
                args = (date,)
            sql += " ORDER BY r.lesson_date DESC, r.first_login DESC, s.name COLLATE NOCASE LIMIT 2000"
            rows = db().execute(sql, args).fetchall()
            return self.send(200, {"records": [dict(r) for r in rows]})
        if u.path == "/api/me":
            login = self.user()
            if not login:
                return self.send(401, {"error": "Нужно войти заново"})
            row = db().execute("SELECT name FROM students WHERE login=?", (login,)).fetchone()
            return self.send(200, {"name": row["name"] if row else login})
        if u.path == "/api/export":
            q = parse_qs(u.query)
            if not ADMIN_KEY or not hmac.compare_digest(q.get("key", [""])[0], ADMIN_KEY):
                return self.send(403, {"error": "forbidden"})
            date = q.get("date", [""])[0]
            sql = ("SELECT s.login, s.name, r.lesson_date, r.first_login, r.game, r.style, r.game_name, r.rating, r.intensive "
                   "FROM results r JOIN students s ON s.login=r.login")
            rows = db().execute(sql + (" WHERE r.lesson_date=?" if date else "") + " ORDER BY r.lesson_date, s.name",
                                (date,) if date else ()).fetchall()
            out = io.StringIO()
            w = csv.writer(out, delimiter=";")
            w.writerow(["Логин", "Имя", "Дата занятия", "Время входа", "Жанр игры", "Стиль", "Название игры",
                        "Оценка урока (1-10)", "Хочет на интенсив"])
            ans = {"yes": "да", "no": "нет", None: ""}
            for r in rows:
                w.writerow([r["login"], r["name"], r["lesson_date"], r["first_login"], r["game"] or "", r["style"] or "",
                            r["game_name"] or "", r["rating"] if r["rating"] is not None else "", ans.get(r["intensive"], "")])
            return self.send(200, b"\xef\xbb\xbf" + out.getvalue().encode(), "text/csv; charset=utf-8",
                             {"Content-Disposition": 'attachment; filename="lesson-results.csv"'})
        self.send(404, {"error": "not found"})


def main():
    cmd = sys.argv[1] if len(sys.argv) > 1 else "serve"
    if cmd == "import" and len(sys.argv) > 2:
        import_students(sys.argv[2])
    elif cmd == "serve":
        if not ADMIN_KEY:
            print("ВНИМАНИЕ: ADMIN_KEY не задан, выгрузка результатов отключена.")
        host, port = os.environ.get("HOST", "127.0.0.1"), int(os.environ.get("PORT", "8081"))
        db().close()
        print("Сервис запущен на %s:%d" % (host, port))
        ThreadingHTTPServer((host, port), H).serve_forever()
    else:
        print(__doc__)


if __name__ == "__main__":
    main()

