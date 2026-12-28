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
import * as silk from "./silk";
import { abortableSleep, createNodeWechatTransport, type WechatTransport } from "./transport";
import type { WeixinMessage } from "./types";

const STATE_FILE = "wechat-state.json";
const RETRY_BASE_DELAY_MS = 2_000;
const RETRY_MAX_DELAY_MS = 60_000;
const PAUSE_POLL_MS = 30_000;
const MAX_PROCESSED_MESSAGE_IDS = 500;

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
	private activeLoginModal: WechatQrLoginModal | null = null;
	private stateWriteChain: Promise<void> = Promise.resolve();
	private recentMessageIds = new Set<string>();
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
		this.pausedUntil = 0;
		this.staleNoticeAt = 0;
		const abort = new AbortController();
		this.abort = abort;
		await this.loadState();
		if (!this.running || this.abort !== abort || abort.signal.aborted) {
			return;
		}
		new Notice(t("notices.wechatStarted"));
		void this.loop(abort.signal);
	}

	async stop(options: { notify?: boolean } = {}): Promise<void> {
		this.running = false;
		this.abort?.abort();
		this.abort = null;
		this.activeLoginModal?.close();
		this.activeLoginModal = null;
		silk.disposeSilkWasm?.();
		if (options.notify && this.transport.isAvailable() && this.wechat.botToken.trim()) {
			await this.transport.notifyStop(this.clientOptions).catch(() => undefined);
		}
	}

	/** 打开扫码登录弹窗；成功后保存凭证并重启接收循环。 */
	openLogin(): void {
		if (!this.transport.isAvailable()) {
			new Notice(t("notices.wechatDesktopOnly"));
			return;
		}
		this.activeLoginModal?.close();
		const modal = new WechatQrLoginModal(
			this.plugin.app,
			this.plugin.manifest.version,
			this.wechat.botToken,
			async (result) => {
				if (this.activeLoginModal === modal) {
					this.activeLoginModal = null;
				}
				await this.stop();
				this.wechat.botToken = result.botToken;
				this.wechat.baseUrl = result.baseUrl;
				this.pausedUntil = 0;
				this.staleNoticeAt = 0;
				this.agent = null;
				this.recentMessageIds.clear();
				await this.clearState();
				await this.plugin.saveSettings();
				this.plugin.refreshSettingTab();
				new Notice(t("notices.wechatLoginSuccess"));
				await this.start();
			},
		);
		this.activeLoginModal = modal;
		modal.open();
	}

	/** 登出：停止接收、清凭证与游标。 */
	async logout(): Promise<void> {
		await this.stop({ notify: true });
		this.wechat.botToken = "";
		this.wechat.baseUrl = "";
		this.pausedUntil = 0;
		this.staleNoticeAt = 0;
		this.getUpdatesBuf = "";
		this.agent = null;
		this.recentMessageIds.clear();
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
				getTargetNotePath: (timestamp) => this.plugin.entryStore?.getTodayDailyNotePath?.(timestamp) ?? "",
				captureMemo: (content, options) => this.plugin.coordinator.captureMemo(content, options),
				undoCapturedMemo: (capture) => this.plugin.coordinator.undoCapturedMemo(capture),
			};
			this.agent = new WechatAgent({
				sink,
				wechat: this.wechat,
				transport: this.transport,
			});
		}
		return this.agent;
	}

	private computeRetryDelay(consecutiveErrors: number): number {
		const exp = Math.min(consecutiveErrors - 1, 5);
		return Math.min(RETRY_MAX_DELAY_MS, RETRY_BASE_DELAY_MS * (2 ** exp));
	}

	private rememberMessageKey(msg: WeixinMessage): boolean {
		const key = msg.message_id !== undefined
			? `id:${msg.message_id}`
			: msg.seq !== undefined
				? `seq:${msg.seq}`
				: null;
		if (!key) return true;
		if (this.recentMessageIds.has(key)) return false;
		this.recentMessageIds.add(key);
		if (this.recentMessageIds.size > MAX_PROCESSED_MESSAGE_IDS) {
			const oldest = this.recentMessageIds.values().next().value;
			if (oldest !== undefined) this.recentMessageIds.delete(oldest);
		}
		return true;
	}

	private async loop(signal: AbortSignal): Promise<void> {
		const agent = this.getOrCreateAgent();
		let consecutiveErrors = 0;

		while (this.running && !signal.aborted) {
			if (this.nowFn() < this.pausedUntil) {
				await this.sleepFn(PAUSE_POLL_MS, signal);
				continue;
			}

			const snapshotClient = this.clientOptions;
			let resp;
			try {
				resp = await this.transport.getUpdates({
					...snapshotClient,
					getUpdatesBuf: this.getUpdatesBuf,
					signal,
				});
			} catch (err) {
				if (!this.running || signal.aborted) {
					break;
				}
				consecutiveErrors += 1;
				console.warn("[wechat] getupdates failed, retrying:", err);
				await this.sleepFn(this.computeRetryDelay(consecutiveErrors), signal);
				continue;
			}

			if (resp.errcode === STALE_TOKEN_ERRCODE) {
				consecutiveErrors = 0;
				const now = this.nowFn();
				this.pausedUntil = now + SESSION_PAUSE_MS;
				if (now - this.staleNoticeAt > SESSION_PAUSE_MS) {
					this.staleNoticeAt = now;
					new Notice(t("notices.wechatTokenStale"));
				}
				continue;
			}
			if ((resp.ret !== undefined && resp.ret !== 0) || (resp.errcode !== undefined && resp.errcode !== 0)) {
				consecutiveErrors += 1;
				console.warn(`[wechat] getupdates ret=${resp.ret ?? 0} errcode=${resp.errcode ?? 0} ${resp.errmsg ?? ""}`);
				await this.sleepFn(this.computeRetryDelay(consecutiveErrors), signal);
				continue;
			}
			consecutiveErrors = 0;

			let abortedMidBatch = false;
			for (const msg of resp.msgs ?? []) {
				if (!this.running || signal.aborted) {
					abortedMidBatch = true;
					break;
				}
				if (!this.rememberMessageKey(msg)) {
					continue;
				}
				await this.dispatch(msg, agent, snapshotClient, signal);
				if (!this.running || signal.aborted) {
					abortedMidBatch = true;
					break;
				}
			}

			if (
				!abortedMidBatch &&
				this.running &&
				!signal.aborted &&
				typeof resp.get_updates_buf === "string" &&
				resp.get_updates_buf &&
				resp.get_updates_buf !== this.getUpdatesBuf
			) {
				this.getUpdatesBuf = resp.get_updates_buf;
				await this.persistState();
			}
		}
	}

	private async dispatch(
		msg: WeixinMessage,
		agent: WechatAgent,
		client: { baseUrl: string; botToken: string; clientVersion: string },
		signal: AbortSignal,
	): Promise<void> {
		try {
			const reply = await agent.handle(msg, signal);
			if (!reply || !msg.from_user_id || signal.aborted || !this.running) {
				return;
			}
			await this.transport.sendTextMessage({
				...client,
				to: msg.from_user_id,
				text: reply,
				contextToken: msg.context_token,
				signal,
			});
		} catch (err) {
			if (signal.aborted || (err instanceof Error && err.name === "AbortError")) {
				return;
			}
			console.error("[wechat] dispatch message failed:", err);
		}
	}

	private statePath(): string {
		const dir = this.plugin.manifest.dir ?? "";
		return dir ? `${dir}/${STATE_FILE}` : STATE_FILE;
	}

	private enqueueStateOp(op: () => Promise<void>): Promise<void> {
		const next = this.stateWriteChain.then(op, op);
		this.stateWriteChain = next.catch(() => undefined);
		return next;
	}

	private async loadState(): Promise<void> {
		await this.stateWriteChain;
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

	private persistState(): Promise<void> {
		const bufToSave = this.getUpdatesBuf;
		return this.enqueueStateOp(async () => {
			try {
				await this.plugin.app.vault.adapter.write(
					this.statePath(),
					JSON.stringify({ getUpdatesBuf: bufToSave }),
				);
			} catch (err) {
				console.warn("[wechat] persist state failed:", err);
			}
		});
	}

	private clearState(): Promise<void> {
		this.getUpdatesBuf = "";
		return this.enqueueStateOp(async () => {
			try {
				const adapter = this.plugin.app.vault.adapter;
				if (await adapter.exists(this.statePath())) {
					await adapter.remove(this.statePath());
				}
			} catch (err) {
				console.warn("[wechat] clear state failed:", err);
			}
		});
	}
}
