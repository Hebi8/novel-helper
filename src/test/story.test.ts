import * as assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
	leadsOut,
	MARKER_FILE,
	namesLanguageOf,
	parseMarker,
	SCAN_EXCLUDE,
	serializeMarker,
	setMarkerTitle,
	storiesFromMarkers,
} from '../core/story';

describe('leadsOut', () => {
	test('a step up anywhere in the path', () => {
		for (const path of ['..', '../x', '大纲/../../escaped-book.md', 'a/b/..', 'a\\..\\b', '正文/../../x/第1章.md']) {
			assert.equal(leadsOut(path), true, path);
		}
		for (const path of ['', '正文/第1章.md', '正文/第1章…….md', '..书/第1.5稿.md', '~草稿/a.md', '.novel-helper/project.json']) {
			assert.equal(leadsOut(path), false, path);
		}
	});
});

describe('marker file', () => {
	const marker = {
		version: 1,
		language: 'zh' as const,
		folders: { chapters: '正文', outlines: '大纲', summaries: '摘要', lore: ['设定', '人物', '资料'] },
		book: '全书',
	};

	test('written and read back', () => {
		const text = serializeMarker(marker);
		assert.deepEqual(parseMarker(text), marker);
		assert.ok(text.endsWith('}\n'));
		assert.deepEqual(Object.keys(JSON.parse(text)), ['version', 'language', 'folders', 'book'], 'nothing else is stored');
	});

	test('a version number is what makes it a marker', () => {
		assert.deepEqual(parseMarker('{"version": 1}'), { version: 1 });
		assert.deepEqual(parseMarker('{"version": 3, "language": "zh", "layout": {"x": 1}}'), { version: 3, language: 'zh' }, 'a later format still counts');
		for (const text of ['', 'not json', '[]', 'null', '"1"', '{}', '{"version": "1"}', '{"version": 0}', '{"version": 1.5}', '{"language": "zh"}']) {
			assert.equal(parseMarker(text), undefined, text);
		}
	});

	test('fields of the wrong type are dropped', () => {
		assert.deepEqual(parseMarker('{"version": 1, "language": "fr", "folders": {"chapters": 3, "outlines": "大纲", "lore": ["设定", 7]}, "book": []}'), {
			version: 1,
			folders: { chapters: undefined, outlines: '大纲', summaries: undefined, lore: ['设定'] },
		});
		assert.deepEqual(parseMarker('{"version": 1, "folders": ["正文"]}'), { version: 1 });
		assert.deepEqual(parseMarker('{"version": 1, "title": "   "}'), { version: 1 });
		assert.deepEqual(parseMarker('{"version": 1, "title": 42}'), { version: 1 });
		assert.deepEqual(parseMarker('{"version": 1, "title": " 雾港纪事 "}'), { version: 1, title: '雾港纪事' });
	});

	test('setMarkerTitle inserts and updates title while keeping every other byte untouched', () => {
		const original = [
			'{',
			'  "version": 1,',
			'  "language": "zh",',
			'  "folders": {',
			'    "chapters": "正文",',
			'    "outlines": "大纲",',
			'    "summaries": "摘要",',
			'    "lore": ["设定", "人物"]',
			'  },',
			'  "custom": {"keep": [1, "a\\"b"]},',
			'  "book": "全书"',
			'}',
			'',
		].join('\n');
		const added = setMarkerTitle(original, '雾港纪事')!;
		assert.equal(parseMarker(added)?.title, '雾港纪事');
		assert.equal(added.replace(',\n  "title": "雾港纪事"', ''), original);

		const updated = setMarkerTitle(added, '北角灯塔')!;
		assert.equal(parseMarker(updated)?.title, '北角灯塔');
		assert.equal(updated.replace(',\n  "title": "北角灯塔"', ''), original);

		const crlf = original.replaceAll('\n', '\r\n');
		const crlfAdded = setMarkerTitle(crlf, '海雾')!;
		assert.ok(!/(?<!\r)\n/.test(crlfAdded));
		assert.equal(crlfAdded.replace(',\r\n  "title": "海雾"', ''), crlf);

		assert.equal(setMarkerTitle('{invalid', '雾港'), undefined);
	});
});

describe('storiesFromMarkers', () => {
	test('the folders the markers are in, in natural order, without the current one', () => {
		const markers = [`书/第10部/${MARKER_FILE}`, `书/第2部/${MARKER_FILE}`, MARKER_FILE, `草稿/${MARKER_FILE}`];
		assert.deepEqual(storiesFromMarkers(markers), ['', '书/第2部', '书/第10部', '草稿']);
		assert.deepEqual(storiesFromMarkers(markers, '书/第2部'), ['', '书/第10部', '草稿']);
		assert.deepEqual(storiesFromMarkers(markers, ''), ['书/第2部', '书/第10部', '草稿']);
		assert.deepEqual(storiesFromMarkers([]), []);
	});

	test('not too deep, not inside dependencies, build output or hidden folders, and only real marker paths', () => {
		assert.deepEqual(
			storiesFromMarkers([
				`a/b/c/d/${MARKER_FILE}`,
				`a/b/c/d/e/${MARKER_FILE}`,
				`node_modules/pkg/${MARKER_FILE}`,
				`书/node_modules/x/${MARKER_FILE}`,
				`.git/x/${MARKER_FILE}`,
				`.trash/旧稿/${MARKER_FILE}`,
				`dist/书/${MARKER_FILE}`,
				'书/project.json',
				`书/x${MARKER_FILE}`,
				'书/.novel-helper/project.json.bak',
			]),
			['a/b/c/d'],
		);
	});
});

describe('what the search for markers excludes', () => {
	test('big dependency and build folders are excluded by the search itself', () => {
		for (const folder of ['node_modules', '.git', 'build', 'dist', 'out', 'target', 'vendor']) {
			assert.ok(SCAN_EXCLUDE.includes(folder), folder);
		}
	});
});

describe('namesLanguageOf', () => {
	test('by script', () => {
		assert.deepEqual(['正文', 'chapters', 'Volume 1', '第1章', ''].map(namesLanguageOf), ['zh', 'en', 'en', 'zh', 'en']);
	});
});
