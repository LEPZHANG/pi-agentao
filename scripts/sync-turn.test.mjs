import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { parseTranscript, redactText, turnFileBase } from "./sync-turn.mjs";

const scriptPath = fileURLToPath(new URL("./sync-turn.mjs", import.meta.url));

function run(command, args, options = {}) {
	return execFileSync(command, args, { encoding: "utf8", ...options }).trim();
}

test("redacts common credentials without removing ordinary text", () => {
	const source = [
		"Keep this explanation.",
		"api_key = \"fake-secret-value-123456\"",
		"token: sk-ms-FakeKeyForTestingOnly1234567890",
		"AWS: AKIAABCDEFGHIJKLMNOP",
	].join("\n");
	const result = redactText(source);
	assert.match(result.text, /Keep this explanation/);
	assert.doesNotMatch(result.text, /fake-secret-value-123456/);
	assert.doesNotMatch(result.text, /FakeKeyForTestingOnly/);
	assert.doesNotMatch(result.text, /AKIAABCDEFGHIJKLMNOP/);
	assert.ok(result.count >= 3);
});

test("extracts only user prompts and visible assistant text by turn", () => {
	const records = [
		{ type: "metadata", system: "must not be exported" },
		{ type: "turn.prompt", turnId: 0, input: [{ type: "text", text: "Implement the feature" }] },
		{
			type: "context.append_loop_event",
			event: { type: "content.part", turnId: "0", part: { type: "think", think: "private reasoning" } },
		},
		{
			type: "context.append_loop_event",
			event: { type: "content.part", turnId: "0", part: { type: "text", text: "Working on it" } },
		},
		{
			type: "context.append_loop_event",
			event: { type: "tool.result", turnId: "0", output: "sensitive tool output" },
		},
		{
			type: "context.append_loop_event",
			event: { type: "content.part", turnId: "0", part: { type: "text", text: "Feature implemented" } },
		},
		{ type: "turn.ended", turnId: 0, reason: "completed", time: 1000 },
	];
	const turns = parseTranscript(records.map((record) => JSON.stringify(record)).join("\n"));
	assert.equal(turns.length, 1);
	assert.equal(turns[0].prompt, "Implement the feature");
	assert.equal(turns[0].response, "Feature implemented");
	assert.equal(turns[0].finishReason, "completed");
	assert.equal(turns[0].completedAt, "1970-01-01T00:00:01.000Z");
	assert.equal(turnFileBase(turns[0].turnId), "turn-000000");
});

test("pushes a redacted turn and code snapshot to another clone", (t) => {
	const temporary = mkdtempSync(join(tmpdir(), "turn-sync-integration-"));
	t.after(() => rmSync(temporary, { recursive: true, force: true }));
	const remote = join(temporary, "remote.git");
	const work = join(temporary, "work");
	const other = join(temporary, "other");
	run("git", ["init", "--bare", "--initial-branch=main", remote]);
	run("git", ["init", "-b", "main", work]);
	run("git", ["-C", work, "config", "user.name", "Turn Sync Test"]);
	run("git", ["-C", work, "config", "user.email", "turn-sync@example.invalid"]);
	writeFileSync(join(work, "README.md"), "initial\n");
	run("git", ["-C", work, "add", "--", "README.md"]);
	run("git", ["-C", work, "commit", "-m", "initial"]);
	run("git", ["-C", work, "remote", "add", "origin", remote]);
	run("git", ["-C", work, "push", "-u", "origin", "main"]);
	writeFileSync(join(work, "feature.txt"), "code changed during the turn\n");

	const transcript = join(temporary, "wire.jsonl");
	const records = [
		{ type: "turn.prompt", turnId: 0, input: [{ type: "text", text: "Ship this change" }] },
		{
			type: "context.append_loop_event",
			event: { type: "tool.result", turnId: "0", output: "tool-only-secret-must-not-export" },
		},
		{ type: "turn.ended", turnId: 0, reason: "completed", time: 1000 },
		{ type: "turn.prompt", turnId: 1, input: [{ type: "text", text: "Do not archive this unfinished turn" }] },
		{
			type: "context.append_loop_event",
			event: { type: "content.part", turnId: "1", part: { type: "text", text: "Still working" } },
		},
	];
	writeFileSync(transcript, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
	const payload = {
		hook_event_name: "Stop",
		session_id: "session_integration",
		turn_id: 0,
		response_text: "Done with sk-ms-FakeKeyForTestingOnly1234567890",
		finish_reason: "completed",
		transcript_path: transcript,
	};
	run(process.execPath, [scriptPath], {
		input: JSON.stringify(payload),
		env: { ...process.env, TURN_SYNC_REPO: work },
	});
	run("git", ["clone", remote, other]);
	const archivedPath = join(other, "sync", "sessions", "session_integration", "turns", "turn-000000.json");
	const markdownPath = archivedPath.replace(/\.json$/, ".md");
	assert.equal(existsSync(archivedPath), true);
	assert.equal(existsSync(markdownPath), true);
	assert.equal(existsSync(archivedPath.replace("turn-000000", "turn-000001")), false);
	assert.equal(readFileSync(join(other, "feature.txt"), "utf8"), "code changed during the turn\n");
	const archived = JSON.parse(readFileSync(archivedPath, "utf8"));
	assert.equal(archived.prompt, "Ship this change");
	assert.match(archived.response, /REDACTED_API_KEY/);
	assert.doesNotMatch(archived.response, /FakeKeyForTestingOnly/);
	assert.doesNotMatch(readFileSync(markdownPath, "utf8"), /tool-only-secret-must-not-export/);

	const firstCommit = run("git", ["-C", work, "rev-parse", "HEAD"]);
	run(process.execPath, [scriptPath], {
		input: JSON.stringify(payload),
		env: { ...process.env, TURN_SYNC_REPO: work },
	});
	assert.equal(run("git", ["-C", work, "rev-parse", "HEAD"]), firstCommit);
});
