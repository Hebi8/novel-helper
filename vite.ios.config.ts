import { resolve } from 'node:path';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/** Emit the built ios.html entry as index.html so the native iOS bundle loads dist/ios-web/index.html directly. */
function renameIosHtmlPlugin(): Plugin {
	return {
		name: 'rename-ios-html',
		enforce: 'post',
		generateBundle(_options, bundle) {
			const entry = bundle['ios.html'];
			if (entry && entry.type === 'asset') {
				this.emitFile({
					type: 'asset',
					fileName: 'index.html',
					source: entry.source,
				});
				delete bundle['ios.html'];
			}
		},
	};
}

export default defineConfig({
	root: resolve('src/renderer'),
	base: './',
	plugins: [react(), renameIosHtmlPlugin()],
	build: {
		outDir: resolve('dist/ios-web'),
		emptyOutDir: true,
		rollupOptions: {
			input: resolve('src/renderer/ios.html'),
		},
	},
});
