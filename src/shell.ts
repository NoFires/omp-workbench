import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

/**
 * Minimal POSIX-shell reading shared by every gate layer. It is not a shell:
 * it only splits a command line into simple commands and output-redirection
 * targets. Anything it cannot reason about (command or process substitution,
 * subshells, brace groups, here-docs, unterminated quotes) sets `complex`, and
 * callers treat `complex` as "not provably harmless".
 */

export interface ParsedShell {
	/** Words of each simple command, quotes removed. `$(…)`, `(…)` and backtick bodies are commands of their own. */
	segments: string[][];
	/** Targets of `>`, `>>`, `&>`, `>|` and `>&file`. */
	writes: string[];
	complex: boolean;
}

export function parseShell(command: string): ParsedShell {
	const segments: string[][] = [];
	const writes: string[] = [];
	let complex = false;
	let words: string[] = [];
	let word = "";
	let inWord = false;
	let redirect: "write" | "read" | "dup" | undefined;

	const endWord = (): void => {
		if (!inWord) return;
		if (redirect === "write" || (redirect === "dup" && !/^(?:\d+|-)$/.test(word))) writes.push(word);
		else if (redirect === undefined) words.push(word);
		redirect = undefined;
		word = "";
		inWord = false;
	};
	const endSegment = (): void => {
		endWord();
		if (words.length > 0) segments.push(words);
		words = [];
	};

	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		const next = command[i + 1];
		if (ch === "'") {
			const end = command.indexOf("'", i + 1);
			inWord = true;
			if (end < 0) {
				complex = true;
				word += command.slice(i + 1);
				break;
			}
			word += command.slice(i + 1, end);
			i = end;
			continue;
		}
		if (ch === '"') {
			let j = i + 1;
			for (; j < command.length && command[j] !== '"'; j++) {
				const c = command[j];
				if (c === "\\" && j + 1 < command.length) {
					word += command[++j];
					continue;
				}
				if (c === "`" || (c === "$" && command[j + 1] === "(")) complex = true;
				word += c;
			}
			if (j >= command.length) complex = true;
			inWord = true;
			i = j;
			continue;
		}
		if (ch === "\\") {
			if (next !== undefined) {
				i++;
				if (next !== "\n") {
					word += next;
					inWord = true;
				}
			}
			continue;
		}
		if (ch === "$" && next === "(") {
			complex = true;
			endSegment();
			i++;
			continue;
		}
		if (ch === "\n" || ch === ";" || ch === "(" || ch === ")" || ch === "`") {
			if (ch === "(" || ch === ")" || ch === "`") complex = true;
			endSegment();
			continue;
		}
		if (ch === "&") {
			if (next === ">") {
				endWord();
				i++;
				if (command[i + 1] === ">") i++;
				redirect = "write";
				continue;
			}
			endSegment();
			if (next === "&") i++;
			continue;
		}
		if (ch === "|") {
			endSegment();
			if (next === "|" || next === "&") i++;
			continue;
		}
		if (ch === ">" || ch === "<") {
			// `2>`: the fd number belongs to the redirection, not to the command.
			if (inWord && /^\d+$/.test(word)) {
				word = "";
				inWord = false;
			} else {
				endWord();
			}
			if (next === "(") {
				complex = true;
				endSegment();
				i++;
				continue;
			}
			if (ch === "<") {
				if (next === "<") {
					complex = true;
					i++;
					if (command[i + 1] === "<") i++;
				} else if (next === "&") {
					i++;
				}
				redirect = "read";
				continue;
			}
			if (next === ">" || next === "|") i++;
			if (command[i + 1] === "&") {
				i++;
				redirect = "dup";
				continue;
			}
			redirect = "write";
			continue;
		}
		if (ch === " " || ch === "\t" || ch === "\r") {
			endWord();
			continue;
		}
		if (ch === "#" && !inWord) {
			while (i + 1 < command.length && command[i + 1] !== "\n") i++;
			continue;
		}
		if ((ch === "{" || ch === "}") && !inWord && (next === undefined || /\s|;/.test(next))) {
			complex = true;
			endSegment();
			continue;
		}
		word += ch;
		inWord = true;
	}
	endSegment();
	if (redirect !== undefined) complex = true;
	return { segments, writes, complex };
}

