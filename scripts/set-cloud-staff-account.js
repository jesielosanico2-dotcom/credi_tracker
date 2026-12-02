const { execFileSync } = require("node:child_process");
const { randomBytes, randomUUID } = require("node:crypto");
const path = require("node:path");
const readline = require("node:readline");
const { stdin, stdout } = require("node:process");
const { StringDecoder } = require("node:string_decoder");
const { hashPassword } = require("../src/d1-auth");

const databaseName = "credit-tracker";
const wranglerCli = path.resolve(__dirname, "..", "node_modules", "wrangler", "bin", "wrangler.js");
const usernamePattern = /^[a-zA-Z0-9._-]{3,40}$/;
const passwordIterations = 100000;

function readHidden(prompt) {
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") {
    return Promise.reject(new Error("Run this command from an interactive terminal so your password can be hidden."));
  }

  return new Promise((resolve, reject) => {
    let value = "";
    const decoder = new StringDecoder("utf8");
    stdout.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();

    function finish(error) {
      stdin.removeListener("data", onData);
      stdin.setRawMode(false);
      stdout.write("\n");
      if (error) reject(error);
      else resolve(value);
    }

    function onData(buffer) {
      for (const character of decoder.write(buffer)) {
        const code = character.codePointAt(0);
        if (code === 3) {
          finish(new Error("Staff account setup cancelled."));
          return;
        }
        if (code === 13 || code === 10) {
          finish();
          return;
        }
        if (code === 8 || code === 127) {
          if (value.length > 0) {
            value = Array.from(value).slice(0, -1).join("");
            stdout.write("\b \b");
          }
          continue;
        }
        if (!/^\p{C}/u.test(character)) {
          value += character;
          stdout.write("*");
        }
      }
    }

    stdin.on("data", onData);
  });
}

function ask(prompt) {
  const interface_ = readline.createInterface({ input: stdin, output: stdout });
  return new Promise((resolve) => {
    interface_.question(prompt, (answer) => {
      interface_.close();
      resolve(answer.trim());
    });
  });
}

