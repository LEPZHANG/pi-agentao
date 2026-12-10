import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REDACTION_RULES = [
	{
		pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g,
		replacement: "[REDACTED_PRIVATE_KEY]",
	},
	{ pattern: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replacement: "[REDACTED_GITHUB_TOKEN]" },
	{ pattern: /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, replacement: "[REDACTED_GITHUB_TOKEN]" },
	{ pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "[REDACTED_AWS_KEY]" },
	{ pattern: /\bsk-(?:ms-)?[A-Za-z0-9_-]{8,}\b/g, replacement: "[REDACTED_API_KEY]" },
	{
		pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
		replacement: "[REDACTED_JWT]",
	},
	{ pattern: /\bBearer\s+[A-Za-z0-9._~+/-]{12,}={0,2}/gi, replacement: "Bearer [REDACTED]" },
	{
		pattern: /\b(api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|passwd|authorization)(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi,
		replacement: "$1$2[REDACTED]",
	},
];

const RESIDUAL_SECRET_PATTERNS = [
	/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
	/\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
	/\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
	/\bAKIA[0-9A-Z]{16}\b/,
	/\bsk-(?:ms-)?[A-Za-z0-9_-]{8,}\b/,
	/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
];

export function redactText(input) {
	let text = input;
	let count = 0;
	for (const rule of REDACTION_RULES) {
		text = text.replace(rule.pattern, (...args) => {
			count += 1;
			const captures = args.slice(1, -2);
			return rule.replacement.replace(/\$(\d)/g, (match, index) => captures[Number(index) - 1] ?? match);
		});
	}
	for (const pattern of RESIDUAL_SECRET_PATTERNS) {
		if (pattern.test(text)) {
			throw new Error("A potential credential remained after transcript redaction");
		}
	}
	return { text, count };
}

function textFromParts(parts) {
	if (!Array.isArray(parts)) return "";
	return parts
		.filter((part) => part?.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n");
}

export function parseTranscript(source) {
	const turns = new Map();
	for (const line of source.split(/\r?\n/)) {
		if (!line.trim()) continue;
		let record;
		try {
			record = JSON.parse(line);
		} catch {
			continue;
		}
		if (record.type === "turn.prompt") {
			const turnId = String(record.turnId ?? turns.size);
			turns.set(turnId, {
				turnId,
				prompt: textFromParts(record.input),
				response: "",
				finishReason: undefined,
				completedAt: undefined,
			});
			continue;
		}
		if (record.type === "context.append_loop_event") {
			const event = record.event;
			if (event?.type !== "content.part" || event.part?.type !== "text") continue;
			const turn = turns.get(String(event.turnId));
			if (turn && typeof event.part.text === "string") turn.response = event.part.text;
			continue;
		}
		if (record.type === "turn.ended") {
			const turn = turns.get(String(record.turnId));
			if (!turn) continue;
			turn.finishReason = typeof record.reason === "string" ? record.reason : undefined;
			if (typeof record.time === "number") turn.completedAt = new Date(record.time).toISOString();
		}
	}
	return [...turns.values()];
}

function safeComponent(value) {
	const safe = String(value).replace(/[^A-Za-z0-9._-]/g, "-").replace(/^\.+/, "");
	return safe || "unknown";
}

export function turnFileBase(turnId) {
	const value = String(turnId);
	return /^\d+$/.test(value) ? `turn-${value.padStart(6, "0")}` : `turn-${safeComponent(value)}`;
}

export function renderMarkdown(turn) {
	return [
		`# Turn ${turn.turn_id}`,
		"",
		`- Session: \`${turn.session_id}\``,
		`- Completed: ${turn.completed_at ?? "unknown"}`,
		`- Finish reason: ${turn.finish_reason ?? "unknown"}`,
		`- Redactions: ${turn.redactions}`,
		"",
		"## User",
		"",
		turn.prompt || "_No user prompt was available._",
		"",
		"## Assistant",
		"",
		turn.response || "_No final text response was available._",
		"",
	].join("\n");
}

function writeIfChanged(path, content) {
	if (existsSync(path) && readFileSync(path, "utf8") === content) return false;
	mkdirSync(dirname(path), { recursive: true });
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, content, "utf8");
	renameSync(temporary, path);
	return true;
}

function archiveTurns(repo, payload) {
	const transcriptPath = typeof payload.transcript_path === "string" ? payload.transcript_path : "";
	let turns = [];
	if (transcriptPath && existsSync(transcriptPath)) {
		turns = parseTranscript(readFileSync(transcriptPath, "utf8"));
	}
	const currentTurnId = String(payload.turn_id ?? turns.at(-1)?.turnId ?? "unknown");
	let current = turns.find((turn) => turn.turnId === currentTurnId);
	if (!current) {
		current = {
			turnId: currentTurnId,
			prompt: "",
			response: "",
			finishReason: undefined,
			completedAt: undefined,
		};
		turns.push(current);
	}
	if (typeof payload.response_text === "string") current.response = payload.response_text;
	if (typeof payload.finish_reason === "string") current.finishReason = payload.finish_reason;
	if (!current.completedAt) current.completedAt = new Date().toISOString();

	const sessionId = safeComponent(payload.session_id ?? "unknown");
	const outputDir = join(repo, "sync", "sessions", sessionId, "turns");
	const changed = [];
	const archivableTurns = turns.filter((turn) => turn.turnId === currentTurnId || turn.finishReason !== undefined);
	for (const turn of archivableTurns) {
		const prompt = redactText(turn.prompt);
		const response = redactText(turn.response);
		const archived = {
			schema_version: 1,
			source: "kimi-code-stop-hook",
			session_id: sessionId,
			turn_id: turn.turnId,
			completed_at: turn.completedAt ?? null,
			finish_reason: turn.finishReason ?? null,
			redactions: prompt.count + response.count,
			prompt: prompt.text,
			response: response.text,
		};
		const base = join(outputDir, turnFileBase(turn.turnId));
		for (const [path, content] of [
			[`${base}.json`, `${JSON.stringify(archived, null, 2)}\n`],
			[`${base}.md`, renderMarkdown(archived)],
		]) {
			if (writeIfChanged(path, content)) changed.push(path);
		}
	}
	return { currentTurnId, changed };
}

function git(repo, args, options = {}) {
	const result = spawnSync("git", args, {
		cwd: repo,
		encoding: "utf8",
		env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
		timeout: 120_000,
		maxBuffer: 16 * 1024 * 1024,
		...options,
	});
	if (result.error) throw result.error;
	if (result.status !== 0) {
		throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim() || result.stdout.trim()}`);
	}
	return result.stdout.trim();
}

function changedPaths(repo) {
	const paths = new Set();
	for (const args of [
		["diff", "--name-only", "-z", "HEAD"],
		["ls-files", "--others", "--exclude-standard", "-z"],
	]) {
		for (const path of git(repo, args).split("\0")) {
			if (path) paths.add(path);
		}
	}
	return [...paths].sort();
}

function commitAndPush(repo, currentTurnId) {
	const paths = changedPaths(repo);
	if (paths.length === 0) return null;
	git(repo, ["add", "--", ...paths]);
	const staged = spawnSync("git", ["diff", "--cached", "--quiet"], { cwd: repo });
	if (staged.status === 0) return null;
	if (staged.status !== 1) throw new Error(`git diff --cached --quiet failed: ${staged.stderr}`);
	git(repo, ["commit", "-m", `chore(sync): turn ${currentTurnId}`]);
	const branch = git(repo, ["symbolic-ref", "--short", "HEAD"]);
	const remote = process.env.TURN_SYNC_REMOTE || "origin";
	git(repo, ["push", remote, branch]);
	return git(repo, ["rev-parse", "--short", "HEAD"]);
}

function acquireLock(repo) {
	const digest = createHash("sha256").update(repo).digest("hex").slice(0, 16);
	const path = join(tmpdir(), `kimi-turn-sync-${digest}.lock`);
	try {
		mkdirSync(path);
		return path;
	} catch (error) {
		if (error.code !== "EEXIST") throw error;
		const age = Date.now() - statSync(path).mtimeMs;
		if (age < 10 * 60 * 1000) throw new Error("Another turn sync is still running");
		rmSync(path, { recursive: true, force: true });
		mkdirSync(path);
		return path;
	}
}

async function readPayload() {
	let input = "";
	for await (const chunk of process.stdin) input += chunk;
	const payload = JSON.parse(input);
	if (payload.hook_event_name !== "Stop") {
		throw new Error(`Expected a Stop hook payload, received ${payload.hook_event_name ?? "unknown"}`);
	}
	return payload;
}

async function main() {
	const payload = await readPayload();
	const scriptDir = dirname(fileURLToPath(import.meta.url));
	const requestedRepo = process.env.TURN_SYNC_REPO || resolve(scriptDir, "..");
	const repo = git(requestedRepo, ["rev-parse", "--show-toplevel"]);
	const lock = acquireLock(repo);
	try {
		const { currentTurnId } = archiveTurns(repo, payload);
		const commit = commitAndPush(repo, currentTurnId);
		console.error(`[turn-sync] turn ${currentTurnId}: ${commit ? `pushed ${commit}` : "no changes"}`);
	} finally {
		rmSync(lock, { recursive: true, force: true });
	}
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
	main().catch((error) => {
		console.error(`[turn-sync] ${error.message}`);
		process.exitCode = 1;
	});
}
