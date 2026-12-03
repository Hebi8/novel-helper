import { expect, test, type Page } from '@playwright/test';
import * as fs from 'node:fs';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';

const IOS_DIST_DIR = path.resolve('dist/ios-web');
const RENDERER_DIST_DIR = path.resolve('dist/renderer');

const MIME: Record<string, string> = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.css': 'text/css; charset=utf-8',
	'.svg': 'image/svg+xml',
	'.png': 'image/png',
	'.json': 'application/json; charset=utf-8',
};

interface StaticServer {
	url: string;
	close(): Promise<void>;
}

async function startStaticServer(rootDir: string): Promise<StaticServer> {
	const server = http.createServer((req, res) => {
		const rawPath = (req.url ?? '/').split('?')[0];
		const rel = rawPath === '/' ? 'index.html' : rawPath.replace(/^\/+/, '');
		const target = path.resolve(rootDir, rel);
		if (!target.startsWith(rootDir) || !fs.existsSync(target) || fs.statSync(target).isDirectory()) {
			res.writeHead(404);
			res.end('Not Found');
			return;
		}
		const ext = path.extname(target).toLowerCase();
		res.writeHead(200, { 'content-type': MIME[ext] ?? 'application/octet-stream' });
		fs.createReadStream(target).pipe(res);
	});
	await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
	const { port } = server.address() as AddressInfo;
	return {
		url: `http://127.0.0.1:${port}/index.html`,
		close: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

async function expectNoHorizontalOverflow(page: Page, maxWidth: number): Promise<void> {
	const metrics = await page.evaluate(() => ({
		scrollWidth: document.documentElement.scrollWidth,
		clientWidth: document.documentElement.clientWidth,
	}));
	expect(metrics.scrollWidth).toBeLessThanOrEqual(maxWidth);
	expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
}

let server: StaticServer;

test.beforeAll(async () => {
	expect(fs.existsSync(path.join(IOS_DIST_DIR, 'index.html'))).toBe(true);
	server = await startStaticServer(IOS_DIST_DIR);
});

test.afterAll(async () => {
	await server.close();
});

test.describe('iOS / iPadOS MobileShell & Responsive UI', () => {
	test('iPad Landscape (1024x768): full writing flow, touch ghost text, touch LoreCard, Single-API settings & assistant, multi-book tabs', async ({
		page,
	}) => {
		await page.setViewportSize({ width: 1024, height: 768 });
		await page.goto(server.url);

		// Welcome lists both iCloud books and local books.
		await expect(page.getByRole('region', { name: 'iCloud 里的书' })).toContainText('雾港');
		await expect(page.getByRole('region', { name: '本机里的书' })).toContainText('海风手记');

		// Settings opens directly from the Welcome button and closes via `完成`.
		await page.locator('.welcome').getByRole('button', { name: '设置', exact: true }).click();
		const welcomeSettings = page.locator('.mobile-settings-modal');
		await expect(welcomeSettings).toBeVisible();
		await welcomeSettings.getByRole('button', { name: '完成' }).click();
		await expect(welcomeSettings).toBeHidden();

		// New book sheet opens from Welcome, disables Create when empty, shows Chinese error on duplicate name.
		await page.getByRole('button', { name: '新建一本书' }).click();
		const newBookDialog = page.getByRole('dialog', { name: '新建一本书' });
		await expect(newBookDialog).toBeVisible();
		await expect(newBookDialog.getByRole('radio', { name: '存在 iCloud' })).toBeVisible();
		await expect(newBookDialog.getByRole('radio', { name: '存在本机' })).toBeVisible();
		await expect(newBookDialog.getByRole('button', { name: '创建' })).toBeDisabled();
		await newBookDialog.getByLabel('书文件夹名称').fill('雾港');
		await newBookDialog.getByRole('button', { name: '创建' }).click();
		await expect(newBookDialog.getByRole('alert')).toContainText('已存在同名书籍');
		await newBookDialog.getByRole('button', { name: '取消' }).click();
		await expect(newBookDialog).toBeHidden();

		// Open iCloud book `雾港`.
		await page.getByRole('region', { name: 'iCloud 里的书' }).getByRole('button', { name: '雾港' }).click();
		await expect(page.locator('.sidebar.left')).toBeVisible();
		await expect(page.locator('.sidebar.right')).toBeVisible();

		// Row actions (`⋯`) are visible without hover on iOS, and reveal menu uses iOS label `在文件中显示`.
		const dotsBtn = page.locator('.sidebar.left .row-dots').first();
		await expect(dotsBtn).toBeVisible();
		await dotsBtn.click();
		await expect(page.getByRole('menuitem', { name: '在文件中显示' })).toBeVisible();
		await page.locator('.menu-backdrop').click({ position: { x: 600, y: 400 } });

		// Left OutlinePanel also provides touch `⋯` menus on folder & leaf rows showing `在文件中显示`.
		await page.locator('.sidebar.left .segments').getByRole('button', { name: '大纲', exact: true }).click();
		const outlineFolderDots = page.locator('.sidebar.left summary.outline-folder-summary .row-dots').first();
		await expect(outlineFolderDots).toBeVisible();
		await outlineFolderDots.click();
		await expect(page.getByRole('menuitem', { name: '在文件中显示' })).toBeVisible();
		await page.locator('.menu-backdrop').click({ position: { x: 600, y: 400 } });
		const outlineLeafDots = page.locator('.sidebar.left .outline-leaf-row .row-dots').first();
		await expect(outlineLeafDots).toBeVisible();
		await outlineLeafDots.click();
		await expect(page.getByRole('menuitem', { name: '在文件中显示' })).toBeVisible();
		await page.locator('.menu-backdrop').click({ position: { x: 600, y: 400 } });
		await page.locator('.sidebar.left .segments').getByRole('button', { name: '章节', exact: true }).click();

		// 1-degree TopBar workspace actions (`快速打开`, `全书搜索`, `专注` -> `退出专注`) work without keyboard shortcuts.
		await page.locator('.topbar').getByRole('button', { name: '快速打开', exact: true }).click();
		const quickDialog = page.getByRole('dialog', { name: '快速打开', exact: true });
		await expect(quickDialog).toBeVisible();
		await quickDialog.getByRole('textbox', { name: '快速打开', exact: true }).fill('陆青');
		await quickDialog.getByRole('option', { name: /陆青/ }).first().click();
		await expect(quickDialog).toBeHidden();
		await expect(page.locator('.tabs [aria-selected="true"]')).toContainText('陆青');

		await page.locator('.topbar').getByRole('button', { name: '全书搜索', exact: true }).click();
		const searchDialog = page.getByRole('dialog', { name: '全书搜索', exact: true });
		await expect(searchDialog).toBeVisible();
		await searchDialog.getByRole('textbox', { name: '全书搜索', exact: true }).fill('盐花印');
		await searchDialog
			.getByRole('option', { name: /盐花印/ })
			.first()
			.click();
		await expect(searchDialog).toBeHidden();
		await expect(page.locator('.tabs [aria-selected="true"]')).toContainText('第1章 来信');

		await page.locator('.topbar').getByRole('button', { name: '专注', exact: true }).click();
		await expect(page.locator('.app')).toHaveClass(/focus-mode/);
		await expect(page.locator('.topbar')).toBeHidden();
		await expect(page.locator('.statusbar')).toBeHidden();
		await expect(page.locator('.book-tabbar')).toHaveCount(0);
		const exitFocusPill = page.getByRole('button', { name: '退出专注', exact: true });
		await expect(exitFocusPill).toBeVisible();
		const ipadPillBox = await exitFocusPill.boundingBox();
		const ipadScrollerBox = await page.locator('.editor-pane:visible .cm-scroller').boundingBox();
		expect(ipadPillBox).not.toBeNull();
		expect(ipadScrollerBox).not.toBeNull();
		expect(ipadPillBox!.y + ipadPillBox!.height).toBeLessThanOrEqual(ipadScrollerBox!.y + 1);
		await exitFocusPill.click();
		await expect(page.locator('.app')).not.toHaveClass(/focus-mode/);
		await expect(page.locator('.topbar')).toBeVisible();
		await expect(page.locator('.statusbar')).toBeVisible();
		await expect(page.locator('.book-tabbar')).toBeVisible();
		await expect(exitFocusPill).toHaveCount(0);

		// Open Chapter 2 (`第2章 灯塔`) and verify VERY FIRST TAP on `.lore-name` opens `.lore-tooltip` even when cursor starts elsewhere.
		await page.locator('.sidebar.left').getByRole('button', { name: '第2章 灯塔' }).click();
		await expect(page.locator('.editor-pane:visible .cm-content')).toContainText('林小满敲了三下');

		// Place cursor on the heading line first so tapping `.lore-name` on line 3 triggers a real selection change on the first tap.
		await page.locator('.editor-pane:visible .cm-line', { hasText: '第2章 灯塔' }).first().click();
		const loreWord = page.locator('.editor-pane:visible .cm-content .lore-name', { hasText: '林小满' }).first();
		await expect(loreWord).toBeVisible();
		await loreWord.click();
		const loreTooltip = page.locator('.lore-tooltip');
		await expect(loreTooltip).toBeVisible();
		await expect(loreTooltip.getByRole('button', { name: '打开', exact: true })).toBeVisible();
		await expect(loreTooltip.getByRole('button', { name: '并排打开', exact: true })).toBeVisible();

		// Tapping elsewhere in prose dismisses the touch LoreCard; tapping `.lore-name` once again re-opens it on first tap.
		await page.locator('.editor-pane:visible .cm-line', { hasText: '你怎么在这儿' }).first().click();
		await expect(loreTooltip).toBeHidden();
		await loreWord.click();
		await expect(loreTooltip).toBeVisible();

		// Open Lore entry beside chapter -> LoreForm renders cleanly.
		await loreTooltip.getByRole('button', { name: '并排打开', exact: true }).click();
		await expect(page.locator('.editor-panes.split')).toBeVisible();
		await expect(page.locator('.editor-pane:visible .lore-form')).toContainText('林小满');
		await expect(page.locator('.editor-pane:visible .lore-form')).toContainText('人物');

		// Close split and focus Chapter 2 at end to trigger manual continuation via TopBar `续写`.
		await page.locator('.topbar').getByRole('button', { name: '并排' }).click();
		await page.locator('.tabs [role="tab"]', { hasText: '第2章 灯塔' }).click();
		const editorContent = page.locator('.editor-pane:visible .cm-content');
		await editorContent.click();
		await page.keyboard.press('Meta+ArrowDown');
		await page.keyboard.press('End');

		await page.locator('.topbar button.topbar-continue').click();
		await expect(page.locator('.ghost-text')).toContainText('海雾从礁石缝里涌上来');
		const ghostBar = page.locator('.ghost-touch-bar');
		await expect(ghostBar).toBeVisible();

		// Accept one sentence (`收下一句`), then accept the remainder (`收下`).
		await ghostBar.getByRole('button', { name: '收下一句' }).click();
		await expect(editorContent).toContainText('海雾从礁石缝里涌上来，沾湿了她的袖口。');
		await expect(ghostBar).toBeVisible();
		await ghostBar.getByRole('button', { name: '收下', exact: true }).click();
		await expect(editorContent).toContainText('远处灯塔的光束慢慢扫过水面。');
		await expect(ghostBar).toBeHidden();

		// StatusBar 1-degree `上次请求` opens the last-request continuation report tab.
		const reportButton = page.locator('.statusbar').getByRole('button', { name: '上次发给模型的内容', exact: true });
		await expect(reportButton).toHaveText('上次请求');
		await reportButton.click();
		await expect(page.locator('.tabs [aria-selected="true"]')).toContainText('上次发给模型的内容');
		await expect(page.locator('.report-view:visible h1')).toHaveText('上次发给模型的内容');
		await page.locator('.tabs [role="tab"]', { hasText: '第2章 灯塔' }).click();

		// Settings modal: Assistant defaults to Gemini, provides direct API key management while Continuation uses Anthropic, hides desktop CLI fields, and iCloud shows `在文件中显示`.
		await page.locator('.topbar').getByRole('button', { name: '设置' }).click();
		const settingsModal = page.locator('.mobile-settings-modal');
		await expect(settingsModal).toBeVisible();
		await settingsModal.getByRole('tab', { name: '助手' }).click();
		await expect(settingsModal.getByLabel('服务商')).toHaveValue('gemini');
		await expect(settingsModal.getByLabel('模型')).toBeVisible();
		await expect(settingsModal.getByLabel('助手 Agent')).toHaveCount(0);
		await expect(settingsModal.getByLabel('Antigravity 插件与 Hook')).toHaveCount(0);
		await expect(settingsModal.getByLabel('自定义命令')).toHaveCount(0);
		// Clear and re-set the Gemini API key directly from Settings -> Assistant without touching Continuation.
		const assistantKeyControls = settingsModal.locator('.key-controls');
		await expect(assistantKeyControls).toContainText('已设置');
		await assistantKeyControls.getByRole('button', { name: '清除', exact: true }).click();
		await expect(assistantKeyControls).toContainText('未设置');
		await assistantKeyControls.getByRole('button', { name: 'API key 设置', exact: true }).click();
		await settingsModal.getByLabel('API key', { exact: true }).fill('sk-gemini-from-assistant-tab');
		await settingsModal.getByRole('button', { name: '确定', exact: true }).click();
		await expect(assistantKeyControls).toContainText('已设置');
		// Switching Assistant provider to openaiCompatible still exposes API key controls for remote compatible endpoints.
		await settingsModal.getByLabel('服务商').selectOption('openaiCompatible');
		await expect(settingsModal.locator('.key-controls')).toBeVisible();
		await expect(settingsModal.locator('.key-controls')).toContainText('未设置');
		await settingsModal.getByLabel('服务商').selectOption('gemini');
		await expect(settingsModal.locator('.key-controls')).toContainText('已设置');
		// Switching categories resets the settings pane scroll position to the top.
		await settingsModal.getByRole('tab', { name: '编辑器' }).click();
		const scrolledBeforeSwitch = await settingsModal.locator('.settings-pane').evaluate((el) => {
			el.scrollTop = 240;
			return el.scrollTop;
		});
		expect(scrolledBeforeSwitch).toBeGreaterThan(0);
		await settingsModal.getByRole('tab', { name: 'iCloud' }).click();
		const scrollAfterSwitch = await settingsModal.locator('.settings-pane').evaluate((el) => el.scrollTop);
		expect(scrollAfterSwitch).toBe(0);
		await expect(settingsModal.getByRole('button', { name: '在文件中显示' })).toBeVisible();
		await settingsModal.getByRole('button', { name: '完成' }).click();
		await expect(settingsModal).toBeHidden();

		// Assistant panel: defaults to Gemini Flash-Lite + send message receives thought & reply.
		await page.locator('.sidebar.right nav.segments').getByRole('button', { name: '助手' }).click();
		const assistantPanel = page.locator('.assistant-panel');
		await expect(assistantPanel.locator('.assistant-option-trigger')).toContainText('Gemini · gemini-3.5-flash-lite');
		await assistantPanel.getByLabel('给助手的消息').fill('帮我构思下一段');
		await assistantPanel.getByRole('button', { name: '发送' }).click();
		await expect(assistantPanel).toContainText('黄铜钥匙');
		await expect(assistantPanel.locator('.assistant-thought')).toBeVisible();

		// Multi-book tab bar: `+` menu lists iOS `本机里的书` (`海风手记`) alongside iCloud books, and can create & switch tabs.
		await page.locator('.book-tabbar-plus').click();
		const plusMenu = page.getByRole('menu', { name: '＋', exact: true });
		await expect(plusMenu).toContainText('本机里的书');
		await expect(plusMenu.getByRole('menuitem', { name: '海风手记', exact: true })).toBeVisible();
		await plusMenu.getByRole('menuitem', { name: '新建一本书…' }).click();
		const sheet = page.getByRole('dialog', { name: '新建一本书' });
		await sheet.getByLabel('书文件夹名称').fill('夜航船');
		await sheet.getByRole('button', { name: '创建' }).click();
		const initDialog = page.getByRole('dialog', { name: '初始化这本书' });
		await expect(initDialog).toBeVisible();
		await initDialog.getByRole('button', { name: '确定' }).click();
		await expect(page.locator('.book-tab')).toHaveCount(2);
		await page.locator('.book-tab', { hasText: '雾港' }).click();
		await expect(page.locator('.topbar')).toContainText('雾港');

		// TreeMenu near the bottom viewport edge clamps vertically inside `window.innerHeight`.
		await page.setViewportSize({ width: 1024, height: 300 });
		const bottomDots = page.getByRole('tree', { name: '章节', exact: true }).locator('.row-dots').last();
		await bottomDots.scrollIntoViewIfNeeded();
		await expect(bottomDots).toBeVisible();
		const dotsBox = await bottomDots.boundingBox();
		expect(dotsBox).not.toBeNull();
		await bottomDots.click();
		const clampedMenu = page.locator('.context-menu');
		await expect(clampedMenu).toBeVisible();
		const menuBox = await clampedMenu.boundingBox();
		expect(menuBox).not.toBeNull();
		expect(dotsBox!.y + dotsBox!.height + 4 + menuBox!.height).toBeGreaterThan(300);
		expect(menuBox!.y).toBeGreaterThanOrEqual(8);
		expect(menuBox!.y + menuBox!.height).toBeLessThanOrEqual(300);
		expect(menuBox!.x).toBeGreaterThanOrEqual(8);
		expect(menuBox!.x + menuBox!.width).toBeLessThanOrEqual(1024);
		await page.locator('.menu-backdrop').click({ position: { x: 600, y: 150 } });
	});

	test('iPad Portrait (820x1180): sidebars default closed and open as drawers with scrim backdrop', async ({ page }) => {
		await page.setViewportSize({ width: 820, height: 1180 });
		await page.goto(server.url);
		await page.getByRole('region', { name: 'iCloud 里的书' }).getByRole('button', { name: '雾港' }).click();
		await expect(page.locator('.topbar')).toContainText('雾港');

		// Sidebars default closed below 960px.
		await expect(page.locator('.sidebar.left')).toBeHidden();
		await expect(page.locator('.sidebar.right')).toBeHidden();

		// Toggle left drawer -> backdrop scrim closes it.
		await page.locator('.topbar').getByRole('button', { name: '收起左栏' }).click();
		await expect(page.locator('.sidebar.left')).toBeVisible();
		await expect(page.locator('.drawer-backdrop')).toBeVisible();
		await page.locator('.drawer-backdrop').click({ position: { x: 700, y: 400 } });
		await expect(page.locator('.sidebar.left')).toBeHidden();

		// Toggle right drawer -> backdrop scrim closes it.
		await page.locator('.topbar').getByRole('button', { name: '收起右栏' }).click();
		await expect(page.locator('.sidebar.right')).toBeVisible();
		await expect(page.locator('.drawer-backdrop')).toBeVisible();
		await page.locator('.drawer-backdrop').click({ position: { x: 100, y: 400 } });
		await expect(page.locator('.sidebar.right')).toBeHidden();
		await expectNoHorizontalOverflow(page, 820);

		// iPad Portrait Settings -> Assistant: `默认：gemini-3.5-flash-lite` fits without truncation or row overflow.
		await page.locator('.topbar').getByRole('button', { name: '设置' }).click();
		const ipadSettings = page.locator('.mobile-settings-modal');
		await expect(ipadSettings).toBeVisible();
		await ipadSettings.getByRole('tab', { name: '助手' }).click();
		const ipadModelFit = await ipadSettings.locator('#setting-assistant\\.apiModel').evaluate((el) => {
			const input = el as HTMLInputElement;
			const style = getComputedStyle(input);
			const canvas = document.createElement('canvas');
			const ctx = canvas.getContext('2d')!;
			ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
			const textWidth = ctx.measureText(input.placeholder).width;
			const innerWidth = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
			const rowRect = input.closest('.settings-item')!.getBoundingClientRect();
			const inputRect = input.getBoundingClientRect();
			return {
				placeholder: input.placeholder,
				textWidth,
				innerWidth,
				fitsRow: inputRect.right <= rowRect.right + 1,
			};
		});
		expect(ipadModelFit.placeholder).toBe('默认：gemini-3.5-flash-lite');
		expect(ipadModelFit.innerWidth).toBeGreaterThanOrEqual(ipadModelFit.textWidth);
		expect(ipadModelFit.fitsRow).toBe(true);
		await expectNoHorizontalOverflow(page, 820);
		await ipadSettings.getByRole('button', { name: '完成' }).click();
		await expect(ipadSettings).toBeHidden();
	});

	test('iPhone (390x844): zero horizontal overflow, compact drawer mutual exclusion & auto-close, stacked split editor', async ({
		page,
	}) => {
		await page.setViewportSize({ width: 390, height: 844 });
		await page.goto(server.url);
		await expect(page.getByRole('region', { name: 'iCloud 里的书' })).toBeVisible();
		await expectNoHorizontalOverflow(page, 390);

		// Open `雾港` -> sidebars default closed, zero horizontal overflow.
		await page.getByRole('region', { name: 'iCloud 里的书' }).getByRole('button', { name: '雾港' }).click();
		await expect(page.locator('.topbar')).toContainText('雾港');
		await expect(page.locator('.sidebar.left')).toBeHidden();
		await expect(page.locator('.sidebar.right')).toBeHidden();
		await expectNoHorizontalOverflow(page, 390);

		// Open left drawer -> check zero overflow -> open right drawer -> mutual exclusion closes left!
		await page.locator('.topbar').getByRole('button', { name: '收起左栏' }).click();
		await expect(page.locator('.sidebar.left')).toBeVisible();
		await expectNoHorizontalOverflow(page, 390);
		await page.locator('.topbar').getByRole('button', { name: '收起右栏' }).click();
		await expect(page.locator('.sidebar.right')).toBeVisible();
		await expect(page.locator('.sidebar.left')).toBeHidden();

		// Send an Assistant message in right drawer on iPhone -> zero horizontal overflow.
		await page.locator('.sidebar.right nav.segments').getByRole('button', { name: '助手' }).click();
		const assistantPanel = page.locator('.assistant-panel');
		await assistantPanel.getByLabel('给助手的消息').fill('手机端测试');
		await assistantPanel.getByRole('button', { name: '发送' }).click();
		await expect(assistantPanel).toContainText('黄铜钥匙');
		await expectNoHorizontalOverflow(page, 390);

		// Switch to left drawer and tap Chapter 2 -> drawer auto-closes on compact screen!
		await page.locator('.topbar').getByRole('button', { name: '收起左栏' }).click();
		await expect(page.locator('.sidebar.left')).toBeVisible();
		await expect(page.locator('.sidebar.right')).toBeHidden();
		await page.locator('.sidebar.left').getByRole('button', { name: '第2章 灯塔' }).click();
		await expect(page.locator('.sidebar.left')).toBeHidden();
		await expect(page.locator('.cm-content')).toContainText('林小满敲了三下');
		await expectNoHorizontalOverflow(page, 390);

		// iPhone StatusBar word count must never clip past 390px, `上次请求` must stay un-truncated, and every TopBar control fits cleanly inside 390px.
		const wordsBox = await page.locator('.statusbar .status-chapter-words').boundingBox();
		expect(wordsBox).not.toBeNull();
		expect(wordsBox!.x + wordsBox!.width).toBeLessThanOrEqual(390);
		const reportClip = await page.locator('.statusbar .status-report').evaluate((el) => ({
			scrollWidth: el.scrollWidth,
			clientWidth: el.clientWidth,
			text: el.textContent?.trim(),
		}));
		expect(reportClip.text).toBe('上次请求');
		expect(reportClip.scrollWidth).toBeLessThanOrEqual(reportClip.clientWidth + 1);
		const topbarOverflow = await page.locator('.topbar button:visible').evaluateAll((buttons) =>
			buttons.map((button) => {
				const rect = button.getBoundingClientRect();
				return { label: button.getAttribute('aria-label') ?? button.textContent?.trim(), left: rect.left, right: rect.right };
			}),
		);
		for (const item of topbarOverflow) {
			expect(item.left).toBeGreaterThanOrEqual(0);
			expect(item.right).toBeLessThanOrEqual(390);
		}

		// Focus mode on iPhone reserves a dedicated `.focus-bar` above `.cm-scroller` so prose never passes beneath `.focus-exit-pill`.
		await page.locator('.topbar').getByRole('button', { name: '专注', exact: true }).click();
		await expect(page.locator('.app')).toHaveClass(/focus-mode/);
		await expectNoHorizontalOverflow(page, 390);
		const phonePill = page.getByRole('button', { name: '退出专注', exact: true });
		const phonePillBox = await phonePill.boundingBox();
		const phoneScrollerBox = await page.locator('.editor-pane:visible .cm-scroller').boundingBox();
		expect(phonePillBox).not.toBeNull();
		expect(phoneScrollerBox).not.toBeNull();
		expect(phonePillBox!.y + phonePillBox!.height).toBeLessThanOrEqual(phoneScrollerBox!.y + 1);
		await phonePill.click();
		await expect(page.locator('.app')).not.toHaveClass(/focus-mode/);
		await expectNoHorizontalOverflow(page, 390);

		// Opening local book (`海风手记`, which renders `.topbar-book` with caret) via TabBar `＋` menu also fits within 390px.
		await page.locator('.book-tabbar-plus').click();
		await page.getByRole('menu', { name: '＋', exact: true }).getByRole('menuitem', { name: '海风手记', exact: true }).click();
		await expect(page.locator('.topbar button.topbar-book')).toBeVisible();
		await expectNoHorizontalOverflow(page, 390);
		const localTopbarBoxes = await page.locator('.topbar button:visible').evaluateAll((buttons) =>
			buttons.map((button) => {
				const rect = button.getBoundingClientRect();
				return { label: button.getAttribute('aria-label') ?? button.textContent?.trim(), left: rect.left, right: rect.right };
			}),
		);
		for (const item of localTopbarBoxes) {
			expect(item.left).toBeGreaterThanOrEqual(0);
			expect(item.right).toBeLessThanOrEqual(390);
		}
		await page.locator('.book-tab', { hasText: '雾港' }).click();
		await expect(page.locator('.cm-content')).toContainText('林小满敲了三下');

		// Open Lore beside chapter -> split editor stacks vertically on iPhone (< 680px)!
		await page.locator('.cm-content .lore-name', { hasText: '林小满' }).first().click();
		await page.locator('.lore-tooltip').getByRole('button', { name: '并排打开', exact: true }).click();
		const paneLeftBox = await page.locator('.editor-panes.split > .pane-left:visible').boundingBox();
		const paneRightBox = await page.locator('.editor-panes.split > .pane-right:visible').boundingBox();
		expect(paneLeftBox).not.toBeNull();
		expect(paneRightBox).not.toBeNull();
		expect(paneRightBox!.y).toBeGreaterThanOrEqual(paneLeftBox!.y + paneLeftBox!.height - 2);
		await expectNoHorizontalOverflow(page, 390);

		// Settings modal on iPhone -> zero horizontal overflow across categories and un-truncated Gemini model placeholder.
		await page.locator('.topbar').getByRole('button', { name: '设置' }).click();
		const settingsModal = page.locator('.mobile-settings-modal');
		await expect(settingsModal).toBeVisible();
		for (const tabName of ['编辑器', '续写', '助手', 'iCloud']) {
			await settingsModal.getByRole('tab', { name: tabName }).click();
			await expectNoHorizontalOverflow(page, 390);
			if (tabName === '助手') {
				const phoneModelFit = await settingsModal.locator('#setting-assistant\\.apiModel').evaluate((el) => {
					const input = el as HTMLInputElement;
					const style = getComputedStyle(input);
					const canvas = document.createElement('canvas');
					const ctx = canvas.getContext('2d')!;
					ctx.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
					const textWidth = ctx.measureText(input.placeholder).width;
					const innerWidth = input.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
					const rowRect = input.closest('.settings-item')!.getBoundingClientRect();
					const inputRect = input.getBoundingClientRect();
					return {
						placeholder: input.placeholder,
						textWidth,
						innerWidth,
						fitsRow: inputRect.right <= rowRect.right + 1,
					};
				});
				expect(phoneModelFit.placeholder).toBe('默认：gemini-3.5-flash-lite');
				expect(phoneModelFit.innerWidth).toBeGreaterThanOrEqual(phoneModelFit.textWidth);
				expect(phoneModelFit.fitsRow).toBe(true);
			}
		}
		await settingsModal.getByRole('button', { name: '完成' }).click();
		await expect(settingsModal).toBeHidden();

		// Long 10,000+ word chapter on iPhone: `.status-report` stays un-truncated while `.status-chapter-words` fits <= 390px,
		// and scrolling down 500px in Focus Mode never places scrolled prose underneath `.focus-exit-pill`.
		await page.locator('.topbar').getByRole('button', { name: '并排' }).click();
		await page.locator('.tabs [role="tab"]', { hasText: '第2章 灯塔' }).click();
		const phoneEditor = page.locator('.editor-pane:visible .cm-content');
		await phoneEditor.click();
		await page.keyboard.press('Meta+ArrowDown');
		await page.keyboard.press('End');
		await page.keyboard.insertText(`\n\n${'海风吹过灯塔前的石阶，浪花拍打礁石的声音在雾气里回荡。\n\n'.repeat(450)}`);
		await expect(page.locator('.statusbar .status-chapter-words')).toHaveText(/1\d,\d{3}/);
		const longWordsBox = await page.locator('.statusbar .status-chapter-words').boundingBox();
		expect(longWordsBox).not.toBeNull();
		expect(longWordsBox!.x + longWordsBox!.width).toBeLessThanOrEqual(390);
		const longReportClip = await page.locator('.statusbar .status-report').evaluate((el) => ({
			scrollWidth: el.scrollWidth,
			clientWidth: el.clientWidth,
		}));
		expect(longReportClip.scrollWidth).toBeLessThanOrEqual(longReportClip.clientWidth + 1);
		await expectNoHorizontalOverflow(page, 390);

		await page.locator('.topbar').getByRole('button', { name: '专注', exact: true }).click();
		const scrolledTop = await page.locator('.editor-pane:visible .cm-scroller').evaluate((el) => {
			el.scrollTop = 500;
			return el.scrollTop;
		});
		expect(scrolledTop).toBeGreaterThanOrEqual(400);
		const scrolledPillBox = await page.getByRole('button', { name: '退出专注', exact: true }).boundingBox();
		const scrolledPaneBox = await page.locator('.editor-panes').boundingBox();
		const scrolledScrollerBox = await page.locator('.editor-pane:visible .cm-scroller').boundingBox();
		expect(scrolledPillBox).not.toBeNull();
		expect(scrolledPaneBox).not.toBeNull();
		expect(scrolledScrollerBox).not.toBeNull();
		expect(scrolledPillBox!.y + scrolledPillBox!.height).toBeLessThanOrEqual(scrolledPaneBox!.y + 1);
		expect(scrolledPillBox!.y + scrolledPillBox!.height).toBeLessThanOrEqual(scrolledScrollerBox!.y + 1);
		await page.getByRole('button', { name: '退出专注', exact: true }).click();
		await expect(page.locator('.app')).not.toHaveClass(/focus-mode/);
	});

	test('renderer ?mobile=demo entry boots MobileShell, supports tapping ghost text and dismissing ghost bar', async ({ page }) => {
		expect(fs.existsSync(path.join(RENDERER_DIST_DIR, 'index.html'))).toBe(true);
		const rendererServer = await startStaticServer(RENDERER_DIST_DIR);
		try {
			await page.setViewportSize({ width: 1024, height: 768 });
			await page.goto(`${rendererServer.url}?mobile=demo`);
			await expect(page.getByRole('region', { name: 'iCloud 里的书' })).toContainText('雾港');
			await page.getByRole('region', { name: 'iCloud 里的书' }).getByRole('button', { name: '雾港' }).click();
			await page.locator('.sidebar.left').getByRole('button', { name: '第2章 灯塔' }).click();
			const editorContent = page.locator('.editor-pane:visible .cm-content');
			await editorContent.click();
			await page.keyboard.press('Meta+ArrowDown');
			await page.keyboard.press('End');

			// First trigger -> dismiss via `放弃`.
			await page.locator('.topbar button.topbar-continue').click();
			await expect(page.locator('.ghost-touch-bar')).toBeVisible();
			await page.locator('.ghost-touch-bar').getByRole('button', { name: '放弃' }).click();
			await expect(page.locator('.ghost-touch-bar')).toBeHidden();
			await expect(editorContent).not.toContainText('海雾从礁石缝里涌上来');

			// Second trigger -> tap directly on `.ghost-text` to accept!
			await page.locator('.topbar button.topbar-continue').click();
			const ghostSpan = page.locator('.ghost-text');
			await expect(ghostSpan).toBeVisible();
			await ghostSpan.click();
			await expect(editorContent).toContainText('海雾从礁石缝里涌上来，沾湿了她的袖口。远处灯塔的光束慢慢扫过水面。');
			await expect(page.locator('.ghost-touch-bar')).toBeHidden();
		} finally {
			await rendererServer.close();
		}
	});
});
