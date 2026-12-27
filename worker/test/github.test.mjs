import assert from "node:assert/strict";
import { createHmac, createVerify, generateKeyPairSync } from "node:crypto";
import { test } from "node:test";
import { appJwt, GitHub, verifySignature } from "../src/github.mjs";
import { FakeGitHub, KEYS, REPO } from "./fake-github.mjs";

const sign = (secret, body) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
const bytes = (value) => new TextEncoder().encode(value);

test("正しい署名だけを通す", async () => {
  const body = '{"a":1}';
  assert.equal(await verifySignature("secret", bytes(body), sign("secret", body)), true);
  assert.equal(await verifySignature("secret", bytes(body), sign("other", body)), false);
  assert.equal(await verifySignature("secret", bytes('{"a":2}'), sign("secret", body)), false);
});

test("署名がない、形が違う、鍵がないときは通さない", async () => {
  const body = bytes("{}");
  assert.equal(await verifySignature("secret", body, null), false);
  assert.equal(await verifySignature("secret", body, "sha256=abc"), false);
  assert.equal(await verifySignature("secret", body, `sha1=${"0".repeat(64)}`), false);
  assert.equal(await verifySignature("", body, sign("", "{}")), false);
});

function verifyJwt(jwt, publicKey) {
  const [header, payload, signature] = jwt.split(".");
  const ok = createVerify("RSA-SHA256").update(`${header}.${payload}`).verify(publicKey, signature, "base64url");
  return { ok, claims: JSON.parse(Buffer.from(payload, "base64url").toString()) };
}

test("GitHub が渡す形（PKCS#1）の鍵で、JWT に署名できる", async () => {
  const { ok, claims } = verifyJwt(await appJwt(123, KEYS.privateKey, 1000), KEYS.publicKey);
  assert.equal(ok, true);
  assert.deepEqual(claims, { iat: 940, exp: 1540, iss: "123" });
});

test("PKCS#8 の鍵と、改行が文字になった鍵でも署名できる", async () => {
  const keys = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  assert.equal(verifyJwt(await appJwt(1, keys.privateKey, 1000), keys.publicKey).ok, true);
  const escaped = KEYS.privateKey.replace(/\n/g, "\\n");
  assert.equal(verifyJwt(await appJwt(1, escaped, 1000), KEYS.publicKey).ok, true);
});

function client(fake) {
  return new GitHub({ appId: 123, privateKey: KEYS.privateKey, repository: REPO, fetchImpl: fake.fetch });
}

test("トークンは、このリポジトリだけに絞って、1回だけ取る", async () => {
  const fake = new FakeGitHub();
  fake.branches.set("main", "c1");
  const github = client(fake);
  await github.branchHead("main");
  await github.branchHead("main");
  assert.deepEqual(fake.tokenRequest, { repositories: ["pami"] });
  assert.equal(fake.requests.filter((request) => request.includes("access_tokens")).length, 1);
});

test("定義ファイルだけを読み、ふつうのファイルでないものは null にする", async () => {
  const fake = new FakeGitHub();
  fake.commits.set("c1", {
    "members.json": "M",
    "mail/admin.json": "A",
    "mail/members/alice.json": { mode: "120000", type: "blob", text: "mail/admin.json" },
    "mail/sub": { mode: "160000", type: "commit" },
    "mail/members": { mode: "040000", type: "tree" },
    "README.md": "readme",
    "tools/check.mjs": "code",
  });
  const files = await client(fake).definitionFiles("c1");
  assert.deepEqual(
    [...files].sort(),
    [
      ["mail/admin.json", "A"],
      ["mail/members/alice.json", null],
      ["mail/sub", null],
      ["members.json", "M"],
    ],
  );
});

test("日本語の入った中身を、正しく読む", async () => {
  const fake = new FakeGitHub();
  fake.commits.set("c1", { "members.json": "日本語の中身\n".repeat(20) });
  const files = await client(fake).definitionFiles("c1");
  assert.equal(files.get("members.json"), "日本語の中身\n".repeat(20));
});

test("名前を変えたファイルは、元の名前と新しい名前の両方を返す", async () => {
  const fake = new FakeGitHub();
  fake.pulls.set(1, {
    files: [
      { filename: "mail/members/alice.json", previous_filename: "mail/members/bob.json", status: "renamed" },
      { filename: "README.md", status: "modified" },
    ],
  });
  const result = await client(fake).pullPaths(1);
  assert.deepEqual(result, { paths: ["README.md", "mail/members/alice.json", "mail/members/bob.json"], tooMany: false });
});

test("変更されたファイルが 100 件を超えても、すべて読む", async () => {
  const fake = new FakeGitHub();
  fake.pulls.set(1, { files: Array.from({ length: 250 }, (_, index) => ({ filename: `f${index}` })) });
  assert.equal((await client(fake).pullPaths(1)).paths.length, 250);
});

test("API が失敗したら、状態だけを入れた誤りを投げる", async () => {
  const fake = new FakeGitHub();
  fake.down = true;
  await assert.rejects(client(fake).branchHead("main"), /GitHub の API が失敗した（インストールの取得、状態 503）/);
});
