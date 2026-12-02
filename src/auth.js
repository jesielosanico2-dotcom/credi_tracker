const fs = require("node:fs/promises");
const path = require("node:path");
const {
  createHash,
  randomBytes,
  scrypt: scryptCallback,
  timingSafeEqual
} = require("node:crypto");
const { promisify } = require("node:util");
const { AuthError } = require("./auth-error");

const scrypt = promisify(scryptCallback);
const sessionDurationMs = 12 * 60 * 60 * 1000;
const dummySalt = Buffer.alloc(16, 42);
const dummyHash = Buffer.alloc(64, 42);

function hashSessionToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

const usernamePattern = /^[a-zA-Z0-9._-]{3,40}$/;

function requireAccountInput(username, password) {
  if (typeof username !== "string" || !usernamePattern.test(username.trim())) {
    throw new AuthError(400, "Username must be 3–40 characters and use only letters, numbers, dots, hyphens, or underscores.");
  }
  if (typeof password !== "string" || password.length < 12 || password.length > 128) {
    throw new AuthError(400, "Choose a password with 12 to 128 characters.");
  }
  return username.trim();
}

function readCookie(request, name) {
  const cookieHeader = request.headers.cookie || "";
  for (const item of cookieHeader.split(";")) {
    const separator = item.indexOf("=");
    if (separator < 0) continue;
    if (item.slice(0, separator).trim() === name) {
      return item.slice(separator + 1).trim();
    }
  }
  return "";
}

