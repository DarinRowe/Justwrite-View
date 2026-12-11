/**
 * 微信集成编排器：管理长轮询循环、同步游标持久化、登录/登出生命周期。
 * 由 main.ts 持有一个实例。
 */

import { Notice } from "obsidian";
import type MemosViewPlugin from "../main";
import { t } from "../i18n";
import { WechatAgent, type WechatMemoSink } from "./agent";
import {
	DEFAULT_API_BASE_URL,
	SESSION_PAUSE_MS,
	STALE_TOKEN_ERRCODE,
} from "./ilink";
import { WechatQrLoginModal } from "./qrLoginModal";
import { abortableSleep, createNodeWechatTransport, type WechatTransport } from "./transport";
import type { WeixinMessage } from "./types";

const STATE_FILE = "wechat-state.json";
const RETRY_DELAY_MS = 5_000;
const PAUSE_POLL_MS = 30_000;

export interface WechatIntegrationOptions {
	transport?: WechatTransport;
	sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
	now?: () => number;
}

export class WechatIntegration {
	private abort: AbortController | null = null;
	private running = false;
	private pausedUntil = 0;
	private getUpdatesBuf = "";
	private staleNoticeAt = 0;
	private agent: WechatAgent | null = null;
	private readonly transport: WechatTransport;
	private readonly sleepFn: (ms: number, signal: AbortSignal) => Promise<void>;
	private readonly nowFn: () => number;

	constructor(private plugin: MemosViewPlugin, options: WechatIntegrationOptions = {}) {
		this.transport = options.transport ?? createNodeWechatTransport();
		this.sleepFn = options.sleep ?? abortableSleep;
		this.nowFn = options.now ?? (() => Date.now());
	}

	get isRunning(): boolean {
		return this.running;
	}

	private get wechat() {
		return this.plugin.settings.wechat;
	}

	private get clientOptions() {
		return {
			baseUrl: this.wechat.baseUrl.trim() || DEFAULT_API_BASE_URL,
			botToken: this.wechat.botToken,
			clientVersion: this.plugin.manifest.version,
		};
	}

	/** 启动接收循环；未登录时先弹扫码登录。 */
	async start(): Promise<void> {
		if (this.running) {
			return;
		}
		if (!this.transport.isAvailable()) {
			new Notice(t("notices.wechatDesktopOnly"));
			return;
		}
		if (!this.wechat.botToken.trim()) {
			this.openLogin();
			return;
		}

		this.running = true;
		await this.loadState();
		this.abort = new AbortController();
		new Notice(t("notices.wechatStarted"));
		void this.loop();
	}

	async stop(options: { notify?: boolean } = {}): Promise<void> {
		this.running = false;
		this.abort?.abort();
		this.abort = null;
		if (options.notify && this.transport.isAvailable() && this.wechat.botToken.trim()) {
			await this.transport.notifyStop(this.clientOptions).catch(() => undefined);
		}
	}

	/** 打开扫码登录弹窗；成功后保存凭证并启动。 */
	openLogin(): void {
		if (!this.transport.isAvailable()) {
			new Notice(t("notices.wechatDesktopOnly"));
			return;
		}
		new WechatQrLoginModal(
			this.plugin.app,
			this.plugin.manifest.version,
			this.wechat.botToken,
			async (result) => {
				this.wechat.botToken = result.botToken;
				this.wechat.baseUrl = result.baseUrl;
				this.getUpdatesBuf = "";
				await this.clearState();
				await this.plugin.saveSettings();
				this.plugin.refreshSettingTab();
				new Notice(t("notices.wechatLoginSuccess"));
				await this.start();
			},
		).open();
	}

	/** 登出：停止接收、清凭证与游标。 */
	async logout(): Promise<void> {
		await this.stop({ notify: true });
		this.wechat.botToken = "";
		this.wechat.baseUrl = "";
		this.getUpdatesBuf = "";
		this.agent = null;
		await this.clearState();
		await this.plugin.saveSettings();
		this.plugin.refreshSettingTab();
		new Notice(t("notices.wechatLoggedOut"));
	}

