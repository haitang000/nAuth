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
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 3000; PRAGMA foreign_keys = ON;');
    const schema = `
      CREATE TABLE IF NOT EXISTS accounts (
        uuid TEXT PRIMARY KEY, player TEXT NOT NULL COLLATE NOCASE UNIQUE,
        salt BLOB NOT NULL, password_hash BLOB NOT NULL,
        created_at INTEGER NOT NULL, last_login INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS devices (
        digest TEXT PRIMARY KEY, uuid TEXT NOT NULL REFERENCES accounts(uuid) ON DELETE CASCADE,
        expires INTEGER NOT NULL
      );
    `;
    // Rebuild both tables together so dropping the old parent cannot cascade to the new devices.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const legacy = this.db.prepare("PRAGMA table_info(accounts)").all().some(c => c.name === 'username');
      if (legacy) this.db.exec(`
        ALTER TABLE accounts RENAME TO old_accounts;
        ALTER TABLE devices RENAME TO old_devices;
      `);
      this.db.exec(schema);
      if (legacy) this.db.exec(`
        INSERT INTO accounts SELECT uuid, player, salt, password_hash, created_at, last_login FROM old_accounts;
        INSERT INTO devices SELECT digest, uuid, expires FROM old_devices;
        DROP TABLE old_devices;
        DROP TABLE old_accounts;
      `);
      this.db.exec(`
        CREATE INDEX IF NOT EXISTS device_owner ON devices(uuid);
        CREATE INDEX IF NOT EXISTS device_expiry ON devices(expires);
        COMMIT;
      `);
    } catch (error) {
      this.db.exec('ROLLBACK');
      this.db.close();
      throw error;
    }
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

  async #derivePassword(password, salt = randomBytes(16)) {
    if (this.active >= 2) throw new Problem('登录人数较多，请稍后重试。', 503);
    this.active++;
    try {
      return { salt, hash: await key(password, salt) };
    } finally {
      this.active--;
    }
  }

  newPassword(password) {
    if (typeof password !== 'string' || password.length < 10 || password.length > 128)
      throw new Problem('密码需 10–128 位。');
    return this.#derivePassword(password);
  }

  async prepare(session, body, cookie) {
    const account = this.lookup(session);
    if (body.useDevice === true) {
      if (!account || !this.trusted(session.uuid, cookie)) throw new Problem('设备凭据已失效，请重新输入密码。', 401);
      return { device: cookie };
    }
    const { password } = body;
    if (!account) return this.newPassword(password);
    return this.verifyPassword(account, password);
  }

  async verifyPassword(account, password) {
    if (!account) throw new Problem('账号不存在，请联系服主。', 409);
    if (typeof password !== 'string' || !password.length || password.length > 128)
      throw new Problem('请输入密码，最多 128 位。');
    const { hash } = await this.#derivePassword(password, account.salt);
    if (!timingSafeEqual(hash, account.password_hash)) throw new Problem('密码不正确。', 401);
    return { verifiedHash: hash, shortPassword: password.length < 10 };
  }

  // Re-read the hash in the same transaction that revokes all remembered devices.
  changePassword(session, proof, replacement) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const account = this.lookup(session);
      if (!account || !proof.verifiedHash || !timingSafeEqual(proof.verifiedHash, account.password_hash))
        throw new Problem('密码已变化，请重新验证旧密码。', 401);
      this.#replacePassword(session.uuid, replacement);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  #replacePassword(uuid, { salt, hash }) {
    this.db.prepare('UPDATE accounts SET salt = ?, password_hash = ? WHERE uuid = ?').run(salt, hash, uuid);
    this.forget(uuid);
  }

  // No await inside the transaction. Recheck identity and device after the game thread's reply.
  commit(session, proof, previous, remember, days) {
    const { uuid, player } = session;
    const now = Date.now();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const account = this.lookup(session);
      if (proof.hash) {
        if (account) throw new Problem('角色已注册，请重新连接并登录。', 409);
        this.db.prepare('INSERT INTO accounts VALUES (?, ?, ?, ?, ?, ?)')
          .run(uuid, player, proof.salt, proof.hash, now, now);
      } else {
        // A parallel password change invalidates any outstanding login or reminder.
        const verified = account && proof.verifiedHash && timingSafeEqual(proof.verifiedHash, account.password_hash);
        if (!account || !(verified || (proof.device && this.trusted(uuid, proof.device))))
          throw new Problem('登录凭据已失效，请重新登录。', 401);
        if (proof.replacement) {
          if (!verified || !proof.shortPassword) throw new Problem('请重新验证旧密码。', 401);
          this.#replacePassword(uuid, proof.replacement);
        }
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
