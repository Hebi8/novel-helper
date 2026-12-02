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
		await page.keyboard.press('Escape');

		// Open Chapter 2 (`第2章 灯塔`) and verify VERY FIRST TAP on `.lore-name` opens `.lore-tooltip` even when cursor starts elsewhere.
		await page.locator('.sidebar.left').getByRole('button', { name: '第2章 灯塔' }).click();
		await expect(page.locator('.cm-content')).toContainText('林小满敲了三下');

		// Place cursor on the heading line first so tapping `.lore-name` on line 3 triggers a real selection change on the first tap.
		await page.locator('.cm-line', { hasText: '第2章 灯塔' }).first().click();
		const loreWord = page.locator('.cm-content .lore-name', { hasText: '林小满' }).first();
		await expect(loreWord).toBeVisible();
		await loreWord.click();
		const loreTooltip = page.locator('.lore-tooltip');
		await expect(loreTooltip).toBeVisible();
		await expect(loreTooltip.getByRole('button', { name: '打开', exact: true })).toBeVisible();
		await expect(loreTooltip.getByRole('button', { name: '并排打开', exact: true })).toBeVisible();

		// Tapping elsewhere in prose dismisses the touch LoreCard; tapping `.lore-name` once again re-opens it on first tap.
		await page.locator('.cm-line', { hasText: '你怎么在这儿' }).first().click();
		await expect(loreTooltip).toBeHidden();
		await loreWord.click();
		await expect(loreTooltip).toBeVisible();

		// Open Lore entry beside chapter -> LoreForm renders cleanly.
		await loreTooltip.getByRole('button', { name: '并排打开', exact: true }).click();
		await expect(page.locator('.editor-panes.split')).toBeVisible();
		await expect(page.locator('.lore-form')).toContainText('林小满');
		await expect(page.locator('.lore-form')).toContainText('人物');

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

		// Settings modal: Assistant shows Single-API `服务商` + `模型` (NOT desktop CLI fields), iCloud shows `在文件中显示`.
		await page.locator('.topbar').getByRole('button', { name: '设置' }).click();
		const settingsModal = page.locator('.mobile-settings-modal');
		await expect(settingsModal).toBeVisible();
		await settingsModal.getByRole('tab', { name: '助手' }).click();
		await expect(settingsModal.getByLabel('服务商')).toBeVisible();
		await expect(settingsModal.getByLabel('模型')).toBeVisible();
		await expect(settingsModal.getByLabel('助手 Agent')).toHaveCount(0);
		await expect(settingsModal.getByLabel('自定义命令')).toHaveCount(0);
		await settingsModal.getByRole('tab', { name: 'iCloud' }).click();
		await expect(settingsModal.getByRole('button', { name: '在文件中显示' })).toBeVisible();
		await settingsModal.getByRole('button', { name: '完成' }).click();
		await expect(settingsModal).toBeHidden();

		// Assistant panel: picker visible + send message receives thought & reply.
		await page.locator('.sidebar.right nav.segments').getByRole('button', { name: '助手' }).click();
		const assistantPanel = page.locator('.assistant-panel');
		await expect(assistantPanel.locator('.assistant-option-trigger')).toBeVisible();
		await assistantPanel.getByLabel('给助手的消息').fill('帮我构思下一段');
		await assistantPanel.getByRole('button', { name: '发送' }).click();
		await expect(assistantPanel).toContainText('黄铜钥匙');
		await expect(assistantPanel.locator('.assistant-thought')).toBeVisible();

		// Multi-book tab bar: create a new book from `+` menu or open another tab, then switch tabs.
		await page.locator('.book-tabbar-plus').click();
		await page.getByRole('menuitem', { name: '新建一本书…' }).click();
		const sheet = page.getByRole('dialog', { name: '新建一本书' });
		await sheet.getByLabel('书文件夹名称').fill('夜航船');
		await sheet.getByRole('button', { name: '创建' }).click();
		const initDialog = page.getByRole('dialog', { name: '初始化这本书' });
		await expect(initDialog).toBeVisible();
		await initDialog.getByRole('button', { name: '确定' }).click();
		await expect(page.locator('.book-tab')).toHaveCount(2);
		await page.locator('.book-tab', { hasText: '雾港' }).click();
		await expect(page.locator('.topbar')).toContainText('雾港');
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

		// iPhone StatusBar word count must never clip past 390px viewport width.
		const wordsBox = await page.locator('.statusbar .status-chapter-words').boundingBox();
		expect(wordsBox).not.toBeNull();
		expect(wordsBox!.x + wordsBox!.width).toBeLessThanOrEqual(390);

		// Open Lore beside chapter -> split editor stacks vertically on iPhone (< 680px)!
		await page.locator('.cm-content .lore-name', { hasText: '林小满' }).first().click();
		await page.locator('.lore-tooltip').getByRole('button', { name: '并排打开', exact: true }).click();
		const paneLeftBox = await page.locator('.editor-panes.split > .pane-left:visible').boundingBox();
		const paneRightBox = await page.locator('.editor-panes.split > .pane-right:visible').boundingBox();
		expect(paneLeftBox).not.toBeNull();
		expect(paneRightBox).not.toBeNull();
		expect(paneRightBox!.y).toBeGreaterThanOrEqual(paneLeftBox!.y + paneLeftBox!.height - 2);
		await expectNoHorizontalOverflow(page, 390);

		// Settings modal on iPhone -> zero horizontal overflow across categories.
		await page.locator('.topbar').getByRole('button', { name: '设置' }).click();
		const settingsModal = page.locator('.mobile-settings-modal');
		await expect(settingsModal).toBeVisible();
		for (const tabName of ['编辑器', '续写', '助手', 'iCloud']) {
			await settingsModal.getByRole('tab', { name: tabName }).click();
			await expectNoHorizontalOverflow(page, 390);
		}
		await settingsModal.getByRole('button', { name: '完成' }).click();
		await expect(settingsModal).toBeHidden();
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
