/**
 * 扫码登录弹窗：申请二维码 → 长轮询扫码状态 → 处理验证码 / IDC 重定向 / 过期重取。
 */

import type { App } from "obsidian";
import { Modal, Setting } from "obsidian";
import qrcode from "qrcode-generator";
import { isZhLocale } from "../i18n";
import { fetchBotQrcode, pollQrcodeStatus } from "./ilink";
import { abortableSleep } from "./transport";

/** 用 qrcode-generator 把内容画到 canvas（替代 qrcode 包，体积缩小约 8 倍）。 */
function drawQrToCanvas(canvas: HTMLCanvasElement, content: string, size = 220, margin = 2): void {
	const qr = qrcode(0, "M");
	qr.addData(content);
	qr.make();
	const count = qr.getModuleCount();
	const scale = Math.max(1, Math.floor(size / (count + margin * 2)));
	const dim = scale * (count + margin * 2);
	canvas.width = dim;
	canvas.height = dim;
	const ctx = canvas.getContext("2d");
	if (!ctx) {
		return;
	}
	ctx.fillStyle = "#ffffff";
	ctx.fillRect(0, 0, dim, dim);
	ctx.fillStyle = "#000000";
	for (let row = 0; row < count; row += 1) {
		for (let col = 0; col < count; col += 1) {
			if (qr.isDark(row, col)) {
				ctx.fillRect((margin + col) * scale, (margin + row) * scale, scale, scale);
			}
		}
	}
}

export interface QrLoginSuccess {
	botToken: string;
	baseUrl: string;
}

function tr(zh: string, en: string): string {
	return isZhLocale() ? zh : en;
}

const sleep = abortableSleep;

export class WechatQrLoginModal extends Modal {
	private readonly abort = new AbortController();
	private statusEl!: HTMLElement;
	private canvas!: HTMLCanvasElement;
	private verifyContainer!: HTMLElement;
	private retryContainer!: HTMLElement;
	private verifyInput!: HTMLInputElement;
	private verifyBuilt = false;
	private retryBuilt = false;
	private verifyCode = "";
	private pendingVerifyResolve: ((code: string | null) => void) | null = null;
	private pollBase: string | undefined;
	private finished = false;
	private running = false;

	constructor(
		app: App,
		private clientVersion: string,
		private existingToken: string,
		private onSuccess: (result: QrLoginSuccess) => void | Promise<void>,
	) {
		super(app);
	}

	onOpen(): void {
		this.titleEl.setText(tr("微信扫码登录", "WeChat QR login"));
		this.contentEl.empty();

		this.statusEl = this.contentEl.createEl("p", { cls: "memos-qr-login-status" });

		const holder = this.contentEl.createDiv({ cls: "memos-qr-login-holder" });
		this.canvas = holder.createEl("canvas");

		this.verifyContainer = this.contentEl.createDiv();
		this.verifyContainer.hide();

		this.retryContainer = this.contentEl.createDiv();
		this.retryContainer.hide();

		const hint = this.contentEl.createEl("p", { cls: "memos-qr-login-hint" });
		hint.addClass("mod-muted");
		hint.setText(
			tr(
				"打开微信扫一扫，扫描二维码并在手机上确认",
				"Open WeChat, scan the QR code and confirm on your phone",
			),
		);

		void this.run();
	}

	onClose(): void {
		this.abort.abort();
		this.resolvePendingVerify(null);
	}

	private setStatus(text: string): void {
		this.statusEl.setText(text);
	}

	private showRetryButton(): void {
		if (!this.retryBuilt) {
			this.retryBuilt = true;
			new Setting(this.retryContainer).addButton((button) => {
				button.setButtonText(tr("重试", "Retry"));
				button.setCta();
				button.onClick(() => {
					this.retryContainer.hide();
					void this.run();
				});
			});
		}
		this.retryContainer.show();
	}

	private async run(): Promise<void> {
		if (this.running || this.finished || this.abort.signal.aborted) return;
		this.running = true;
		this.retryContainer.hide();
		try {
			while (!this.abort.signal.aborted && !this.finished) {
				const outcome = await this.oneRound();
				if (outcome === "stop" || this.finished || this.abort.signal.aborted) {
					break;
				}
				// 二维码过期后，稍候重新申请
				await sleep(2_000, this.abort.signal);
			}
		} catch (err) {
			if (!this.abort.signal.aborted) {
				console.error("[wechat] qr login failed:", err);
				const detail = err instanceof Error ? err.message : String(err);
				this.setStatus(
					tr(`登录过程出错：${detail}`, `Login error: ${detail}`),
				);
				this.showRetryButton();
			}
		} finally {
			this.running = false;
		}
	}

