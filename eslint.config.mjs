import tseslint from 'typescript-eslint';
import obsidianmd from "eslint-plugin-obsidianmd";
import globals from "globals";
import { globalIgnores } from "eslint/config";

export default tseslint.config(
	{
		languageOptions: {
			globals: {
				...globals.browser,
			},
			parserOptions: {
				projectService: {
					allowDefaultProject: [
						'eslint.config.mjs',
						'manifest.json'
					]
				},
				extraFileExtensions: ['.json']
			},
		},
	},
	...obsidianmd.configs.recommended,
	{
		// wechat 集成仅在使用 Node 传输(isNodeTransportAvailable 桌面端)时运行,
		// 允许该目录使用 Node 内置模块与全局变量
		files: ["src/wechat/**/*.ts"],
		languageOptions: {
			globals: {
				...globals.node,
			},
		},
		rules: {
			"import/no-nodejs-modules": "off",
		},
	},
	{
		files: ["tests/**/*.cjs"],
		languageOptions: { globals: globals.node },
	},
	{ files: ["tests/e2e/mode-switch.cjs", "tests/e2e/long-journal.cjs", "tests/e2e/rapid-switch.cjs"], languageOptions: { globals: { ...globals.browser, app: "readonly" } } },
	globalIgnores([
		"node_modules",
		"dist",
		"esbuild.config.mjs",
		"eslint.config.mjs",
		"version-bump.mjs",
		"versions.json",
		"main.js",
	]),
);
