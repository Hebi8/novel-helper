import type { ProviderId } from '../llm/providers';

export type LineHeightLevel = 'tight' | 'normal' | 'loose';
export type ParagraphSpacingLevel = 'none' | 'half' | 'full';
export type ThemeSetting = 'system' | 'light' | 'dark';
export type AssistantApiProvider = 'follow' | ProviderId;

export const defaults = {
	'editor.fontFamily': 'PingFang SC',
	'editor.fontSize': 17,
	'editor.lineHeight': 'normal' as LineHeightLevel,
	'editor.paragraphSpacing': 'half' as ParagraphSpacingLevel,
	'editor.firstLineIndent': true,
	'editor.lineWidth': 36,
	'editor.headingFontSize': 22,
	'editor.headingCenter': false,
	'editor.focusParagraph': false,
	'editor.autoPair': true,
	'editor.centerLine': false,
	'editor.dailyWordGoal': 0,
	'editor.dayStartHour': 0,
	'appearance.theme': 'system' as ThemeSetting,
	enabled: true,
	trigger: 'auto',
	debounceMs: 750,
	maxSuggestionChars: 100,
	provider: 'anthropic',
	'anthropic.model': 'claude-haiku-5-5',
	'openai.model': 'gpt-6-luna',
	'deepseek.model': 'deepseek-flash',
	'gemini.model': 'gemini-3.5-flash-lite',
	'openaiCompatible.baseUrl': 'http://localhost:11434/v1',
	'openaiCompatible.model': '',
	extraRequestBody: {},
	'usage.prices': {},
	'usage.dailyLimitUsd': 0,
	'assistant.agent': 'agy',
	'assistant.agyCustomizations': false,
	'assistant.command': '',
	'assistant.args': [] as string[],
	'assistant.apiProvider': 'gemini' as AssistantApiProvider,
	'assistant.apiModel': '',
	'assistant.snapshots.keep': 50,
	'snapshots.intervalMinutes': 10,
	'snapshots.keep': 100,
	'files.lore': ['{设定,人物,角色,资料,世界观,lore,characters,worldbuilding}/**/*.{md,txt}'],
	'files.chapters': ['{正文,章节,chapters,manuscript}/**/*.{md,txt}'],
	'files.outlines': ['{大纲,细纲,outline,outlines}/**/*.{md,txt}'],
	'files.summaries': ['{摘要,summary,summaries}/**/*.{md,txt}'],
	'files.bookNames': ['全书', '总纲', 'book'],
	'context.beforeChars': 6000,
	'context.afterChars': 200,
	'context.alwaysChars': 1500,
	'context.matchedChars': 2500,
	'context.entryChars': 500,
	'context.bookOutlineChars': 1000,
	'context.levelOutlineChars': 800,
	'context.outlineChars': 800,
	'context.nextNodeChars': 300,
	'position.updateChars': 1000,
	'context.previousChapters': 3,
	'context.previousChapterChars': 400,
};
export type Settings = typeof defaults;
export type SettingKey = keyof Settings;

/** Settings that affect ghost-text continuations, outline positioning, prompt context or usage limits. */
export const COMPLETION_SETTING_KEYS: readonly SettingKey[] = [
	'enabled',
	'trigger',
	'debounceMs',
	'maxSuggestionChars',
	'provider',
	'anthropic.model',
	'openai.model',
	'deepseek.model',
	'gemini.model',
	'openaiCompatible.baseUrl',
	'openaiCompatible.model',
	'extraRequestBody',
	'usage.prices',
	'usage.dailyLimitUsd',
	'files.lore',
	'files.chapters',
	'files.outlines',
	'files.summaries',
	'files.bookNames',
	'context.beforeChars',
	'context.afterChars',
	'context.alwaysChars',
	'context.matchedChars',
	'context.entryChars',
	'context.bookOutlineChars',
	'context.levelOutlineChars',
	'context.outlineChars',
	'context.nextNodeChars',
	'position.updateChars',
	'context.previousChapters',
	'context.previousChapterChars',
];

const COMPLETION_SETTING_KEY_SET = new Set<SettingKey>(COMPLETION_SETTING_KEYS);

export function isCompletionSettingKey(key: SettingKey): boolean {
	return COMPLETION_SETTING_KEY_SET.has(key);
}

export function completionSettingsKey(settings: Settings): string {
	return JSON.stringify(COMPLETION_SETTING_KEYS.map((key) => settings[key]));
}

export function assistantSettingsKey(settings: Settings): string {
	return JSON.stringify([
		settings['assistant.agent'],
		settings['assistant.agyCustomizations'],
		settings['assistant.command'],
		settings['assistant.args'],
		settings['assistant.apiProvider'],
		settings['assistant.apiModel'],
		settings.provider,
		settings['gemini.model'],
		settings['anthropic.model'],
		settings['openai.model'],
		settings['deepseek.model'],
		settings['openaiCompatible.model'],
		settings['openaiCompatible.baseUrl'],
	]);
}
