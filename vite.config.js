/**
 * @file vite.config.js
 * Relative base, so the build runs from any folder or static host.
 */
import { defineConfig } from 'vite';

export default defineConfig({
	base: './',
	server: { open: true },
	build: { target: 'es2022', chunkSizeWarningLimit: 1500 },
});