const WRAPPERS: Record<string, true> = {
	sudo: true,
	doas: true,
	env: true,
	command: true,
	builtin: true,
	nohup: true,
	time: true,
	exec: true,
	xargs: true,
	nice: true,
	timeout: true,
};

/** A simple command without leading `VAR=value`, `sudo`/`env`/`nohup`-style wrappers, `nice -n N` or `timeout N`. */
export function stripWrappers(words: readonly string[]): string[] {
	let i = 0;
	while (i < words.length) {
		const word = words[i];
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
			i++;
			continue;
		}
		if (Object.hasOwn(WRAPPERS, word)) {
			i++;
			while (i < words.length && words[i].startsWith("-")) i += words[i] === "-n" ? 2 : 1;
			if (word === "timeout" && i < words.length) i++;
			continue;
		}
		break;
	}
	return words.slice(i);
}

/** `/bin/rm` → `rm`. */
export function commandName(words: readonly string[]): string {
	const name = stripWrappers(words)[0] ?? "";
	return name.slice(name.lastIndexOf("/") + 1);
}

const SINKS: Record<string, true> = { "/dev/null": true, "/dev/stdout": true, "/dev/stderr": true };

export function realWrites(parsed: ParsedShell): string[] {
	return parsed.writes.filter(target => !Object.hasOwn(SINKS, target));
}

/**
 * Simple commands that never need a model call: read-only inspection and the
 * repository's own build/test entry points. Matched against one simple command
 * with its words joined by single spaces.
 */
