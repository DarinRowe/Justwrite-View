/**
 * 入站媒体处理：CDN 下载 → AES-128-ECB 解密 → 保存到 vault 附件目录。
 */

import type { App, TFile } from "obsidian";
import { normalizePath, TFile as TFileClass } from "obsidian";
import { aesEcbDecrypt, parseAesKey } from "./crypto";
import { CDN_BASE_URL } from "./ilink";
import { silkToWav } from "./silk";
import { createNodeWechatTransport, detectImageFormat, type WechatTransport } from "./transport";
import { MessageItemType } from "./types";
import type { MessageItem } from "./types";
import { buildAttachmentEmbedLink } from "../utils/embed";

const MEDIA_MAX_BYTES = 100 * 1024 * 1024;

/** voice_item.encode_type：5=amr（罕见，无法播放仅留存）。 */
const VOICE_ENCODE_AMR = 5;
/** voice_item.encode_type：7=mp3（可直接播放）。 */
const VOICE_ENCODE_MP3 = 7;

export interface SavedMedia {
	file: TFile;
	embedLink: string;
}

function buildCdnUrl(encryptedQueryParam: string): string {
	return `${CDN_BASE_URL}/download?encrypted_query_param=${encodeURIComponent(encryptedQueryParam)}`;
}

/** 按魔数识别图片扩展名（复用 transport.detectImageFormat，未知格式兜底 png）。 */
export function detectImageExt(buf: Buffer): string {
	return detectImageFormat(buf) ?? "png";
}