function createAuth(filePath) {
  let pendingWrite = Promise.resolve();

  async function read() {
    let data;
    try {
      data = JSON.parse(await fs.readFile(filePath, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return { owner: null, sessions: [], staff: [] };
      throw error;
    }
    if (!Array.isArray(data.sessions)) data.sessions = [];
    if (!Array.isArray(data.staff)) data.staff = [];
    return data;
  }

  function update(change) {
    const operation = pendingWrite.then(async () => {
      const data = await read();
      const result = await change(data);
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      const temporaryPath = `${filePath}.tmp`;
      await fs.writeFile(temporaryPath, `${JSON.stringify(data, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600
      });
      await fs.rename(temporaryPath, filePath);
      return result;
    });
    pendingWrite = operation.catch(() => {});
    return operation;
  }

  async function createSession(data, account) {
    const token = randomBytes(32).toString("base64url");
    const now = Date.now();
    const accountName = account.username.toLowerCase();
    data.sessions = data.sessions.filter(
      (item) => !(item.role === account.role && String(item.username || "").toLowerCase() === accountName)
    );
    data.sessions.push({
      tokenHash: hashSessionToken(token),
      role: account.role,
      username: account.username,
      staffId: account.staffId || null,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + sessionDurationMs).toISOString()
    });
    return { token, username: account.username, role: account.role };
  }

  async function setup(username, password) {
    return update(async (data) => {
      if (data.owner) throw new AuthError(409, "An owner account has already been set up.");
      const trimmedUsername = requireAccountInput(username, password);
      const salt = randomBytes(16);
      const passwordHash = await scrypt(password, salt, 64);
      data.owner = {
        username: trimmedUsername,
        salt: salt.toString("hex"),
        passwordHash: Buffer.from(passwordHash).toString("hex")
      };
      return createSession(data, { role: "owner", username: data.owner.username });
    });
  }

  async function login(username, password) {
    return update(async (data) => {
      if (!data.owner) throw new AuthError(409, "Set up the owner account before signing in.");
      if (typeof password !== "string" || password.length > 128) {
        throw new AuthError(400, "Enter your password.");
      }
      const suppliedUsername = typeof username === "string" && username.trim()
        ? username.trim()
        : data.owner.username;
      const ownerMatches = suppliedUsername.toLowerCase() === data.owner.username.toLowerCase();
      const staff = ownerMatches
        ? null
        : data.staff.find((item) => item.username.toLowerCase() === suppliedUsername.toLowerCase());
      const account = ownerMatches ? data.owner : staff;
      const salt = account ? Buffer.from(account.salt, "hex") : dummySalt;
      const expected = account ? Buffer.from(account.passwordHash, "hex") : dummyHash;
      const actual = Buffer.from(await scrypt(password, salt, 64));
      if (!account || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        throw new AuthError(401, "Incorrect username or password.");
      }
      return createSession(data, ownerMatches
        ? { role: "owner", username: data.owner.username }
        : { role: "staff", username: staff.username, staffId: staff.id });
    });
  }

  async function createStaff(username, password) {
    const trimmedUsername = requireAccountInput(username, password);
    return update(async (data) => {
      if (!data.owner) throw new AuthError(409, "Create the owner account before adding staff.");
      if (data.owner.username.toLowerCase() === trimmedUsername.toLowerCase()) {
        throw new AuthError(409, "That username is already used by the owner account.");
      }
      if (data.staff.some((item) => item.username.toLowerCase() === trimmedUsername.toLowerCase())) {
        throw new AuthError(409, "That staff username already exists.");
      }
      const salt = randomBytes(16);
      const passwordHash = await scrypt(password, salt, 64);
      const account = {
        id: randomBytes(16).toString("hex"),
        username: trimmedUsername,
        salt: salt.toString("hex"),
        passwordHash: Buffer.from(passwordHash).toString("hex"),
        createdAt: new Date().toISOString()
      };
      data.staff.push(account);
      return { id: account.id, username: account.username, createdAt: account.createdAt };
    });
  }

  async function listStaff() {
    const data = await read();
    return data.staff.map((item) => ({ id: item.id, username: item.username, createdAt: item.createdAt }));
  }

  async function deleteStaff(id) {
    return update((data) => {
      const account = data.staff.find((item) => item.id === id);
      if (!account) throw new AuthError(404, "Staff account not found.");
      data.staff = data.staff.filter((item) => item.id !== id);
      data.sessions = data.sessions.filter((session) => session.staffId !== id);
      return { id: account.id, username: account.username };
    });
  }

  async function changePassword(currentPassword, newPassword) {
    if (typeof currentPassword !== "string" || !currentPassword || currentPassword.length > 128) {
      throw new AuthError(400, "Enter your current password.");
    }
    if (typeof newPassword !== "string" || newPassword.length < 12 || newPassword.length > 128) {
      throw new AuthError(400, "Choose a password with 12 to 128 characters.");
    }
    if (newPassword === currentPassword) {
      throw new AuthError(400, "Choose a password different from your current one.");
    }
    return update(async (data) => {
      if (!data.owner) throw new AuthError(409, "No owner account exists yet. Create an account first.");
      const salt = Buffer.from(data.owner.salt, "hex");
      const expected = Buffer.from(data.owner.passwordHash, "hex");
      const actual = Buffer.from(await scrypt(currentPassword, salt, 64));
      if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
        throw new AuthError(401, "Your current password is incorrect.");
      }
      const newSalt = randomBytes(16);
      const passwordHash = await scrypt(newPassword, newSalt, 64);
      data.owner.salt = newSalt.toString("hex");
      data.owner.passwordHash = Buffer.from(passwordHash).toString("hex");
      return createSession(data, { role: "owner", username: data.owner.username });
    });
  }

  async function validate(request) {
    const token = readCookie(request, "credit_tracker_session");
    if (!token) return null;
    const tokenHash = hashSessionToken(token);
    const data = await read();
    const session = data.sessions.find((item) => {
      const expected = Buffer.from(item.tokenHash, "hex");
      const actual = Buffer.from(tokenHash, "hex");
      return expected.length === actual.length && timingSafeEqual(actual, expected);
    });
    if (!session) return null;
    if (Date.parse(session.expiresAt) <= Date.now()) {
      await update((current) => {
        current.sessions = current.sessions.filter((item) => Date.parse(item.expiresAt) > Date.now());
      });
      return null;
    }
    if (session.role === "staff") {
      const staff = data.staff.find((item) => item.id === session.staffId);
      return staff ? { username: staff.username, role: "staff" } : null;
    }
    return data.owner ? { username: data.owner.username, role: "owner" } : null;
  }

  async function logout(request) {
    const token = readCookie(request, "credit_tracker_session");
    if (!token) return;
    const tokenHash = hashSessionToken(token);
    await update((data) => {
      data.sessions = data.sessions.filter((item) => item.tokenHash !== tokenHash);
    });
  }

  async function status() {
    const data = await read();
    return { setupRequired: !data.owner };
  }

  return { setup, login, changePassword, createStaff, listStaff, deleteStaff, logout, status, validate };
}

function createMySqlAuth(pool) {
  async function createSession(connection, account) {
    const token = randomBytes(32).toString("base64url");
    const now = new Date();
    const expiresAt = new Date(now.getTime() + sessionDurationMs);
    if (account.role === "staff") {
      await connection.execute("DELETE FROM staff_sessions WHERE staff_id = ?", [account.staffId]);
      await connection.execute(
        "INSERT INTO staff_sessions (token_hash, staff_id, created_at, expires_at) VALUES (?, ?, ?, ?)",
        [hashSessionToken(token), account.staffId, now, expiresAt]
      );
    } else {
      await connection.execute("DELETE FROM owner_sessions");
      await connection.execute(
        "INSERT INTO owner_sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)",
        [hashSessionToken(token), now, expiresAt]
      );
    }
    return { token, username: account.username, role: account.role };
  }

  async function setup(username, password) {
    const trimmedUsername = requireAccountInput(username, password);

    const salt = randomBytes(16);
    const passwordHash = Buffer.from(await scrypt(password, salt, 64));
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      await connection.execute(
        "INSERT INTO owner_accounts (id, username, password_salt, password_hash) VALUES (1, ?, ?, ?)",
        [trimmedUsername, salt.toString("hex"), passwordHash.toString("hex")]
      );
      const session = await createSession(connection, { role: "owner", username: trimmedUsername });
      await connection.commit();
      return session;
    } catch (error) {
      await connection.rollback();
      if (error.code === "ER_DUP_ENTRY") {
        throw new AuthError(409, "An owner account has already been set up.");
      }
      throw error;
    } finally {
      connection.release();
    }
  }

  async function login(username, password) {
    if (typeof password !== "string" || password.length > 128) {
      throw new AuthError(400, "Enter your password.");
    }
    const [rows] = await pool.execute(
      "SELECT username, password_salt AS salt, password_hash AS passwordHash FROM owner_accounts WHERE id = 1"
    );
    const owner = rows[0];
    if (!owner) throw new AuthError(409, "Set up the owner account before signing in.");
    const suppliedUsername = typeof username === "string" && username.trim() ? username.trim() : owner.username;
    const ownerMatches = suppliedUsername.toLowerCase() === owner.username.toLowerCase();
    let account = ownerMatches ? { ...owner, role: "owner" } : null;
    if (!account) {
      const [staffRows] = await pool.execute(
        "SELECT id, username, password_salt AS salt, password_hash AS passwordHash FROM staff_accounts WHERE username = ? LIMIT 1",
        [suppliedUsername]
      );
      const staff = staffRows[0];
      if (staff) account = { ...staff, role: "staff", staffId: staff.id };
    }
    const salt = account ? Buffer.from(account.salt, "hex") : dummySalt;
    const expected = account ? Buffer.from(account.passwordHash, "hex") : dummyHash;
    const actual = Buffer.from(await scrypt(password, salt, 64));
    if (!account || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      throw new AuthError(401, "Incorrect username or password.");
    }

    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const session = await createSession(connection, {
        role: account.role,
        username: account.username,
        staffId: account.staffId
      });
      await connection.commit();
      return session;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  async function createStaff(username, password) {
    const trimmedUsername = requireAccountInput(username, password);
    const [ownerRows] = await pool.execute("SELECT username FROM owner_accounts WHERE id = 1");
    if (!ownerRows[0]) throw new AuthError(409, "Create the owner account before adding staff.");
    if (ownerRows[0].username.toLowerCase() === trimmedUsername.toLowerCase()) {
      throw new AuthError(409, "That username is already used by the owner account.");
    }

    const salt = randomBytes(16);
    const passwordHash = Buffer.from(await scrypt(password, salt, 64));
    const id = randomBytes(16).toString("hex");
    try {
      await pool.execute(
        "INSERT INTO staff_accounts (id, username, password_salt, password_hash) VALUES (?, ?, ?, ?)",
        [id, trimmedUsername, salt.toString("hex"), passwordHash.toString("hex")]
      );
    } catch (error) {
      if (error.code === "ER_DUP_ENTRY") throw new AuthError(409, "That staff username already exists.");
      throw error;
    }
    return { id, username: trimmedUsername, createdAt: new Date().toISOString() };
  }

  async function listStaff() {
    const [rows] = await pool.execute(
      "SELECT id, username, created_at AS createdAt FROM staff_accounts ORDER BY username"
    );
    return rows.map((row) => ({
      id: row.id,
      username: row.username,
      createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt)
    }));
  }

  async function deleteStaff(id) {
    const [rows] = await pool.execute("SELECT id, username FROM staff_accounts WHERE id = ?", [id]);
    const staff = rows[0];
    if (!staff) throw new AuthError(404, "Staff account not found.");
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      await connection.execute("DELETE FROM staff_sessions WHERE staff_id = ?", [id]);
      await connection.execute("DELETE FROM staff_accounts WHERE id = ?", [id]);
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
    return { id: staff.id, username: staff.username };
  }

  async function resetPassword(password) {
    if (typeof password !== "string" || password.length < 12 || password.length > 128) {
      throw new AuthError(400, "Choose a password with 12 to 128 characters.");
    }
    const [rows] = await pool.execute("SELECT id FROM owner_accounts WHERE id = 1");
    if (rows.length === 0) {
      throw new AuthError(404, "No owner account exists yet. Start the app and create an account first.");
    }

    const salt = randomBytes(16);
    const passwordHash = Buffer.from(await scrypt(password, salt, 64));
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      await connection.execute(
        "UPDATE owner_accounts SET password_salt = ?, password_hash = ? WHERE id = 1",
        [salt.toString("hex"), passwordHash.toString("hex")]
      );
      await connection.execute("DELETE FROM owner_sessions");
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  async function changePassword(currentPassword, newPassword) {
    if (typeof currentPassword !== "string" || !currentPassword || currentPassword.length > 128) {
      throw new AuthError(400, "Enter your current password.");
    }
    if (typeof newPassword !== "string" || newPassword.length < 12 || newPassword.length > 128) {
      throw new AuthError(400, "Choose a password with 12 to 128 characters.");
    }
    if (newPassword === currentPassword) {
      throw new AuthError(400, "Choose a password different from your current one.");
    }

    const [rows] = await pool.execute(
      "SELECT username, password_salt AS salt, password_hash AS passwordHash FROM owner_accounts WHERE id = 1"
    );
    const owner = rows[0];
    if (!owner) throw new AuthError(409, "No owner account exists yet. Create an account first.");
    const salt = Buffer.from(owner.salt, "hex");
    const expected = Buffer.from(owner.passwordHash, "hex");
    const actual = Buffer.from(await scrypt(currentPassword, salt, 64));
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      throw new AuthError(401, "Your current password is incorrect.");
    }

    const newSalt = randomBytes(16);
    const passwordHash = Buffer.from(await scrypt(newPassword, newSalt, 64));
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      await connection.execute(
        "UPDATE owner_accounts SET password_salt = ?, password_hash = ? WHERE id = 1",
        [newSalt.toString("hex"), passwordHash.toString("hex")]
      );
      const session = await createSession(connection, { role: "owner", username: owner.username });
      await connection.commit();
      return session;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  async function validate(request) {
    const token = readCookie(request, "credit_tracker_session");
    if (!token) return null;
    const tokenHash = hashSessionToken(token);
    const [rows] = await pool.execute(
      `SELECT owner.username
       FROM owner_sessions AS sessions
       INNER JOIN owner_accounts AS owner ON owner.id = sessions.owner_id
       WHERE sessions.token_hash = ? AND sessions.expires_at > UTC_TIMESTAMP()
       LIMIT 1`,
      [tokenHash]
    );
    if (rows[0]) return { username: rows[0].username, role: "owner" };

    const [staffRows] = await pool.execute(
      `SELECT staff.username
       FROM staff_sessions AS sessions
       INNER JOIN staff_accounts AS staff ON staff.id = sessions.staff_id
       WHERE sessions.token_hash = ? AND sessions.expires_at > UTC_TIMESTAMP()
       LIMIT 1`,
      [tokenHash]
    );
    return staffRows[0] ? { username: staffRows[0].username, role: "staff" } : null;
  }

  async function logout(request) {
    const token = readCookie(request, "credit_tracker_session");
    if (!token) return;
    await pool.execute("DELETE FROM owner_sessions WHERE token_hash = ?", [hashSessionToken(token)]);
    await pool.execute("DELETE FROM staff_sessions WHERE token_hash = ?", [hashSessionToken(token)]);
  }

  async function status() {
    const [rows] = await pool.execute("SELECT 1 AS configured FROM owner_accounts WHERE id = 1");
    return { setupRequired: rows.length === 0 };
  }

  return { setup, login, changePassword, createStaff, listStaff, deleteStaff, resetPassword, logout, status, validate };
}

module.exports = { AuthError, createAuth, createMySqlAuth };