function escapeSql(value) {
  return value.replace(/'/g, "''");
}

function sleep(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function runWrangler(sql) {
  try {
    return execFileSync(process.execPath, [
      wranglerCli,
      "d1",
      "execute",
      databaseName,
      "--remote",
      "--command",
      sql,
      "--json",
      "--yes"
    ], { encoding: "utf8", windowsHide: true, timeout: 60000 });
  } catch (error) {
    const message = [error.stderr, error.stdout, error.message]
      .map((part) => (part ? String(part).trim() : ""))
      .filter(Boolean)
      .join("\n");
    const detail = message || "no output from Wrangler";
    error.transient = /fetch failed|timed out|timeout|ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|socket hang up|network|other side closed/i.test(detail);
    error.detail = detail.split("\n").filter(Boolean).slice(-3).join(" ");
    throw error;
  }
}

function executeRemoteSql(sql) {
  let output;
  let lastError;
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    try {
      output = runWrangler(sql);
      lastError = undefined;
      break;
    } catch (error) {
      lastError = error;
      if (!error.transient) break;
      stdout.write(`Cloudflare did not answer (attempt ${attempt} of 8): ${error.detail || "unknown error"} - retrying...\n`);
      sleep(3000 + attempt * 1000);
    }
  }
  if (lastError) {
    throw new Error(`Cloudflare/Wrangler failed: ${lastError.detail || lastError.message}`);
  }

  let results;
  try {
    results = JSON.parse(output);
  } catch {
    throw new Error(`Wrangler returned an unexpected response while updating the hosted database: ${String(output).trim().slice(0, 400)}`);
  }
  if (!Array.isArray(results) || results.length === 0 || results.some((result) => result.success !== true)) {
    throw new Error("Wrangler did not confirm the hosted database operation.");
  }
  return results.flatMap((result) => result.results || []);
}

async function main() {
  if (!stdin.isTTY || typeof stdin.setRawMode !== "function") {
    throw new Error("Run this command from an interactive terminal so your password can be hidden.");
  }

  const setupRows = executeRemoteSql(
    "SELECT (SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'staff_accounts') AS staff_tables, (SELECT username FROM owner_accounts WHERE id = 1) AS owner_username"
  );
  const setup = setupRows[0] || {};
  if (!setup.staff_tables) {
    throw new Error("The hosted database has no staff tables yet. Run \"cf:d1:migrate\" first.");
  }

  const ownerRows = setup.owner_username ? [{ username: setup.owner_username }] : [];
  if (ownerRows.length === 0) {
    stdout.write("No hosted owner account exists yet. Create it with \"npm run owner:set-account:cloud\" before you sign in.\n");
  }

  const username = await ask("Staff username (3-40 letters, numbers, dots, hyphens, or underscores): ");
  if (!usernamePattern.test(username)) {
    throw new Error("Choose a username with 3 to 40 characters using only letters, numbers, dots, hyphens, or underscores. No changes were made.");
  }
  const escapedUsername = escapeSql(username);

  if (ownerRows.length > 0 && ownerRows[0].username.toLowerCase() === username.toLowerCase()) {
    throw new Error(`"${ownerRows[0].username}" is the owner account. Choose a different staff username. No changes were made.`);
  }

  const password = await readHidden("Staff password (12-128 characters): ");
  if (password.length < 12 || password.length > 128) {
    throw new Error("Choose a password with 12 to 128 characters. No changes were made.");
  }
  const confirmedPassword = await readHidden("Confirm staff password: ");
  if (password !== confirmedPassword) {
    throw new Error("The passwords do not match. No changes were made.");
  }

  const salt = randomBytes(16);
  const saltHex = salt.toString("hex");
  const passwordHash = Buffer.from(await hashPassword(password, salt)).toString("hex");
  const existing = executeRemoteSql(`SELECT id FROM staff_accounts WHERE username = '${escapedUsername}' COLLATE NOCASE`);
  const staffId = existing.length > 0 ? existing[0].id : randomUUID();

  const accountSql = existing.length > 0
    ? `UPDATE staff_accounts SET password_salt = '${saltHex}', password_hash = '${passwordHash}', password_iterations = ${passwordIterations} WHERE id = '${escapeSql(staffId)}'`
    : `INSERT INTO staff_accounts (id, username, password_salt, password_hash, password_iterations) VALUES ('${escapeSql(staffId)}', '${escapedUsername}', '${saltHex}', '${passwordHash}', ${passwordIterations})`;
  executeRemoteSql(`${accountSql}; DELETE FROM staff_sessions WHERE staff_id = '${escapeSql(staffId)}';`);

  const verification = executeRemoteSql(
    `SELECT username, password_salt = '${saltHex}' AS password_updated, (SELECT COUNT(*) FROM staff_sessions WHERE staff_id = '${escapeSql(staffId)}') AS remaining_sessions FROM staff_accounts WHERE id = '${escapeSql(staffId)}'`
  );
  if (
    verification.length !== 1 ||
    verification[0].username !== username ||
    verification[0].password_updated !== 1 ||
    verification[0].remaining_sessions !== 0
  ) {
    throw new Error("The hosted staff account could not be verified.");
  }

  stdout.write(
    `${existing.length > 0 ? "Updated" : "Created"} the hosted staff account "${username}". It can sign in at the same sign-in screen and only sees the staff permissions. Store owner data was not changed.\n`
  );
}

main().catch((error) => {
  console.error(`Hosted staff account setup failed: ${error.message}`);
  if (/Cloudflare\/Wrangler failed/i.test(error.message)) {
    console.error(
      "The Cloudflare API is unreachable from this machine right now. Try the same command again in a minute, or open the app as the owner, click Staff, and add the account there (https://credi-tracker.jesielosanico2.workers.dev)."
    );
  }
  process.exitCode = 1;
});
