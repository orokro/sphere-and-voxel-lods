/**
 * @file vite.config.js
 * Two pages share this project: index.html (sphere maps) and voxels.html.
 * The base is relative, so the build runs from any folder or static host.
 */
import { defineConfig } from 'vite';

export default defineConfig({
	base: './',
	server: { open: true },
	worker: { format: 'es' },
	build: { target: 'es2022', chunkSizeWarningLimit: 1500, rollupOptions: { input: ['index.html', 'voxels.html'] } },
});
