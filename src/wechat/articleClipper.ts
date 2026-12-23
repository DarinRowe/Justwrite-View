/**
 * 网页文章剪藏编排：通过注入的 WechatTransport 抓取文章页与远程图片，
 * 委派纯模块 articleExtractor 提取正文并组装笔记，最后写入 Obsidian Vault。
 */

import type { App, TFile } from "obsidian";
import { normalizePath } from "obsidian";
import {
	buildArticleNoteMarkdown,
	extractArticleDocument,
	formatArticleDateTime,
	sanitizeArticleFileName,
} from "./articleExtractor";
import { saveBinaryAttachment } from "./media";
import { createNodeWechatTransport, detectImageFormat, type WechatTransport } from "./transport";

const MAX_ARTICLE_IMAGES = 50;
const IMAGE_DOWNLOAD_TIMEOUT_MS = 30_000;
const IMAGE_DOWNLOAD_CONCURRENCY = 4;
const ARTICLE_HTML_MAX_BYTES = 10 * 1024 * 1024;
const ARTICLE_IMAGE_MAX_BYTES = 25 * 1024 * 1024;

/** 图片下载用的请求头：无 UA 会被图床（尤其 mmbiz.qpic.cn）拒绝，导致全部下载失败。 */
const IMAGE_DOWNLOAD_HEADERS: Record<string, string> = {
	"User-Agent":
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
	Accept: "image/avif,image/webp,image/png,image/*;q=0.8,*/*;q=0.5",
};

/** 按图床域名构造下载请求头：微信图床要求微信域 Referer（或不发送 Referer）。 */
function imageDownloadHeaders(url: string): Record<string, string> {
	if (/(^|\.)mmbiz\.qpic\.cn$/i.test(new URL(url).hostname)) {
		return { ...IMAGE_DOWNLOAD_HEADERS, Referer: "https://mp.weixin.qq.com/" };
	}
	return IMAGE_DOWNLOAD_HEADERS;
}

/** 文章页抓取用的浏览器请求头：无 UA 会被微信风控判定为异常环境，返回验证页。 */
const ARTICLE_FETCH_HEADERS: Record<string, string> = {
	"User-Agent":
		"Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
	Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
	"Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
};

export interface ClipContext {
	app: App;
	/** 文章笔记保存目录。 */
	articleFolder: string;
	/** 图片本地化时的附件目录；空 = 库默认附件位置。 */
	attachmentFolder: string;
	localiseImages: boolean;
	/** 可注入传输适配器；省略时默认使用 Node HTTPS 适配器。 */
	transport?: Pick<WechatTransport, "getText" | "getBuffer">;
	/** 中止信号（停止/卸载时中止抓取和写盘）。 */
	signal?: AbortSignal;
}

export interface ClipResult {
	file: TFile;
	title: string;
	author: string;
	publishTime: string | null;
	imageCount: number;
}

function createAbortError(): Error {
	const err = new Error("aborted");
	err.name = "AbortError";
	return err;
}

function encodeMarkdownPath(path: string): string {
	return path
		.replace(/\\/g, "/")
		.split("/")
		.map((segment) => encodeURIComponent(segment).replace(/[()]/g, (ch) => (ch === "(" ? "%28" : "%29")))
		.join("/");
}

