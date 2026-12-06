import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// Issue #564: a provider rejection must not look like a delivered message.
// The send marks the message failed and stores the error on the outbound job,
// but nothing logged it server-side and the thread view never surfaced it,
// so the reply rendered exactly like a sent message.

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = mkdtempSync(join(root, "tests", ".tmp-send-failed-status-"));
after(() => rmSync(outDir, { recursive: true, force: true }));

await build({
	stdin: {
		contents: `
			export { SqliteDatabase } from "./server/runtime/sqlite-database.ts";
			export { applyMigrations } from "./server/runtime/migrate.ts";
			export { sendEmail } from "./src/lib/email/send.ts";
			export { getMessageThreadForUser } from "./src/lib/email/thread-view.ts";
			export { getMessageWithBodyForUser } from "./src/lib/email/inbound.ts";
		`,
		resolveDir: root,
		sourcefile: "entry.ts",
	},
	outfile: join(outDir, "entry.mjs"),
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node24",
	tsconfig: join(root, "tsconfig.json"),
	packages: "external",
	logLevel: "silent",
});

const { SqliteDatabase, applyMigrations, sendEmail, getMessageThreadForUser, getMessageWithBodyForUser } =
	await import(pathToFileURL(join(outDir, "entry.mjs")).href);

const PROVIDER_ERROR = "email.sending.error.email.recipient_plan_restricted (code 10208)";
const seconds = (date) => Math.floor(date.getTime() / 1000);

async function createSendFixture(t, sendImpl) {
	const database = new SqliteDatabase(join(outDir, `${crypto.randomUUID()}.sqlite`));
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	const now = seconds(new Date());
	database.db.prepare("INSERT INTO users (id, email, name, password_hash, created_at) VALUES ('u1', 'kevin@example.com', 'Kevin', 'x', ?)").run(now);
	database.db.prepare("INSERT INTO domains (id, user_id, hostname, zone_id, sending_provider, created_at) VALUES ('d1', 'u1', 'example.com', 'zone', 'cloudflare', ?)").run(now);
	database.db.prepare("INSERT INTO mailboxes (id, user_id, domain_id, local_part, type, created_at) VALUES ('mb1', 'u1', 'd1', 'kevin', 'primary', ?)").run(now);
	const env = {
		DB: database,
		BUCKET: { put: async () => undefined, get: async () => null, delete: async () => undefined, head: async () => null },
		EMAIL: { send: sendImpl },
		OUTBOUND_QUEUE: { send: async () => undefined },
	};
	const input = { userId: "u1", mailboxId: "mb1", from: "kevin@example.com", to: "anna@example.org", subject: "Hi", text: "hello" };
	return { env, input, raw: database.db };
}

async function createThreadFixture(t) {
	const database = new SqliteDatabase(":memory:");
	t.after(() => database.db.close());
	await applyMigrations(database, join(root, "drizzle/migrations"));
	database.db.pragma("foreign_keys = OFF");
	database.db.prepare("INSERT INTO mailboxes (id, user_id, domain_id, local_part, created_at) VALUES ('mb1', 'u1', 'd1', 'kevin', 1)").run();
	database.db.exec(`
		INSERT INTO messages (id, user_id, mailbox_id, direction, from_addr, to_addr, subject, status, read, thread_id, created_at)
		VALUES
			('msg-failed', 'u1', 'mb1', 'outbound', 'kevin@example.com', 'anna@example.org', 'Re: Hi', 'failed', 1, 't1', 1),
			('msg-in', 'u1', 'mb1', 'inbound', 'anna@example.org', 'kevin@example.com', 'Hi', 'sent', 1, 't1', 1);
		INSERT INTO outbound_jobs (id, user_id, message_id, status, error, payload, created_at, updated_at)
		VALUES ('job-failed', 'u1', 'msg-failed', 'failed', '${PROVIDER_ERROR}', '{}', 1, 1);
	`);
	return { DB: database };
}

test("a provider rejection marks the message failed, stores the error, and logs it server-side", async (t) => {
	const { env, input, raw } = await createSendFixture(t, async () => { throw new Error(PROVIDER_ERROR); });
	const logged = [];
	const originalError = console.error;
	console.error = (...args) => { logged.push(args); };
	t.after(() => { console.error = originalError; });

	await assert.rejects(sendEmail(env, input), new RegExp(PROVIDER_ERROR.replace(/[()]/g, "\\$&")));

	const message = raw.prepare("SELECT status FROM messages").get();
	assert.equal(message.status, "failed");
	const job = raw.prepare("SELECT status, error FROM outbound_jobs").get();
	assert.equal(job.status, "failed");
	assert.match(job.error, /recipient_plan_restricted/);
	const failureLog = logged.find((args) => args.some((arg) => typeof arg === "string" && arg.includes("Failed to send message")));
	assert.ok(failureLog, `expected a server-side failure log, saw: ${JSON.stringify(logged)}`);
	assert.match(JSON.stringify(failureLog), /recipient_plan_restricted/);
});

test("the thread view carries the provider error on the failed message only", async (t) => {
	const env = await createThreadFixture(t);
	const result = await getMessageThreadForUser(env, { id: "u1", role: "admin" }, "msg-failed");
	assert.ok(result);
	assert.equal(result.messages.length, 2);
	const failed = result.messages.find((message) => message.id === "msg-failed");
	const inbound = result.messages.find((message) => message.id === "msg-in");
	assert.equal(failed.status, "failed");
	assert.equal(failed.sendError, PROVIDER_ERROR);
	assert.equal(inbound.sendError, null);
});

test("the reader detail carries the provider error on the failed anchor", async (t) => {
	const env = await createThreadFixture(t);
	const data = await getMessageWithBodyForUser(env, { id: "u1", role: "admin" }, "msg-failed");
	assert.ok(data);
	assert.equal(data.message.status, "failed");
	assert.equal(data.message.sendError, PROVIDER_ERROR);
	const inbound = await getMessageWithBodyForUser(env, { id: "u1", role: "admin" }, "msg-in");
	assert.equal(inbound.message.sendError, null);
});