	/** 一轮：申请二维码并轮询到过期/成功/阻断为止。 */
	private async oneRound(): Promise<"refresh" | "stop"> {
		this.setStatus(tr("正在获取二维码…", "Fetching QR code…"));
		const qr = await fetchBotQrcode(
			this.clientVersion,
			this.existingToken ? [this.existingToken] : [],
			this.abort.signal,
		);
		if (this.abort.signal.aborted) {
			return "stop";
		}
		drawQrToCanvas(this.canvas, qr.qrcode_img_content);
		this.setStatus(tr("请使用微信扫一扫", "Scan with WeChat"));
		this.pollBase = undefined;
		this.verifyCode = "";
		this.verifyContainer.hide();

		let fastRetries = 0;
		while (!this.abort.signal.aborted && !this.finished) {
			const startedAt = Date.now();
			const codeToSend = this.verifyCode || undefined;
			this.verifyCode = "";
			const resp = await pollQrcodeStatus(this.clientVersion, qr.qrcode, {
				baseUrl: this.pollBase,
				verifyCode: codeToSend,
				signal: this.abort.signal,
			});
			const elapsed = Date.now() - startedAt;

			switch (resp.status) {
				case "wait":
				case "scaned":
					if (resp.status === "scaned") {
						this.setStatus(tr("已扫码，请在手机上确认", "Scanned, confirm on your phone"));
					}
					if (elapsed < 1_000) {
						fastRetries = Math.min(fastRetries + 1, 4);
						const delay = Math.min(10_000, 1_000 * (2 ** (fastRetries - 1)));
						await sleep(delay, this.abort.signal);
					} else {
						fastRetries = 0;
					}
					break;
				case "scaned_but_redirect":
					fastRetries = 0;
					if (resp.redirect_host) {
						this.pollBase = `https://${resp.redirect_host}`;
					}
					break;
				case "need_verifycode": {
					fastRetries = 0;
					const submitted = await this.waitForVerifyCode();
					if (!submitted || this.abort.signal.aborted) {
						return "stop";
					}
					this.verifyCode = submitted;
					break;
				}
				case "verify_code_blocked":
					this.verifyCode = "";
					this.verifyContainer.hide();
					this.setStatus(
						tr("验证码尝试过于频繁，请稍后重新扫码", "Too many verify attempts, rescan later"),
					);
					this.showRetryButton();
					return "stop";
				case "expired":
					this.setStatus(tr("二维码已过期，正在刷新…", "QR code expired, refreshing…"));
					return "refresh";
				case "confirmed":
				case "binded_redirect": {
					const token = (resp.bot_token ?? this.existingToken).trim();
					if (!token) {
						this.setStatus(tr("登录失败：未获取到凭证", "Login failed: no token returned"));
						this.showRetryButton();
						return "stop";
					}
					this.finished = true;
					this.setStatus(tr("登录成功", "Logged in"));
					void this.onSuccess({ botToken: token, baseUrl: (resp.baseurl ?? "").trim() });
					this.close();
					return "stop";
				}
				default:
					await sleep(2_000, this.abort.signal);
					break;
			}
		}
		return "stop";
	}

	private waitForVerifyCode(): Promise<string | null> {
		this.showVerifyInput();
		return new Promise<string | null>((resolve) => {
			if (this.abort.signal.aborted) {
				resolve(null);
				return;
			}
			const onAbort = () => this.resolvePendingVerify(null);
			this.abort.signal.addEventListener("abort", onAbort, { once: true });
			this.pendingVerifyResolve = (code) => {
				this.abort.signal.removeEventListener("abort", onAbort);
				this.pendingVerifyResolve = null;
				resolve(code);
			};
		});
	}

	private resolvePendingVerify(code: string | null): void {
		const resolve = this.pendingVerifyResolve;
		if (resolve) resolve(code);
	}

	private showVerifyInput(): void {
		if (!this.verifyBuilt) {
			this.verifyBuilt = true;
			new Setting(this.verifyContainer)
				.setName(tr("验证码", "Verify code"))
				.addText((text) => {
					this.verifyInput = text.inputEl;
					this.verifyInput.addEventListener("keydown", (event) => {
						if (event.key === "Enter") {
							event.preventDefault();
							this.submitVerifyCode();
						}
					});
				})
				.addButton((button) => {
					button.setButtonText(tr("提交", "Submit"));
					button.onClick(() => this.submitVerifyCode());
				});
		}
		this.verifyInput.value = "";
		this.setStatus(tr("需要验证码，请输入后提交", "Verify code required"));
		this.verifyContainer.show();
		this.verifyInput?.focus();
	}

	private submitVerifyCode(): void {
		const code = this.verifyInput.value.trim();
		if (!code) {
			return;
		}
		this.verifyContainer.hide();
		this.setStatus(tr("正在验证…", "Verifying…"));
		this.resolvePendingVerify(code);
	}
}