	private getOrCreateAgent(): WechatAgent {
		if (!this.agent) {
			const sink: WechatMemoSink = {
				app: this.plugin.app,
				getImageEmbedStyle: () => this.plugin.settings.imageEmbedStyle,
				captureMemo: (content, options) => this.plugin.appendMemoToToday(content, options),
				undoCapturedMemo: (capture) => this.plugin.undoCapturedMemo(capture),
			};
			this.agent = new WechatAgent({
				sink,
				wechat: this.wechat,
				transport: this.transport,
			});
		}
		return this.agent;
	}

	private async loop(): Promise<void> {
		const signal = this.abort?.signal;
		if (!signal) {
			return;
		}
		const agent = this.getOrCreateAgent();

		while (this.running && !signal.aborted) {
			if (this.nowFn() < this.pausedUntil) {
				await this.sleepFn(PAUSE_POLL_MS, signal);
				continue;
			}

			let resp;
			try {
				resp = await this.transport.getUpdates({
					...this.clientOptions,
					getUpdatesBuf: this.getUpdatesBuf,
					signal,
				});
			} catch (err) {
				if (!this.running || signal.aborted) {
					break;
				}
				console.warn("[wechat] getupdates failed, retrying:", err);
				await this.sleepFn(RETRY_DELAY_MS, signal);
				continue;
			}

			if (resp.errcode === STALE_TOKEN_ERRCODE) {
				const now = this.nowFn();
				this.pausedUntil = now + SESSION_PAUSE_MS;
				if (now - this.staleNoticeAt > SESSION_PAUSE_MS) {
					this.staleNoticeAt = now;
					new Notice(t("notices.wechatTokenStale"));
				}
				continue;
			}
			if (resp.ret !== undefined && resp.ret !== 0) {
				console.warn(`[wechat] getupdates ret=${resp.ret} ${resp.errmsg ?? ""}`);
				await this.sleepFn(RETRY_DELAY_MS, signal);
				continue;
			}

			if (typeof resp.get_updates_buf === "string" && resp.get_updates_buf) {
				this.getUpdatesBuf = resp.get_updates_buf;
				void this.persistState();
			}

			for (const msg of resp.msgs ?? []) {
				if (!this.running || signal.aborted) {
					break;
				}
				await this.dispatch(msg, agent);
			}
		}
	}

	private async dispatch(msg: WeixinMessage, agent: WechatAgent): Promise<void> {
		try {
			const reply = await agent.handle(msg);
			if (!reply || !msg.from_user_id) {
				return;
			}
			await this.transport.sendTextMessage({
				...this.clientOptions,
				to: msg.from_user_id,
				text: reply,
				contextToken: msg.context_token,
				signal: this.abort?.signal,
			});
		} catch (err) {
			console.error("[wechat] dispatch message failed:", err);
		}
	}

	private statePath(): string {
		const dir = this.plugin.manifest.dir ?? "";
		return dir ? `${dir}/${STATE_FILE}` : STATE_FILE;
	}

	private async loadState(): Promise<void> {
		try {
			const adapter = this.plugin.app.vault.adapter;
			if (await adapter.exists(this.statePath())) {
				const parsed = JSON.parse(await adapter.read(this.statePath())) as {
					getUpdatesBuf?: string;
				};
				this.getUpdatesBuf = parsed.getUpdatesBuf ?? "";
			}
		} catch (err) {
			console.warn("[wechat] load state failed:", err);
		}
	}

	private async persistState(): Promise<void> {
		try {
			await this.plugin.app.vault.adapter.write(
				this.statePath(),
				JSON.stringify({ getUpdatesBuf: this.getUpdatesBuf }),
			);
		} catch (err) {
			console.warn("[wechat] persist state failed:", err);
		}
	}

	private async clearState(): Promise<void> {
		this.getUpdatesBuf = "";
		try {
			const adapter = this.plugin.app.vault.adapter;
			if (await adapter.exists(this.statePath())) {
				await adapter.remove(this.statePath());
			}
		} catch (err) {
			console.warn("[wechat] clear state failed:", err);
		}
	}
}
