const { AuthError } = require("./auth-error");

const sessionDurationMs = 12 * 60 * 60 * 1000;
const passwordIterations = 100000;
const textEncoder = new TextEncoder();

function randomBytes(length) {
  return crypto.getRandomValues(new Uint8Array(length));
}

function toHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function fromHex(value) {
  return Uint8Array.from(value.match(/.{2}/g) || [], (byte) => Number.parseInt(byte, 16));
}

function toBase64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function readCookie(request, name) {
  const cookieHeader = request.headers.cookie || "";
  for (const item of cookieHeader.split(";")) {
    const separator = item.indexOf("=");
    if (separator >= 0 && item.slice(0, separator).trim() === name) {
      return item.slice(separator + 1).trim();
    }
  }
  return "";
}

async function hashPassword(password, salt, iterations = passwordIterations) {
  const material = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt, iterations },
    material,
    256
  );
  return new Uint8Array(bits);
}

async function hashToken(token) {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(token));
  return toHex(new Uint8Array(digest));
}

function equalBytes(first, second) {
  if (first.length !== second.length) return false;
  let difference = 0;
  for (let index = 0; index < first.length; index += 1) difference |= first[index] ^ second[index];
  return difference === 0;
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

function createD1Auth(database) {
  async function createSession(account) {
    const token = toBase64Url(randomBytes(32));
    const now = Date.now();
    const statements = [];
    if (account.role === "staff") {
      statements.push(database.prepare("DELETE FROM staff_sessions WHERE staff_id = ?").bind(account.staffId));
      statements.push(database.prepare(
        "INSERT INTO staff_sessions (token_hash, staff_id, created_at, expires_at) VALUES (?, ?, ?, ?)"
      ).bind(
        await hashToken(token),
        account.staffId,
        new Date(now).toISOString(),
        new Date(now + sessionDurationMs).toISOString()
      ));
    } else {
      statements.push(database.prepare("DELETE FROM owner_sessions"));
      statements.push(database.prepare(
        "INSERT INTO owner_sessions (token_hash, owner_id, created_at, expires_at) VALUES (?, 1, ?, ?)"
      ).bind(
        await hashToken(token),
        new Date(now).toISOString(),
        new Date(now + sessionDurationMs).toISOString()
      ));
    }
    await database.batch(statements);
    return { token, username: account.username, role: account.role };
  }

  async function setup(username, password) {
    const trimmedUsername = requireAccountInput(username, password);
    const salt = randomBytes(16);
    const passwordHash = await hashPassword(password, salt);
    try {
      await database.prepare(
        "INSERT INTO owner_accounts (id, username, password_salt, password_hash, password_iterations) VALUES (1, ?, ?, ?, ?)"
      ).bind(trimmedUsername, toHex(salt), toHex(passwordHash), passwordIterations).run();
    } catch (error) {
      if (/UNIQUE constraint failed|PRIMARY KEY/i.test(error.message)) {
        throw new AuthError(409, "An owner account has already been set up.");
      }
      throw error;
    }
    return createSession({ role: "owner", username: trimmedUsername });
  }

  async function login(username, password) {
    if (typeof password !== "string" || password.length > 128) {
      throw new AuthError(400, "Enter your password.");
    }
    const owner = await database
      .prepare("SELECT username, password_salt AS salt, password_hash AS passwordHash, password_iterations AS iterations FROM owner_accounts WHERE id = 1")
      .first();
    if (!owner) throw new AuthError(409, "Set up the owner account before signing in.");

    const suppliedUsername = typeof username === "string" && username.trim()
      ? username.trim()
      : owner.username;
    const ownerMatches = suppliedUsername.toLowerCase() === owner.username.toLowerCase();
    let account = ownerMatches
      ? { role: "owner", username: owner.username, salt: owner.salt, passwordHash: owner.passwordHash, iterations: owner.iterations }
      : null;
    if (!account) {
      const staff = await database
        .prepare("SELECT id, username, password_salt AS salt, password_hash AS passwordHash, password_iterations AS iterations FROM staff_accounts WHERE username = ? LIMIT 1")
        .bind(suppliedUsername)
        .first();
      if (staff) {
        account = { role: "staff", staffId: staff.id, username: staff.username, salt: staff.salt, passwordHash: staff.passwordHash, iterations: staff.iterations };
      }
    }
    const saltBytes = fromHex(account ? account.salt : "00".repeat(16));
    const actual = await hashPassword(password, saltBytes, account ? account.iterations : passwordIterations);
    if (!account || !equalBytes(actual, fromHex(account.passwordHash))) {
      throw new AuthError(401, "Incorrect username or password.");
    }
    return createSession(account);
  }

  async function createStaff(username, password) {
    const trimmedUsername = requireAccountInput(username, password);
    const owner = await database
      .prepare("SELECT username FROM owner_accounts WHERE id = 1")
      .first();
    if (!owner) throw new AuthError(409, "Create the owner account before adding staff.");
    if (owner.username.toLowerCase() === trimmedUsername.toLowerCase()) {
      throw new AuthError(409, "That username is already used by the owner account.");
    }

    const salt = randomBytes(16);
    const passwordHash = await hashPassword(password, salt);
    const id = toHex(randomBytes(16));
    const createdAt = new Date().toISOString();
    try {
      await database.prepare(
        "INSERT INTO staff_accounts (id, username, password_salt, password_hash, password_iterations, created_at) VALUES (?, ?, ?, ?, ?, ?)"
      ).bind(id, trimmedUsername, toHex(salt), toHex(passwordHash), passwordIterations, createdAt).run();
    } catch (error) {
      if (/UNIQUE constraint failed|PRIMARY KEY/i.test(error.message)) {
        throw new AuthError(409, "That staff username already exists.");
      }
      throw error;
    }
    return { id, username: trimmedUsername, createdAt };
  }

  async function listStaff() {
    const { results } = await database
      .prepare("SELECT id, username, created_at AS createdAt FROM staff_accounts ORDER BY username")
      .all();
    return (results || []).map((row) => ({ id: row.id, username: row.username, createdAt: row.createdAt }));
  }

  async function deleteStaff(id) {
    const staff = await database
      .prepare("SELECT id, username FROM staff_accounts WHERE id = ?")
      .bind(id)
      .first();
    if (!staff) throw new AuthError(404, "Staff account not found.");
    await database.batch([
      database.prepare("DELETE FROM staff_sessions WHERE staff_id = ?").bind(id),
      database.prepare("DELETE FROM staff_accounts WHERE id = ?").bind(id)
    ]);
    return { id: staff.id, username: staff.username };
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

    const owner = await database
      .prepare("SELECT username, password_salt AS salt, password_hash AS passwordHash, password_iterations AS iterations FROM owner_accounts WHERE id = 1")
      .first();
    if (!owner) throw new AuthError(409, "No owner account exists yet. Create an account first.");
    const actual = await hashPassword(currentPassword, fromHex(owner.salt), owner.iterations);
    if (!equalBytes(actual, fromHex(owner.passwordHash))) {
      throw new AuthError(401, "Your current password is incorrect.");
    }

    const salt = randomBytes(16);
    const passwordHash = await hashPassword(newPassword, salt);
    await database
      .prepare("UPDATE owner_accounts SET password_salt = ?, password_hash = ?, password_iterations = ? WHERE id = 1")
      .bind(toHex(salt), toHex(passwordHash), passwordIterations)
      .run();
    return createSession({ role: "owner", username: owner.username });
  }

  async function validate(request) {
    const token = readCookie(request, "credit_tracker_session");
    if (!token) return null;
    const tokenHash = await hashToken(token);
    const now = new Date().toISOString();
    const owner = await database.prepare(
      `SELECT owner.username
       FROM owner_sessions AS sessions
       INNER JOIN owner_accounts AS owner ON owner.id = sessions.owner_id
       WHERE sessions.token_hash = ? AND sessions.expires_at > ?
       LIMIT 1`
    ).bind(tokenHash, now).first();
    if (owner) return { username: owner.username, role: "owner" };

    const staff = await database.prepare(
      `SELECT staff.username
       FROM staff_sessions AS sessions
       INNER JOIN staff_accounts AS staff ON staff.id = sessions.staff_id
       WHERE sessions.token_hash = ? AND sessions.expires_at > ?
       LIMIT 1`
    ).bind(tokenHash, now).first();
    return staff ? { username: staff.username, role: "staff" } : null;
  }

  async function logout(request) {
    const token = readCookie(request, "credit_tracker_session");
    if (!token) return;
    const tokenHash = await hashToken(token);
    await database.batch([
      database.prepare("DELETE FROM owner_sessions WHERE token_hash = ?").bind(tokenHash),
      database.prepare("DELETE FROM staff_sessions WHERE token_hash = ?").bind(tokenHash)
    ]);
  }

  async function status() {
    const owner = await database.prepare("SELECT 1 AS configured FROM owner_accounts WHERE id = 1").first();
    return { setupRequired: !owner };
  }

  return { setup, login, changePassword, createStaff, listStaff, deleteStaff, logout, status, validate };
}

module.exports = { createD1Auth, hashPassword };
