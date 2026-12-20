import { describe, expect, it } from "vitest";
import { MASK, maskSecrets } from "../../src/core/redact.js";

// Made-up values in the shapes of real ones; none of them works anywhere. They are put together
// here, so that secret scanners do not take this file for a leak.
const KEYS = {
  anthropic: ["sk", "ant", "api03", "AbCdEf0123456789_ghIJklMNopQRstuVWxyz", "0123456789"].join("-"),
  openai: ["sk", "proj", "4f9KxQ2mN8vR1tY6uZ0aB3cD5eF7gH9j"].join("-"),
  github: ["ghp", "1A2b3C4d5E6f7G8h9I0jK1lM2nO3pQ4rS5tU"].join("_"),
  githubPat: ["github", "pat", "11ABCDEFG0123456789", "abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ"].join("_"),
  aws: ["AKIA", "IOSFODNN7EXAMPLE"].join(""),
  slack: ["xoxb", "123456789012", "1234567890123", "AbCdEfGhIjKlMnOpQrStUvWx"].join("-"),
  jwt: ["eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4ifQ", "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c"].join("."),
  codexhost: ["chc", "Ab0_-" + "Q4".repeat(19)].join("_"),
};

describe("masking secrets", () => {
  it("masks keys and tokens of common services, keeping what kind they were", () => {
    expect(maskSecrets(`ANTHROPIC_AUTH_TOKEN=${KEYS.anthropic}`)).toBe(`ANTHROPIC_AUTH_TOKEN=sk-${MASK}`);
    expect(maskSecrets(`用这个 key：${KEYS.openai} 试试`)).toBe(`用这个 key：sk-${MASK} 试试`);
    expect(maskSecrets(`git clone https://${KEYS.github}@github.com/o/r`)).toBe(`git clone https://ghp_${MASK}@github.com/o/r`);
    expect(maskSecrets(KEYS.githubPat)).toBe(`github_pat_${MASK}`);
    expect(maskSecrets(`aws_access_key_id = ${KEYS.aws}`)).toBe(`aws_access_key_id = AKIA${MASK}`);
    expect(maskSecrets(`slack: ${KEYS.slack}.`)).toBe(`slack: xoxb-${MASK}.`);
    expect(maskSecrets(`cookie ${KEYS.jwt} expired`)).toBe(`cookie eyJ${MASK} expired`);
    expect(maskSecrets("Authorization: Bearer abc123def456ghi789")).toBe(`Authorization: Bearer ${MASK}`);
    expect(maskSecrets("DATABASE_URL=postgres://admin:hunter2pass@db.local:5432/app")).toBe(`DATABASE_URL=postgres://admin:${MASK}@db.local:5432/app`);
  });

  it("masks private key blocks, also when they are cut off", () => {
    const block = ["-----BEGIN OPENSSH PRIVATE KEY-----", "b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ", "-----END OPENSSH PRIVATE KEY-----"].join("\n");
    expect(maskSecrets(`key:\n${block}\ndone`)).toBe("key:\n[private key]\ndone");
    expect(maskSecrets("-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA")).toBe("[private key]");
    // A public key or a certificate is no secret.
    expect(maskSecrets("-----BEGIN PUBLIC KEY-----\nMIIBIjAN")).toBe("-----BEGIN PUBLIC KEY-----\nMIIBIjAN");
  });

  it("masks password= and token: style assignments, quoted or not", () => {
    expect(maskSecrets("PASSWORD=hunter2")).toBe(`PASSWORD=${MASK}`);
    expect(maskSecrets("mysql -u root --password=s3cr3t!")).toBe(`mysql -u root --password=${MASK}`);
    expect(maskSecrets('{"api_key": "abc123xyz", "name": "x"}')).toBe(`{"api_key": "${MASK}", "name": "x"}`);
    expect(maskSecrets("client_secret: 'two words here'")).toBe(`client_secret: '${MASK}'`);
    expect(maskSecrets("SECRET_KEY = django-insecure-abc")).toBe(`SECRET_KEY = ${MASK}`);
    expect(maskSecrets("accessToken: tok_9f8e7d6c")).toBe(`accessToken: ${MASK}`);
    expect(maskSecrets("数据库密码：Abc12345，记得改")).toBe(`数据库密码：${MASK}，记得改`);
  });

  it("masks a CodexHost credential even when embedded in surrounding text", () => {
    expect(maskSecrets(`Authorization: Bearer ${KEYS.codexhost}`)).toBe(`Authorization: Bearer chc_${MASK}`);
    expect(maskSecrets(`file_${KEYS.codexhost}.txt`)).toBe(`file_chc_${MASK}.txt`);
    expect(maskSecrets(KEYS.codexhost.slice(0, -1))).toBe(KEYS.codexhost.slice(0, -1));
  });

  it.each([
    ["password=7", `password=${MASK}`],
    ['"passwd": "42"', `"passwd": "${MASK}"`],
    ["PWD : '012345'", `PWD : '${MASK}'`],
    ["passcode=0011223344", `passcode=${MASK}`],
    ["pin=91.", `pin=${MASK}.`],
    ["数据库密码：2，", `数据库密码：${MASK}，`],
    ["口令='93';", `口令='${MASK}';`],
    ['"登录验证码": 4', `"登录验证码": ${MASK}`],
    ["验证码：１２３４", `验证码：${MASK}`],
    ["DB_PASSWORD=05", `DB_PASSWORD=${MASK}`],
  ])("masks a numeric password assignment %s", (input, expected) => {
    expect(maskSecrets(input)).toBe(expected);
    expect(maskSecrets(expected)).toBe(expected);
  });

  it("leaves alone what only looks like one: types, counts, references and prose", () => {
    for (const text of [
      "token: string",
      "max_tokens=4096",
      "token=1234",
      "secret=1234",
      "passwords=1234",
      "spin=1234",
      "password=$DB_PASSWORD",
      "token=${GITHUB_TOKEN}",
      "api_key = os.environ",
      "const token = process.env.TOKEN",
      "sk-learn-tutorial is a package",
      "use Bearer authentication for this API",
      "the secretary said password is required",
      "PR #42 修复结算页",
    ])
      expect(maskSecrets(text)).toBe(text);
  });

  it("changes nothing more when run again", () => {
    const text = `token=${KEYS.github} and password: "a b c" and Bearer ${KEYS.jwt} and ${KEYS.anthropic}`;
    const once = maskSecrets(text);
    expect(once).not.toContain("1A2b3C4d");
    expect(maskSecrets(once)).toBe(once);
  });
});