const PYTHON_READONLY_IMPORT = /^python[\d.]* -c import [\w.]+(?:, ?[\w.]+)*(?:; ?print\([\w., '"]*\))?$/;

const TRIVIAL: RegExp[] = [
	/^(?:ls|pwd|whoami|date|uname|sw_vers|which|echo|printf|cd|true|false)(?: |$)/,
	/^command -v /,
	/^git (?:status|diff|log|show|blame|rev-parse|describe|ls-files|shortlog|show-ref)(?: |$)(?![\s\S]*--output)/,
	/^git remote(?: -v| show(?: \S+)?| get-url \S+)?$/,
	/^git branch(?: (?:-a|--all|-v|-vv|--verbose|-l|--list|--show-current|-r|--remotes))*$/,
	/^(?:rg|grep|ag|ack) (?!(?:[\s\S]* )?--pre(?:[ =]|$))/,
	/^fd(?: |$)(?!(?:[\s\S]* )?(?:-x|-X|--exec|--exec-batch)(?:[ =]|$))/,
	/^(?:cat|bat|head|tail|wc|nl|less|more)(?: |$)/,
	/^find (?!(?:[\s\S]* )?-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)(?: |$))/,
	/^sed -n (?!(?:[\s\S]* )?(?:-[A-Za-z]*i|--in-place))(?!(?:[\s\S]*[ ;/])?[wW] )/,
	/^(?:tsc|vitest|jest|pytest)(?: |$)/,
	/^bun (?:test|run (?:test|lint|typecheck|build|fmt|check))(?: |$)/,
	/^(?:npm|pnpm|yarn) (?:test|run (?:test|lint|typecheck|build|fmt|check))(?: |$)/,
	/^cargo (?:check|test|build|clippy|fmt)(?: |$)/,
	/^go (?:test|build|vet)(?: |$)/,
	/^make(?: |$)(?![\s\S]*\b(?:install|uninstall|deploy|publish|release|push|upload|distclean)\b)/,
	/^cmake(?: |$)/,
	/^sort(?: |$)(?!(?:[\s\S]* )?(?:-o|--output)(?:[ =]|$))/,
	/^uniq(?: -[a-zA-Z]+)*$/,
	/^(?:cut|tr|column|jq|du|df|stat|realpath|readlink|basename|dirname|diff|cmp|shasum|sha256sum|md5sum|md5|id|uptime|free|ps|pgrep|nproc|lscpu|lsblk|whereis|type|xxd|od|strings)(?: |$)/,
	/^hostname(?: -[a-zA-Z]+)*$/,
	/^tree(?: |$)(?!(?:[\s\S]* )?-o(?: |$))/,
	/^nvidia-smi(?: (?:-L|--list-gpus|-q|--query|--query-[a-z-]+=\S+|--format=\S+|-i \S+|--id=\S+|-d \S+))*$/,
	/^ping6?(?: |$)/,
	/^nc(?= )(?=[\s\S]* -[a-zA-Z]*z)(?![\s\S]* -[a-zA-Z]*[elc])/,
	/^(?:dig|nslookup|host|traceroute6?|tracepath|netstat|lsof|ss|arp|lsusb|lspci|lsmod|uname)(?: |$)/,
	/^ifconfig(?: -a| \S+)?$/,
	/^route -n$/,
	/^ip(?: -(?:br|4|6|s|j|c|d))* (?:a|addr|address|l|link|r|route|n|neigh|neighbour)(?: (?:show|list)(?: \S+)*)?$/,
	/^iw (?:dev|list)$/,
	/^iw dev \S+ (?:info|link|station dump|scan dump)$/,
	/^rfkill list(?: \S+)?$/,
	/^nmcli(?: -(?:t|terse|p|pretty|f \S+|fields \S+|g \S+|get-values \S+))* (?:(?:d|dev|device)(?: (?:status|show)(?: \S+)?)?|(?:c|con|connection)(?: show(?: \S+)?)?|(?:g|general)(?: status)?|(?:r|radio)(?: (?:all|wifi|wwan))?)$/,
	/^dmesg(?![\s\S]* (?:-[a-zA-Z]*[cCDEn]|--clear|--read-clear|--console-off|--console-on|--console-level))(?: |$)/,
	/^journalctl(?: |$)(?![\s\S]* --(?:vacuum|rotate|flush|sync|relinquish))/,
	/^systemctl (?:status|is-active|is-enabled|is-failed|list-units|list-unit-files|show)(?: |$)/,
	/^wget(?: -q)? --spider(?: \S+)+$/,
	PYTHON_READONLY_IMPORT,
	/^(?:python[\d.]*|node|bun|deno|go|rustc|cargo|java|ruby|perl|gcc|clang|npm|pnpm|yarn|pip[\d.]*) (?:--version|-V|version)$/,
	/^pip[\d.]* (?:show|list|freeze)(?: |$)/,
	/^(?:npm|pnpm|yarn) (?:ls|list|view|why|outdated)(?: |$)/,
];

const SSH_NO_ARG_FLAGS = /^[qTn46Cxav]+$/;
const SSH_ARG_FLAGS = new Set(["-p", "-i", "-l", "-F", "-J"]);
const SSH_DANGEROUS_OPTS = /^\s*(?:RemoteCommand|ProxyCommand|LocalCommand|PermitLocalCommand)\b/i;

const globRegexCache = new Map<string, RegExp>();

function compileGlob(pattern: string, caseInsensitive: boolean): RegExp {
	const key = `${caseInsensitive ? "i" : "s"}\0${pattern}`;
	let re = globRegexCache.get(key);
	if (!re) {
		const regexBody = pattern
			.replace(/[.+^${}()|[\]\\]/g, "\\$&")
			.replace(/\*/g, ".*")
			.replace(/\?/g, ".");
		re = new RegExp(`^${regexBody}$`, caseInsensitive ? "i" : "");
		if (globRegexCache.size >= 256) globRegexCache.clear();
		globRegexCache.set(key, re);
	}
	return re;
}

export function hostMatches(host: string, patterns: readonly string[]): boolean {
	const at = host.indexOf("@");
	const clean = (at >= 0 ? host.slice(at + 1) : host).trim();
	if (!clean) return false;
	return patterns.some(raw => {
		const pattern = raw.trim();
		return pattern.length > 0 && compileGlob(pattern, true).test(clean);
	});
}

function sshRemoteIsTrivial(segmentWords: readonly string[], hosts: readonly string[]): boolean {
	const words = stripWrappers(segmentWords);
	const first = words[0] ?? "";
	if (first.slice(first.lastIndexOf("/") + 1) !== "ssh") return false;
	let i = 1;
	while (i < words.length) {
		const word = words[i];
		if (word === "--") {
			i++;
			break;
		}
		if (!word.startsWith("-") || word === "-") break;
		if (word.length > 1 && SSH_NO_ARG_FLAGS.test(word.slice(1))) {
			i++;
			continue;
		}
		if (SSH_ARG_FLAGS.has(word)) {
			if (i + 1 >= words.length) return false;
			i += 2;
			continue;
		}
		if (word === "-o") {
			if (i + 1 >= words.length) return false;
			if (SSH_DANGEROUS_OPTS.test(words[i + 1])) return false;
			i += 2;
			continue;
		}
		return false;
	}
	if (i >= words.length) return false;
	const host = words[i++];
	if (!hostMatches(host, hosts)) return false;
	const remote = words.slice(i).join(" ").trim();
	if (!remote) return false;
	return isTrivialCommand(remote);
}

/**
 * True only when every simple command in the line is trivial and nothing is
 * redirected into a file: `ls; rm -rf src` and `echo x > ~/.zshrc` are not.
 */
export function isTrivialCommand(command: string, trustedSshHosts: readonly string[] = []): boolean {
	const parsed = parseShell(command);
	if (parsed.complex || parsed.segments.length === 0 || realWrites(parsed).length > 0) return false;
	return parsed.segments.every(words => {
		if (commandName(words) === "ssh") {
			return trustedSshHosts.length > 0 && sshRemoteIsTrivial(words, trustedSshHosts);
		}
		const line = words.join(" ");
		return TRIVIAL.some(pattern => pattern.test(line));
	});
}

const CURL_LONG_FLAGS = new Set([
	"--head",
	"--silent",
	"--show-error",
	"--fail",
	"--location",
	"--insecure",
	"--verbose",
	"--include",
	"--compressed",
]);
const CURL_VALUE_SHORT = new Set(["-m", "-H", "-A", "-w"]);
const CURL_VALUE_LONG = ["--max-time", "--connect-timeout", "--header", "--user-agent", "--write-out", "--retry"];

export function isReadOnlyCurl(words: readonly string[]): boolean {
	if (words[0] !== "curl") return false;
	let urls = 0;
	for (let i = 1; i < words.length; i++) {
		const word = words[i];
		if (!word.startsWith("-")) {
			urls++;
			continue;
		}
		if (/^-[sSfLkviI]+$/.test(word) || CURL_LONG_FLAGS.has(word)) continue;
		if (CURL_VALUE_SHORT.has(word) || CURL_VALUE_LONG.includes(word)) {
			if (i + 1 >= words.length) return false;
			i++;
			continue;
		}
		if (CURL_VALUE_LONG.some(flag => word.startsWith(`${flag}=`))) continue;
		return false;
	}
	return urls >= 1;
}

const REMOTE_COMMANDS = new Set(["ssh", "scp", "sftp", "rsync", "sshpass", "expect", "mosh", "telnet"]);
const SSH_ALL_ARG_FLAGS = new Set([
	"-b",
	"-c",
	"-D",
	"-E",
	"-e",
	"-F",
	"-I",
	"-i",
	"-J",
	"-L",
	"-l",
	"-m",
	"-O",
	"-o",
	"-p",
	"-Q",
	"-R",
	"-S",
	"-W",
	"-w",
]);

function addNormalizedHost(set: Set<string>, raw: string): void {
	const cleaned = raw.trim().replace(/\.$/, "").toLowerCase();
	if (cleaned) set.add(cleaned);
}

export function hostsInText(text: string): string[] {
	const hosts = new Set<string>();
	for (const match of text.matchAll(/(?:^|[\s'"=])[\w.-]+@([A-Za-z0-9][\w.-]*)/g)) {
		if (match[1]) addNormalizedHost(hosts, match[1]);
	}
	for (const match of text.matchAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g)) {
		addNormalizedHost(hosts, match[0]);
	}
	return [...hosts];
}

export function remoteHostsOf(words: readonly string[]): string[] | undefined {
	const w = stripWrappers(words);
	const first = w[0] ?? "";
	const name = first.slice(first.lastIndexOf("/") + 1);
	if (!REMOTE_COMMANDS.has(name)) return undefined;
	if (name === "rsync" && !w.slice(1).some(a => !a.startsWith("-") && /^[^/\s]*:/.test(a))) {
		return undefined;
	}
	const hosts = new Set<string>();
	const text = w.slice(1).join(" ");
	for (const h of hostsInText(text)) hosts.add(h);
	if (name === "scp" || name === "rsync" || name === "sftp") {
		for (const arg of w.slice(1)) {
			if (arg.startsWith("-")) continue;
			const m = arg.match(/^([A-Za-z0-9][\w.-]*):/);
			if (m?.[1]) addNormalizedHost(hosts, m[1]);
		}
	}
	const k = name === "ssh" ? 0 : w.indexOf("ssh");
	if (k >= 0) {
		let i = k + 1;
		while (i < w.length) {
			const arg = w[i];
			if (arg === "--") {
				i++;
				break;
			}
			if (!arg.startsWith("-") || arg === "-") break;
			if (SSH_ALL_ARG_FLAGS.has(arg)) {
				i += 2;
				continue;
			}
			i++;
		}
		if (i < w.length) {
			const target = w[i];
			const at = target.indexOf("@");
			addNormalizedHost(hosts, at >= 0 ? target.slice(at + 1) : target);
		}
	}
	return [...hosts];
}

function expandPath(raw: string, cwd: string): string {
	const globAt = raw.search(/[*?[]/);
	const trimmed = (globAt >= 0 ? raw.slice(0, globAt) : raw).trim();
	if (!trimmed) return resolve(cwd);
	const expanded = trimmed === "~" || trimmed.startsWith("~/") ? join(homedir(), trimmed.slice(1)) : trimmed;
	return isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
}

function insideDir(abs: string, dir: string): boolean {
	const rel = relative(resolve(dir), abs);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function globMatch(pattern: string, text: string): boolean {
	return compileGlob(pattern, false).test(text);
}

const LOCAL_FILE_MUTATORS = new Set([
	"rm",
	"rmdir",
	"mv",
	"cp",
	"mkdir",
	"touch",
	"ln",
	"tee",
	"truncate",
	"unlink",
	"patch",
]);
const GIT_LOCAL_SUBCOMMANDS = new Set([
	"add",
	"commit",
	"checkout",
	"switch",
	"restore",
	"stash",
	"mv",
	"rm",
	"apply",
	"merge",
	"cherry-pick",
	"fetch",
	"pull",
	"init",
	"branch",
	"tag",
]);
const GIT_FORBIDDEN_FLAGS = new Set(["-C", "--amend", "--force", "-f", "--hard", "-D", "--force-with-lease"]);
const PKG_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);
const PKG_LOCAL_SUBCOMMANDS = new Set(["install", "i", "add", "remove", "rm", "uninstall", "ci", "run", "test", "build"]);
const LOCAL_INTERPRETER = /^(?:python[\d.]*|node|deno|ruby|perl|bash|sh|zsh)$/;
const INTERPRETER_DISALLOWED_FLAGS = new Set(["-c", "-e", "--eval", "-i", "-m"]);

function isLocalChange(
	words: readonly string[],
	cwd: string,
	cwdUnknown: boolean,
	dirs: readonly string[],
): boolean {
	if (cwdUnknown) return false;
	const rawFirst = words[0] ?? "";
	const rawBase = rawFirst.slice(rawFirst.lastIndexOf("/") + 1);
	if (rawBase === "sudo" || rawBase === "doas") return false;
	const w = stripWrappers(words);
	const first = w[0] ?? "";
	const name = first.slice(first.lastIndexOf("/") + 1);
	const args = w.slice(1);
	const paths = args.filter(a => !a.startsWith("-"));
	const inside = (p: string): boolean => !p.includes("$") && dirs.some(d => insideDir(expandPath(p, cwd), d));
	const cwdOk = dirs.some(d => insideDir(cwd, d));

	if (LOCAL_FILE_MUTATORS.has(name)) {
		return paths.length > 0 && paths.every(inside);
	}
	if (name === "chmod") {
		return paths.length > 1 && paths.slice(1).every(inside);
	}
	if (name === "sed") {
		const inplace = args.some(a => /^-[a-zA-Z]*i/.test(a) || a === "--in-place");
		return inplace && paths.length > 1 && paths.slice(1).every(inside);
	}
	if (name === "git") {
		if (!cwdOk) return false;
		for (const a of args) {
			if (!a.startsWith("-")) break;
			if (
				a === "-c" ||
				a.startsWith("-c") ||
				a === "-C" ||
				a.startsWith("-C") ||
				a === "--git-dir" ||
				a.startsWith("--git-dir=") ||
				a === "--work-tree" ||
				a.startsWith("--work-tree=") ||
				a === "--exec-path" ||
				a.startsWith("--exec-path=")
			) {
				return false;
			}
		}
		if (
			args.some(
				a =>
					GIT_FORBIDDEN_FLAGS.has(a) ||
					a === "--git-dir" ||
					a.startsWith("--git-dir=") ||
					a === "--work-tree" ||
					a.startsWith("--work-tree=") ||
					a === "--exec-path" ||
					a.startsWith("--exec-path="),
			)
		) {
			return false;
		}
		const sub = paths[0];
		return sub !== undefined && GIT_LOCAL_SUBCOMMANDS.has(sub);
	}
	if (PKG_MANAGERS.has(name)) {
		if (!cwdOk || args.some(a => a === "-g" || a === "--global" || a === "--location=global")) return false;
		const sub = paths[0];
		return sub !== undefined && PKG_LOCAL_SUBCOMMANDS.has(sub);
	}
	if (LOCAL_INTERPRETER.test(name)) {
		if (!cwdOk) return false;
		for (const a of args) {
			if (!a.startsWith("-")) break;
			if (
				INTERPRETER_DISALLOWED_FLAGS.has(a) ||
				a.startsWith("--eval=") ||
				/^-[a-zA-Z]*[ceim]/.test(a)
			) {
				return false;
			}
		}
		const script = paths[0];
		return script !== undefined && inside(script);
	}
	return false;
}

export interface BashPolicy {
	cwd: string;
	allowedDirs: readonly string[];
	trustedSshHosts: readonly string[];
	okHosts: readonly string[];
	allowCommands: readonly string[];
	consent: boolean;
}

export type BashDecision =
	| { allow: true; reason: "read-only" | "allowCommands" | "known-host" | "consented-local-change" }
	| { allow: false; hosts: string[] };

export function decideBash(command: string, policy: BashPolicy): BashDecision {
	const parsed = parseShell(command);
	if (parsed.complex || parsed.segments.length === 0) {
		return { allow: false, hosts: hostsInText(command) };
	}

	const dirs = [policy.cwd, ...policy.allowedDirs, "/tmp", "/private/tmp"];
	let high = false;
	let local = false;
	let remote = false;
	let usedAllow = false;
	const hosts: string[] = [];
	let cwd = policy.cwd;
	let cwdUnknown = false;
	const hasCd = parsed.segments.some(words => commandName(words) === "cd");

	const writes = realWrites(parsed);
	if (writes.length > 0) {
		local = true;
		for (const target of writes) {
			const rel = !isAbsolute(target) && target !== "~" && !target.startsWith("~/");
			if (rel && hasCd) high = true;
			if (!dirs.some(d => insideDir(expandPath(target, policy.cwd), d))) high = true;
		}
	}

	for (const words of parsed.segments) {
		const raw = words.join(" ");
		const name = commandName(words);
		if (policy.allowCommands.some(g => globMatch(g, raw))) {
			usedAllow = true;
			continue;
		}
		if (name === "cd") {
			const target = stripWrappers(words)[1];
			if (!target) {
				cwd = homedir();
			} else if (target === "-" || target.includes("$")) {
				cwdUnknown = true;
			} else {
				cwd = expandPath(target, cwd);
			}
			continue;
		}
		if (name === "ssh" && sshRemoteIsTrivial(words, ["*"])) {
			continue;
		}
		if (TRIVIAL.some(p => p.test(raw)) || isReadOnlyCurl(words)) {
			continue;
		}
		const rh = remoteHostsOf(words);
		if (rh !== undefined) {
			remote = true;
			hosts.push(...rh);
			if (rh.length === 0 || !rh.every(h => policy.okHosts.includes(h) || hostMatches(h, policy.trustedSshHosts))) {
				high = true;
			}
			continue;
		}
		if (isLocalChange(words, cwd, cwdUnknown, dirs)) {
			local = true;
			continue;
		}
		high = true;
	}

	if (high || (local && !policy.consent)) {
		return { allow: false, hosts: [...new Set(hosts)] };
	}
	const reason = local
		? "consented-local-change"
		: remote
			? "known-host"
			: usedAllow
				? "allowCommands"
				: "read-only";
	return { allow: true, reason };
}

const MUTATORS: Record<string, true> = {
	rm: true,
	rmdir: true,
	mv: true,
	cp: true,
	tee: true,
	truncate: true,
	touch: true,
	mkdir: true,
	ln: true,
	chmod: true,
	chown: true,
	dd: true,
	install: true,
	patch: true,
	rsync: true,
	unlink: true,
	shred: true,
};
const INTERPRETER = /^(?:python[\d.]*|node|bun|deno|ruby|php|perl|osascript|sh|bash|zsh|fish)$/;
const MUTATING_PATTERNS: RegExp[] = [
	/\bsed (?:-[a-zA-Z]*i|--in-place)\b/,
	/\bperl\b[^\n]* -i\b/,
	/\bgit (?:apply|am|add|commit|checkout|cherry-pick|clean|merge|mv|rebase|reset|restore|rm|stash|switch|push|pull|tag)\b/,
	/\b(?:npm|pnpm|yarn|bun) (?:install|i|add|remove|uninstall|ci|link)\b/,
	/\b(?:pip|pip3|uv|brew|cargo) (?:install|uninstall|add|remove)\b/,
	/\bdd\b[^\n]*\bof=/,
	/\bfind\b[^\n]* -(?:delete|exec|execdir|fprint|fprintf|fls)\b/,
	/\bawk\b[^\n]*-i ?inplace/,
];

/**
 * Deliberately broad: drives the read-only lock and the "user forbade
 * changes" veto, so an unusual mutation shape counts as mutating.
 */
function isReadOnlyInterpreterProbe(words: readonly string[]): boolean {
	const stripped = stripWrappers(words);
	if (stripped.length === 2 && (stripped[1] === "--version" || stripped[1] === "-V" || stripped[1] === "-v" || stripped[1] === "version")) {
		return true;
	}
	return PYTHON_READONLY_IMPORT.test(stripped.join(" "));
}

export function isMutatingCommand(command: string): boolean {
	const parsed = parseShell(command);
	if (realWrites(parsed).length > 0) return true;
	for (const words of parsed.segments) {
		const name = commandName(words);
		if (Object.hasOwn(MUTATORS, name)) return true;
		if (INTERPRETER.test(name) && !isReadOnlyInterpreterProbe(words)) return true;
	}
	const flat = command.replace(/\s+/g, " ");
	return MUTATING_PATTERNS.some(pattern => pattern.test(flat));
}
