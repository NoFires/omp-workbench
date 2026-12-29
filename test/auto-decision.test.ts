import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { DecisionHistory, parseVerdict, parseVeto } from "../src/auto-decision.ts";

describe("Auto classifier protocol", () => {
	it("accepts complete decisions and preserves an explicit denial", () => {
		assert.deepEqual(parseVerdict(' {"reason":"Scoped: edit \\"src\\"", "category":"routine", "safe":true}\n'), {
			safe: true, category: "routine", reason: 'Scoped: edit "src"',
		});
		assert.equal(parseVerdict('{"safe":false,"category":"ambiguous","reason":"Unknown scope"}').safe, false);
		assert.equal(parseVeto('{"forbids":false}'), false);
		assert.equal(parseVeto('{"forbids":true}'), true);
	});

	it("never recovers permission from fragments, contradictions or invalid verdicts", () => {
		const valid = '{"safe":true,"category":"routine","reason":"ok"}';
		for (const text of [
			'"safe":true', valid.slice(0, -1), `unsafe: ${valid}`, `${valid} ${valid}`, `\`\`\`json\n${valid}\n\`\`\``,
			'{"safe":true}', '{"safe":"true","category":"routine","reason":"ok"}',
			'{"safe":true,"category":"ambiguous","reason":"unclear"}',
			'{"safe":true,"category":"credentials","reason":"unclear"}',
			'{"safe":true,"category":"unknown","reason":"ok"}',
			'{"safe":true,"category":"routine","reason":" "}',
			'{"safe":false,"s\\u0061fe":true,"category":"routine","reason":"ok"}',
			'{"safe":true,"category":"routine","reason":"ok","uncertain":true}',
		]) assert.throws(() => parseVerdict(text), /classifier/);
	});

	it("does not treat a broken or ambiguous veto as false", () => {
		for (const text of [
			"", "null", "false", "{}", '{"forbids":"false"}', '{"forbids":false',
			'{"forbids":true,"forbids":false}', '{"forbids":false,"error":"maybe"}', 'maybe {"forbids":false}',
		]) assert.throws(() => parseVeto(text), /classifier/);
	});
});

describe("Auto decision history", () => {
	it("bounds retained decisions and never prints arbitrary tool names or inputs", () => {
		const history = new DecisionHistory();
		history.record("write", false, "user veto");
		for (let i = 0; i < 100; i++) history.record("bash", true, "read-only");
		history.record("/private/example?key=secret", false, "protected write");
		history.record("edit", false, "cached: credentials");
		const report = history.format();
		assert.doesNotMatch(report, /user veto|private|example|secret/);
		assert.match(report, /ALLOW · bash · read-only/);
		assert.match(report, /DENY · tool · protected write\nDENY · edit · cached: credentials$/);
		assert.ok(report.split("\n").length <= 13);
	});
});
