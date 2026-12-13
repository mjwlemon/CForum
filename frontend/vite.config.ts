import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export default defineConfig({
	plugins: [react()],
	root: path.resolve(__dirname, 'pages'),
	publicDir: false,
	build: {
		outDir: path.resolve(__dirname, '..', 'public'),
		emptyOutDir: true,
		assetsDir: 'assets',
		modulePreload: {
			polyfill: false
		},
		rollupOptions: {
			input: {
				index: path.resolve(__dirname, 'pages', 'index.html'),
				login: path.resolve(__dirname, 'pages', 'login.html'),
				register: path.resolve(__dirname, 'pages', 'register.html'),
				forgot: path.resolve(__dirname, 'pages', 'forgot.html'),
				reset: path.resolve(__dirname, 'pages', 'reset.html'),
				post: path.resolve(__dirname, 'pages', 'post.html'),
				settings: path.resolve(__dirname, 'pages', 'settings.html'),
				admin: path.resolve(__dirname, 'pages', 'admin.html'),
				boards: path.resolve(__dirname, 'pages', 'boards.html'),
				board: path.resolve(__dirname, 'pages', 'board.html'),
				messages: path.resolve(__dirname, 'pages', 'messages.html'),
				m: path.resolve(__dirname, 'pages', 'm.html'),
				web: path.resolve(__dirname, 'pages', 'web.html')
			}
		}
	},
	resolve: {
		alias: {
			'@': path.resolve(__dirname, 'src')
		}
	}
});
