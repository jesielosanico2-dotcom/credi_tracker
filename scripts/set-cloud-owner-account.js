const { execFileSync } = require("node:child_process");
const { randomBytes } = require("node:crypto");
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
          finish(new Error("Owner account update cancelled."));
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

function executeRemoteSql(sql) {
  let output;
  try {
    output = execFileSync(process.execPath, [
      wranglerCli,
      "d1",
      "execute",
      databaseName,
      "--remote",
      "--command",
      sql,
      "--json",
      "--yes"
    ], { encoding: "utf8", windowsHide: true });
  } catch (error) {
    const stderr = error.stderr ? String(error.stderr).trim() : "";
    throw new Error(stderr || error.message);
  }

  let results;
  try {
    results = JSON.parse(output);
  } catch {
    throw new Error("Wrangler returned an unexpected response while updating the hosted database.");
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

  const existing = executeRemoteSql("SELECT username FROM owner_accounts WHERE id = 1");
  const currentUsername = existing.length > 0 ? existing[0].username : "";
  stdout.write(currentUsername
    ? `Updating the hosted owner account "${currentUsername}".\n`
    : "No hosted owner account exists yet; a new one will be created.\n");

  const username = await ask(
    currentUsername
      ? `Owner username (press Enter to keep "${currentUsername}"): `
      : "Owner username (3-40 letters, numbers, dots, hyphens, or underscores): "
  ) || currentUsername;
  if (!usernamePattern.test(username)) {
    throw new Error("Choose a username with 3 to 40 characters using only letters, numbers, dots, hyphens, or underscores. No changes were made.");
  }

  const firstPassword = await readHidden("New password (12-128 characters): ");
  if (firstPassword.length < 12 || firstPassword.length > 128) {
    throw new Error("Choose a password with 12 to 128 characters. No changes were made.");
  }
  const confirmedPassword = await readHidden("Confirm new password: ");
  if (firstPassword !== confirmedPassword) {
    throw new Error("The passwords do not match. No changes were made.");
  }

  const salt = randomBytes(16);
  const saltHex = salt.toString("hex");
  const passwordHash = Buffer.from(await hashPassword(firstPassword, salt)).toString("hex");
  const escapedUsername = escapeSql(username);
  const accountSql = currentUsername
    ? `UPDATE owner_accounts SET username = '${escapedUsername}', password_salt = '${saltHex}', password_hash = '${passwordHash}', password_iterations = ${passwordIterations} WHERE id = 1`
    : `INSERT INTO owner_accounts (id, username, password_salt, password_hash, password_iterations) VALUES (1, '${escapedUsername}', '${saltHex}', '${passwordHash}', ${passwordIterations})`;
  executeRemoteSql(`${accountSql}; DELETE FROM owner_sessions;`);

  const verification = executeRemoteSql(
    `SELECT username, password_salt = '${saltHex}' AS password_updated, (SELECT COUNT(*) FROM owner_sessions) AS remaining_sessions FROM owner_accounts WHERE id = 1`
  );
  if (
    verification.length !== 1 ||
    verification[0].username !== username ||
    verification[0].password_updated !== 1 ||
    verification[0].remaining_sessions !== 0
  ) {
    throw new Error("The hosted owner account update could not be verified.");
  }

  stdout.write(`Hosted owner account "${username}" is ready. Sign in with the new password; existing sessions were signed out. Customer and transaction data were not changed.\n`);
}

main().catch((error) => {
  console.error(`Hosted owner account update failed: ${error.message}`);
  process.exitCode = 1;
});
