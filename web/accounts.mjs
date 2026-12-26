import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const derive = promisify(scrypt);
const rayLifetime = 7 * 86400000;
const rayLimit = 10000;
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

// Routine input errors and password cooldowns do not need a diagnostic reference.
export class PasswordProblem extends Problem {}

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
      CREATE TABLE IF NOT EXISTS password_resets (
        uuid TEXT PRIMARY KEY REFERENCES accounts(uuid) ON DELETE CASCADE,
        digest TEXT NOT NULL, expires INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS password_failures (
        uuid TEXT PRIMARY KEY REFERENCES accounts(uuid) ON DELETE CASCADE,
        failures INTEGER NOT NULL, failed_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS ray_errors (
        ray_id TEXT PRIMARY KEY, created_at INTEGER NOT NULL,
        path TEXT NOT NULL, status INTEGER NOT NULL, reason TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ray_created ON ray_errors(created_at);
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
      this.pruneRays();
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

  // Store only the diagnostics shown to staff. Never associate a RayID with account or session data.
  recordRay(rayId, path, status, reason) {
    const { lastInsertRowid } = this.db.prepare(
      'INSERT INTO ray_errors(ray_id, created_at, path, status, reason) VALUES (?, ?, ?, ?, ?)'
    ).run(rayId, Date.now(), path, status, reason);
    if (lastInsertRowid > rayLimit)
      this.db.prepare('DELETE FROM ray_errors WHERE rowid <= ?').run(lastInsertRowid - rayLimit);
  }

  pruneRays() {
    this.db.prepare('DELETE FROM ray_errors WHERE created_at <= ?').run(Date.now() - rayLifetime);
  }

  findRay(rayId) {
    return this.db.prepare('SELECT created_at, path, status, reason FROM ray_errors WHERE ray_id = ? AND created_at > ?')
      .get(rayId, Date.now() - rayLifetime);
  }

  lookup({ uuid, player }) {
    const owner = this.db.prepare('SELECT uuid FROM accounts WHERE player = ?').get(player);
    if (owner && owner.uuid !== uuid) throw new Problem('角色名已绑定其他 UUID，请检查游戏名大小写或联系服主。', 409);
    return this.db.prepare(`SELECT a.*, r.digest AS reset_digest, r.expires AS reset_expires
      FROM accounts a LEFT JOIN password_resets r ON a.uuid = r.uuid WHERE a.uuid = ?`).get(uuid);
  }

  // Invoked only over the private Bukkit IPC pipe. Keep the UUID and name reserved even after expiry.
  resetPassword(target) {
    const code = randomBytes(16).toString('base64url');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const byId = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(target);
      const account = byId
        ? this.db.prepare('SELECT uuid, player FROM accounts WHERE uuid = ?').get(target.toLowerCase())
        : this.db.prepare('SELECT uuid, player FROM accounts WHERE player = ?').get(target);
      if (!account) throw new Problem('未找到该玩家的账号。', 404);
      // Invalidate the old password and outstanding proofs without creating a usable temporary password.
      this.#replacePassword(account.uuid, { salt: randomBytes(16), hash: randomBytes(64) });
      this.db.prepare('INSERT OR REPLACE INTO password_resets (uuid, digest, expires) VALUES (?, ?, ?)')
        .run(account.uuid, digest(code), Date.now() + 15 * 60 * 1000);
      this.db.exec('COMMIT');
      return { ...account, code };
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  trusted(uuid, cookie) {
    return typeof cookie === 'string' && /^[\w-]{43}$/.test(cookie)
      && !!this.db.prepare('SELECT 1 FROM devices WHERE digest = ? AND uuid = ? AND expires > ?')
      .get(digest(cookie), uuid, Date.now());
  }

  // Keep one row per account. Reconnecting or switching from login to change-password
  // must not restart the counter. A remembered device and admin recovery stay usable.
  passwordRetryAfter(uuid) {
    const row = this.db.prepare('SELECT failures, failed_at FROM password_failures WHERE uuid = ?').get(uuid);
    if (!row || row.failures < 5) return 0;
    const wait = Math.min(300, 15 * 2 ** (row.failures - 5));
    return Math.max(0, Math.min(wait, Math.ceil((row.failed_at - Date.now()) / 1000) + wait));
  }

  #failedPassword(account) {
    const now = Date.now();
    // scrypt runs asynchronously. An administrator may have changed the password in the meantime.
    this.db.prepare(`INSERT INTO password_failures (uuid, failures, failed_at)
      SELECT uuid, 1, ? FROM accounts WHERE uuid = ? AND password_hash = ?
      ON CONFLICT(uuid) DO UPDATE SET
        failures = CASE WHEN failed_at <= ? THEN 1 ELSE min(failures + 1, 10) END,
        failed_at = excluded.failed_at`).run(now, account.uuid, account.password_hash, now - 900000);
  }

  #clearFailures(uuid) {
    this.db.prepare('DELETE FROM password_failures WHERE uuid = ?').run(uuid);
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
      throw new PasswordProblem('密码需 10–128 位。');
    return this.#derivePassword(password);
  }

  async prepare(session, body, cookie) {
    const account = this.lookup(session);
    if (account?.reset_digest) {
      if (account.reset_expires <= Date.now()) throw new Problem('重置码已过期，请联系管理员重新签发。', 410);
      const code = typeof body.resetCode === 'string' ? body.resetCode.trim() : '';
      if (!code || !timingSafeEqual(Buffer.from(digest(code)), Buffer.from(account.reset_digest)))
        throw new PasswordProblem('重置码不正确。', 401);
      if (code === body.newPassword) throw new PasswordProblem('请勿将重置码用作新密码。');
      return { resetDigest: account.reset_digest, replacement: await this.newPassword(body.newPassword) };
    }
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
    if (account.reset_digest) throw new Problem('密码已重置，请重新连接游戏。', 410);
    if (typeof password !== 'string' || !password.length || password.length > 128)
      throw new PasswordProblem('请输入密码，最多 128 位。');
    this.#checkCooldown(account.uuid);
    const { hash } = await this.#derivePassword(password, account.salt);
    if (!timingSafeEqual(hash, account.password_hash)) {
      this.#failedPassword(account);
      this.#checkCooldown(account.uuid);
      throw new PasswordProblem('密码不正确。', 401);
    }
    return { verifiedHash: hash, shortPassword: password.length < 10 };
  }

  #checkCooldown(uuid) {
    const retryAfter = this.passwordRetryAfter(uuid);
    if (!retryAfter) return;
    const error = new PasswordProblem('密码错误次数过多，请在 ' + retryAfter + ' 秒后重试。', 429);
    error.retryAfter = retryAfter;
    throw error;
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
    this.#clearFailures(uuid);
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
      } else if (proof.resetDigest) {
        if (account?.reset_digest !== proof.resetDigest || account.reset_expires <= now)
          throw new Problem('重置码已失效，请联系管理员。', 410);
        this.#replacePassword(uuid, proof.replacement);
        this.db.prepare('DELETE FROM password_resets WHERE uuid = ?').run(uuid);
      } else {
        // A parallel password change invalidates any outstanding login or reminder.
        const verified = account && proof.verifiedHash && timingSafeEqual(proof.verifiedHash, account.password_hash);
        if (!account || account.reset_digest || !(verified || (proof.device && this.trusted(uuid, proof.device))))
          throw new Problem('登录凭据已失效，请重新登录。', 401);
        if (proof.replacement) {
          if (!verified || !proof.shortPassword) throw new Problem('请重新验证旧密码。', 401);
          this.#replacePassword(uuid, proof.replacement);
        } else if (verified) this.#clearFailures(uuid);
      }
      if (account) this.db.prepare('UPDATE accounts SET player = ?, last_login = ? WHERE uuid = ?').run(player, now, uuid);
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
