/**
 * Composer 语音录制控制器：getUserMedia + MediaRecorder。
 *
 * 桌面 Electron 录 audio/webm（opus）；iOS WebView 录 audio/mp4。
 * 运行时不支持或权限被拒由调用方通过异常提示用户。
 */

/** 探测当前环境可用的录音容器，返回 [mimeType, 扩展名]；不支持返回 null。 */
export function pickRecordingFormat(): { mimeType: string; ext: string } | null {
	if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) {
		return null;
	}
	if (MediaRecorder.isTypeSupported("audio/webm")) {
		return { mimeType: "audio/webm", ext: "webm" };
	}
	if (MediaRecorder.isTypeSupported("audio/mp4")) {
		return { mimeType: "audio/mp4", ext: "m4a" };
	}
	return null;
}

export class VoiceRecorder {
	private recorder: MediaRecorder | null = null;
	private stream: MediaStream | null = null;
	private chunks: Blob[] = [];
	private stoppedAt = 0;

	get isRecording(): boolean {
		return this.recorder?.state === "recording";
	}

	get elapsedMs(): number {
		return this.stoppedAt ? this.stoppedAt - this.startedAt : Date.now() - this.startedAt;
	}

	private startedAt = 0;

	private session: symbol | null = null;

	get busy(): boolean {
		return this.session !== null;
	}

	async start(): Promise<boolean> {
		if (this.busy) return false;
		const format = pickRecordingFormat();
		if (!format) throw new Error("unsupported");
		const session = this.session = Symbol();
		try {
			const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
			if (session !== this.session) {
				for (const track of stream.getTracks()) track.stop();
				return false;
			}
			this.stream = stream;
			const recorder = this.recorder = new MediaRecorder(stream, { mimeType: format.mimeType });
			recorder.ondataavailable = (event) => {
				if (this.session === session && event.data.size > 0) this.chunks.push(event.data);
			};
			recorder.onerror = () => {
				if (this.session === session) this.cleanup();
			};
			for (const track of stream.getTracks()) {
				track.onended = () => {
					if (this.session === session && this.recorder?.state === "inactive") {
						this.cleanup();
					}
				};
			}
			this.startedAt = Date.now();
			this.stoppedAt = 0;
			recorder.start(500);
			return true;
		} catch (error) {
			if (session !== this.session) return false;
			this.cleanup();
			throw error;
		}
	}

	/** 停止录音并返回完整音频数据；未在录音或无数据返回 null。 */
	async stop(): Promise<{ buffer: ArrayBuffer; ext: string } | null> {
		const recorder = this.recorder;
		const session = this.session;
		if (!recorder || recorder.state === "inactive") {
			if (session !== null && session === this.session) this.cleanup();
			return null;
		}
		this.stoppedAt = Date.now();
		try {
			await new Promise<void>((resolve) => {
				let settled = false;
				const done = () => {
					if (settled) return;
					settled = true;
					resolve();
				};
				recorder.onstop = done;
				recorder.onerror = done;
				try {
					recorder.stop();
				} catch {
					done();
				}
			});
			if (session !== this.session) return null;
			const blob = new Blob(this.chunks, { type: recorder.mimeType });
			if (!blob.size) return null;
			return { buffer: await blob.arrayBuffer(), ext: blob.type.includes("mp4") ? "m4a" : "webm" };
		} finally {
			if (session === this.session) this.cleanup();
		}
	}

	/** 放弃录音并释放麦克风。 */
	cancel(): void {
		try {
			if (this.recorder && this.recorder.state !== "inactive") {
				this.recorder.stop();
			}
		} catch {
			// 忽略
		}
		this.cleanup();
	}

	private cleanup(): void {
		this.session = null;
		this.stream?.getTracks().forEach((track) => track.stop());
		this.stream = null;
		this.recorder = null;
		this.chunks = [];
	}
}