/** 把正文里的远程图片并发下载到本地并替换图片链接。 */
async function localiseImages(
	markdown: string,
	ctx: ClipContext,
	transport: Pick<WechatTransport, "getBuffer">,
	stamp: string,
	sourcePath: string,
): Promise<{ markdown: string; count: number }> {
	const urlRe = /!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g;
	const urls: string[] = [];
	const seen = new Set<string>();
	let match: RegExpExecArray | null;
	while ((match = urlRe.exec(markdown)) !== null) {
		const url = match[2];
		if (url && !seen.has(url)) {
			seen.add(url);
			urls.push(url);
		}
	}
	if (!urls.length) {
		return { markdown, count: 0 };
	}

	const targets = urls.slice(0, MAX_ARTICLE_IMAGES);
	const replacements = new Map<string, string>();
	let nextIndex = 0;
	let savedCount = 0;

	const worker = async (): Promise<void> => {
		while (nextIndex < targets.length && !ctx.signal?.aborted) {
			const current = nextIndex++;
			const url = targets[current]!;
			try {
				const data = await transport.getBuffer(url, {
					timeoutMs: IMAGE_DOWNLOAD_TIMEOUT_MS,
					followRedirects: 3,
					headers: imageDownloadHeaders(url),
					maxBytes: ARTICLE_IMAGE_MAX_BYTES,
					signal: ctx.signal,
				});
				if (ctx.signal?.aborted) return;
				const ext = detectImageFormat(data);
				if (!ext) {
					throw new Error(`响应不是图片（${data.length} 字节，可能被图床拦截）`);
				}
				const seq = ++savedCount;
				const name = `Article-${stamp}-${seq}.${ext}`;
				const file = await saveBinaryAttachment(ctx.app, name, data, ctx.attachmentFolder, sourcePath);
				replacements.set(url, encodeMarkdownPath(file.path));
			} catch (err) {
				if (ctx.signal?.aborted || (err instanceof Error && err.name === "AbortError")) return;
				console.warn("[wechat] article image download failed:", url, err);
			}
		}
	};

	await Promise.all(
		Array.from({ length: Math.min(IMAGE_DOWNLOAD_CONCURRENCY, targets.length) }, () => worker()),
	);
	if (ctx.signal?.aborted) {
		throw createAbortError();
	}

	// 只替换图片标记，不改动普通 [text](url) 链接；未下载成功的图片降级为可点击链接。
	const next = markdown.replace(/!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g, (_m, alt: string, url: string) => {
		const localPath = replacements.get(url);
		if (localPath) {
			return `![${alt}](${localPath})`;
		}
		return `[${alt || "图片"}](${url})`;
	});
	return { markdown: next, count: replacements.size };
}

/** 抓取并保存文章（公众号或普通网页），返回保存结果。 */
export async function clipWechatArticle(url: string, ctx: ClipContext): Promise<ClipResult> {
	if (ctx.signal?.aborted) {
		throw createAbortError();
	}
	const transport = ctx.transport ?? createNodeWechatTransport();
	const { status, text } = await transport.getText(url, {
		timeoutMs: 30_000,
		followRedirects: 5,
		headers: ARTICLE_FETCH_HEADERS,
		maxBytes: ARTICLE_HTML_MAX_BYTES,
		signal: ctx.signal,
	});
	if (ctx.signal?.aborted) {
		throw createAbortError();
	}
	if (status < 200 || status >= 400 || !text) {
		throw new Error(`文章页请求失败 (HTTP ${status})`);
	}

	const extracted = extractArticleDocument(text);
	const dateBase = extracted.publishTime?.slice(0, 10) ?? formatArticleDateTime(new Date()).slice(0, 10);
	const safeTitle = sanitizeArticleFileName(extracted.title).slice(0, 60) || "未命名文章";
	const folder = ctx.articleFolder.trim();
	if (folder) {
		await ctx.app.vault.createFolder(normalizePath(folder)).catch(() => undefined);
	}

	const baseName = `${dateBase}-${safeTitle}`;
	let targetPath = normalizePath(folder ? `${folder}/${baseName}.md` : `${baseName}.md`);
	if (ctx.app.vault.getAbstractFileByPath(targetPath)) {
		let n = 1;
		while (ctx.app.vault.getAbstractFileByPath(normalizePath(folder ? `${folder}/${baseName}-${n}.md` : `${baseName}-${n}.md`))) {
			n += 1;
		}
		targetPath = normalizePath(folder ? `${folder}/${baseName}-${n}.md` : `${baseName}-${n}.md`);
	}

	let markdown = extracted.markdown;
	let imageCount = 0;
	if (ctx.localiseImages) {
		const stamp = extracted.publishTime?.replace(/[-: ]/g, "").slice(0, 8)
			?? formatArticleDateTime(new Date()).replace(/[-: ]/g, "").slice(0, 8);
		const localised = await localiseImages(markdown, ctx, transport, stamp, targetPath);
		markdown = localised.markdown;
		imageCount = localised.count;
	}
	if (ctx.signal?.aborted) {
		throw createAbortError();
	}

	const note = buildArticleNoteMarkdown(extracted, url, markdown);
	const file = await ctx.app.vault.create(targetPath, note);
	return {
		file,
		title: extracted.title,
		author: extracted.author,
		publishTime: extracted.publishTime,
		imageCount,
	};
}
