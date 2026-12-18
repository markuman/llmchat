import { createAppConfig } from '@nextcloud/vite-config'
import { join, resolve } from 'path'

export default createAppConfig({
	main: resolve(join('src', 'main.js')),
	// Issue #20: loaded into the Files app, not into ours. Kept as its own
	// entry point so that visiting Files does not pull in Vue, pinia and
	// pdf.js for the sake of one menu entry.
	filesplugin: resolve(join('src', 'filesplugin.js')),
	// Issue #11: the page the OAuth popup lands on, a few lines of script
	oauthcallback: resolve(join('src', 'oauthcallback.js')),
}, {
	config: {
		build: {
			cssCodeSplit: false,
		},
		optimizeDeps: {
			exclude: ['unkernel'],
		},
		worker: {
			format: 'es',
			// Worker bundles have separate output defaults and bypass assetFileNames below.
			rollupOptions: {
				output: {
					entryFileNames: 'js/[name]-[hash].js',
					chunkFileNames: 'js/[name]-[hash].js',
				},
			},
		},
	},
	inlineCSS: false,
	minify: process.env.NODE_ENV === 'production',

	/**
	 * The pdf.js worker is an emitted asset, not a chunk, and the default rule
	 * for anything that is neither image, style nor font drops it into a
	 * `dist/` directory of its own. That would be a third build output next to
	 * js/ and css/ — untracked by .gitignore, unswept by `make clean` and easy
	 * to forget when deploying. Executable chunks belong in js/ and VM binaries
	 * in assets/vm/. Unexpected other assets go to assets/, where clean and the
	 * release review reject them instead of silently deploying stale files.
	 *
	 * @param {object} asset rollup asset info
	 * @return {string|undefined} output pattern, or undefined for the default
	 */
	assetFileNames: (asset) => {
		const names = asset.names ?? []
		if (names.some((name) => /\.[cm]?js$/.test(name))) {
			return 'js/[name]-[hash][extname]'
		}
		if (names.some((name) => name.endsWith('.wasm') || name.endsWith('.erofs'))) {
			return 'assets/vm/[name]-[hash][extname]'
		}
		// Never let rollup create an untracked dist/ tree for workers or other
		// executable assets. Styles/images keep their Nextcloud pipeline.
		return names.some((name) => /\.(?:css|png|jpe?g|svg|gif|webp|woff2?)$/.test(name))
			? undefined
			: 'assets/[name]-[hash][extname]'
	},
})