function sanitizeFileName(name: string): string {
	return name.replace(/[\\/:*?"<>|#^[\]]/g, "_").trim().slice(0, 200);
}

function formatStamp(date: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

/** 在指定目录（或库默认附件位置）落盘二进制附件，返回 TFile。 */
export async function saveBinaryAttachment(
	app: App,
	fileName: string,
	data: ArrayBuffer | Buffer,
	folderOverride: string,
	sourcePath = "",
): Promise<TFile> {
	if (data.byteLength > MEDIA_MAX_BYTES) {
		throw new Error(`附件超过 100MB 限制: ${fileName}`);
	}

	const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data);
	let targetPath = "";
	const folder = folderOverride.trim();
	if (folder) {
		await app.vault.createFolder(normalizePath(folder)).catch(() => undefined);
		targetPath = normalizePath(`${folder}/${fileName}`);
	} else if (typeof app.fileManager?.getAvailablePathForAttachment === "function") {
		targetPath = await app.fileManager.getAvailablePathForAttachment(fileName, sourcePath);
	} else {
		targetPath = normalizePath(fileName);
	}

	// 同名去重（仅在文件名部分拆分扩展名，避免目录名里的点号破坏路径）
	if (app.vault.getAbstractFileByPath(targetPath)) {
		const slash = targetPath.lastIndexOf("/");
		const dot = targetPath.lastIndexOf(".");
		const hasExt = dot > slash + 1;
		const base = hasExt ? targetPath.slice(0, dot) : targetPath;
		const ext = hasExt ? targetPath.slice(dot) : "";
		let n = 1;
		while (app.vault.getAbstractFileByPath(`${base}-${n}${ext}`)) {
			n += 1;
		}
		targetPath = `${base}-${n}${ext}`;
	}

	// createBinary 要求 ArrayBuffer；Buffer 可能指向共享池，必须复制独立副本
	const arrayBuffer = new ArrayBuffer(buffer.byteLength);
	new Uint8Array(arrayBuffer).set(buffer);
	return app.vault.createBinary(targetPath, arrayBuffer);
}

/** 下载并解密 CDN 媒体，返回明文 Buffer。 */
async function downloadDecrypted(
	encryptQueryParam: string,
	aesKeyBase64: string | undefined,
	fullUrl: string | undefined,
	label: string,
	transport: Pick<WechatTransport, "getBuffer">,
	signal?: AbortSignal,
): Promise<Buffer> {
	const url = fullUrl ?? buildCdnUrl(encryptQueryParam);
	const encrypted = await transport.getBuffer(url, {
		timeoutMs: 60_000,
		followRedirects: 5,
		maxBytes: MEDIA_MAX_BYTES,
		signal,
	});
	if (!aesKeyBase64) {
		return encrypted;
	}
	const key = parseAesKey(aesKeyBase64, label);
	return aesEcbDecrypt(encrypted, key);
}

export interface MediaHandlerContext {
	app: App;
	attachmentFolder: string;
	/** 附件嵌入风格，与插件设置一致。 */
	embedStyle: "wikilink" | "markdown";
	/** memo 所在文件（用于计算相对路径）。 */
	sourcePath: string;
	/** 可注入传输适配器；省略时默认使用 Node HTTPS 适配器。 */
	transport?: Pick<WechatTransport, "getBuffer">;
	/** 中止信号（插件停止/卸载时中止下载与写盘）。 */
	signal?: AbortSignal;
}

/**
 * 处理单个媒体 item：下载解密并保存，返回可用于 memo 正文的嵌入链接。
 * 任何失败都返回 null（不阻断其他消息处理）。
 */
export async function handleMediaItem(
	item: MessageItem,
	messageTime: Date,
	ctx: MediaHandlerContext,
): Promise<SavedMedia | null> {
	const transport = ctx.transport ?? createNodeWechatTransport();
	const signal = ctx.signal;
	try {
		if (signal?.aborted) {
			return null;
		}
		if (item.type === MessageItemType.IMAGE) {
			const img = item.image_item;
			if (!img?.media || (!img.media.encrypt_query_param && !img.media.full_url)) {
				return null;
			}
			// image_item.aeskey 是 hex 字符串，优先于 media.aes_key
			const aesKeyBase64 = img.aeskey
				? Buffer.from(img.aeskey, "hex").toString("base64")
				: img.media.aes_key;
			const buf = await downloadDecrypted(
				img.media.encrypt_query_param ?? "",
				aesKeyBase64,
				img.media.full_url,
				"image",
				transport,
				signal,
			);
			if (signal?.aborted) return null;
			const name = `WeChat-${formatStamp(messageTime)}.${detectImageExt(buf)}`;
			const file = await saveBinaryAttachment(ctx.app, name, buf, ctx.attachmentFolder, ctx.sourcePath);
			return { file, embedLink: buildAttachmentEmbedLink(file, ctx.sourcePath, ctx.embedStyle).trim() };
		}

		if (item.type === MessageItemType.VOICE) {
			const voice = item.voice_item;
			if (!voice?.media || (!voice.media.encrypt_query_param && !voice.media.full_url)) {
				return null;
			}
			const buf = await downloadDecrypted(
				voice.media.encrypt_query_param ?? "",
				voice.media.aes_key,
				voice.media.full_url,
				"voice",
				transport,
				signal,
			);
			if (signal?.aborted) return null;
			// 按编码分派：mp3 可直接播放；silk（主流）转码 WAV；
			// 转码失败或 amr 等罕见格式回退保留原始附件
			const stamp = formatStamp(messageTime);
			let name: string;
			let data: Buffer = buf;
			if (voice.encode_type === VOICE_ENCODE_MP3) {
				name = `WeChat-${stamp}.mp3`;
			} else if (voice.encode_type !== VOICE_ENCODE_AMR) {
				const wav = await silkToWav(buf);
				if (signal?.aborted) return null;
				if (wav) {
					name = `WeChat-${stamp}.wav`;
					data = wav;
				} else {
					name = `WeChat-${stamp}.silk`;
				}
			} else {
				name = `WeChat-${stamp}.amr`;
			}
			const file = await saveBinaryAttachment(ctx.app, name, data, ctx.attachmentFolder, ctx.sourcePath);
			return { file, embedLink: buildAttachmentEmbedLink(file, ctx.sourcePath, ctx.embedStyle).trim() };
		}

		if (item.type === MessageItemType.FILE) {
			const fileItem = item.file_item;
			if (!fileItem?.media || (!fileItem.media.encrypt_query_param && !fileItem.media.full_url)) {
				return null;
			}
			const buf = await downloadDecrypted(
				fileItem.media.encrypt_query_param ?? "",
				fileItem.media.aes_key,
				fileItem.media.full_url,
				"file",
				transport,
				signal,
			);
			if (signal?.aborted) return null;
			const rawName = sanitizeFileName(fileItem.file_name ?? "");
			const name = rawName ? `WeChat-${formatStamp(messageTime)}-${rawName}` : `WeChat-${formatStamp(messageTime)}.bin`;
			const file = await saveBinaryAttachment(ctx.app, name, buf, ctx.attachmentFolder, ctx.sourcePath);
			return { file, embedLink: `[[${file.path}|${file.basename || file.name}]]` };
		}

		if (item.type === MessageItemType.VIDEO) {
			const video = item.video_item;
			if (!video?.media || (!video.media.encrypt_query_param && !video.media.full_url)) {
				return null;
			}
			const buf = await downloadDecrypted(
				video.media.encrypt_query_param ?? "",
				video.media.aes_key,
				video.media.full_url,
				"video",
				transport,
				signal,
			);
			if (signal?.aborted) return null;
			const name = `WeChat-${formatStamp(messageTime)}.mp4`;
			const file = await saveBinaryAttachment(ctx.app, name, buf, ctx.attachmentFolder, ctx.sourcePath);
			return { file, embedLink: buildAttachmentEmbedLink(file, ctx.sourcePath, ctx.embedStyle).trim() };
		}

		return null;
	} catch (err) {
		if (signal?.aborted || (err instanceof Error && err.name === "AbortError")) {
			return null;
		}
		console.error("[wechat] media download failed:", err);
		return null;
	}
}

export { TFileClass };
