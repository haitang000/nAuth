import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const digest = value => createHash('sha256').update(value).digest('hex');
const key = (password, salt) => derive(password, salt, 64, {
  N: 65536, r: 8, p: 2, maxmem: 96 * 1024 * 1024
});

export class Problem extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export class Accounts {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS accounts (
        uuid TEXT PRIMARY KEY, player TEXT NOT NULL COLLATE NOCASE UNIQUE,
        username TEXT NOT NULL COLLATE NOCASE UNIQUE, salt BLOB NOT NULL, password_hash BLOB NOT NULL,
        created_at INTEGER NOT NULL, last_login INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS devices (
        digest TEXT PRIMARY KEY, uuid TEXT NOT NULL REFERENCES accounts(uuid) ON DELETE CASCADE,
        expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS device_owner ON devices(uuid);
      CREATE INDEX IF NOT EXISTS device_expiry ON devices(expires);
    `);
    this.active = 0;
  }

  lookup({ uuid, player }) {
    const owner = this.db.prepare('SELECT uuid FROM accounts WHERE player = ?').get(player);
    if (owner && owner.uuid !== uuid) throw new Problem('角色名已绑定其他 UUID，请检查游戏名大小写或联系服主。', 409);
    return this.db.prepare('SELECT * FROM accounts WHERE uuid = ?').get(uuid);
  }

  trusted(uuid, cookie) {
    return !!cookie && !!this.db.prepare('SELECT 1 FROM devices WHERE digest = ? AND uuid = ? AND expires > ?')
      .get(digest(cookie), uuid, Date.now());
  }

  async prepare(session, body, cookie) {
    const account = this.lookup(session);
    if (body.useDevice === true) {
      if (!account || !this.trusted(session.uuid, cookie)) throw new Problem('设备凭据已失效，请重新输入密码。', 401);
      return { device: cookie };
    }
    const { username, password } = body;
    if (typeof username !== 'string' || !/^[A-Za-z0-9_]{3,32}$/.test(username)
        || typeof password !== 'string' || password.length < 10 || password.length > 128) {
      throw new Problem('账号限 3–32 位字母、数字或下划线，密码需 10–128 位。');
    }
    if (this.active >= 2) throw new Problem('登录人数较多，请稍后重试。', 503);
    this.active++;
    try {
      const salt = account?.salt ?? randomBytes(16);
      const hash = await key(password, salt);
      if (account) {
        if (!timingSafeEqual(hash, account.password_hash) || account.username.toLowerCase() !== username.toLowerCase())
          throw new Problem('账号或密码不正确。', 401);
        return { login: true };
      }
      return { username, salt, hash };
    } finally {
      this.active--;
    }
  }

  // No await inside the transaction. Recheck identity and device after the game thread's reply.
  commit(session, proof, previous, remember, days) {
    const { uuid, player } = session;
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const account = this.lookup(session);
      if (proof.username) {
        if (account || this.db.prepare('SELECT 1 FROM accounts WHERE username = ?').get(proof.username))
          throw new Problem('账号已被使用，请换一个账号名。', 409);
        this.db.prepare('INSERT INTO accounts VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(uuid, player, proof.username, proof.salt, proof.hash, now, now);
      } else {
        if (!account || !(proof.login || (proof.device && this.trusted(uuid, proof.device))))
          throw new Problem('登录凭据已失效，请重新登录。', 401);
        this.db.prepare('UPDATE accounts SET player = ?, last_login = ? WHERE uuid = ?').run(player, now, uuid);
      }
      this.db.prepare('DELETE FROM devices WHERE expires <= ?').run(now);
      if (previous) this.db.prepare('DELETE FROM devices WHERE uuid = ? AND digest = ?').run(uuid, digest(previous));
      let token = '';
      if (remember) {
        token = randomBytes(32).toString('base64url');
        this.db.prepare('INSERT INTO devices VALUES (?, ?, ?)').run(digest(token), uuid, now + days * 86400000);
        this.db.prepare('DELETE FROM devices WHERE uuid = ? AND digest NOT IN (SELECT digest FROM devices WHERE uuid = ? ORDER BY expires DESC LIMIT 10)').run(uuid, uuid);
      }
      this.db.exec('COMMIT');
      return token;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  forget(uuid) { this.db.prepare('DELETE FROM devices WHERE uuid = ?').run(uuid); }
  close() { this.db.close(); }
}
