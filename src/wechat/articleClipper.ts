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
}

export interface ClipResult {
	file: TFile;
	title: string;
	author: string;
	publishTime: string | null;
	imageCount: number;
}

/** 把正文里的远程图片下载到本地并替换链接。 */
async function localiseImages(
	markdown: string,
	ctx: ClipContext,
	transport: Pick<WechatTransport, "getBuffer">,
	stamp: string,
): Promise<{ markdown: string; count: number }> {
	const urlRe = /!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g;
	const urls: string[] = [];
	let match: RegExpExecArray | null;
	while ((match = urlRe.exec(markdown)) !== null) {
		const url = match[2];
		if (url && !urls.includes(url)) {
			urls.push(url);
		}
	}
	if (!urls.length) {
		return { markdown, count: 0 };
	}

	let count = 0;
	let next = markdown;
	for (const url of urls.slice(0, MAX_ARTICLE_IMAGES)) {
		try {
			const data = await transport.getBuffer(url, {
				timeoutMs: IMAGE_DOWNLOAD_TIMEOUT_MS,
				followRedirects: 3,
				headers: imageDownloadHeaders(url),
			});
			const ext = detectImageFormat(data);
			if (!ext) {
				throw new Error(`响应不是图片（${data.length} 字节，可能被图床拦截）`);
			}
			const name = `Article-${stamp}-${count + 1}.${ext}`;
			const file = await saveBinaryAttachment(ctx.app, name, data, ctx.attachmentFolder);
			const encoded = encodeURI(file.path.replace(/\\/g, "/"));
			next = next.split(`(${url})`).join(`(${encoded})`);
			count += 1;
		} catch (err) {
			console.warn("[wechat] article image download failed:", url, err);
		}
	}
	// 下载失败或超出数量上限的远程图片降级为普通链接：
	// Obsidian 不渲染远程 ![]()（显示为空白），普通链接至少可点击在浏览器查看。
	next = next.replace(/!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g, (_m, alt: string, url: string) =>
		`[${alt || "图片"}](${url})`,
	);
	return { markdown: next, count };
}

/** 抓取并保存文章（公众号或普通网页），返回保存结果。 */
export async function clipWechatArticle(url: string, ctx: ClipContext): Promise<ClipResult> {
	const transport = ctx.transport ?? createNodeWechatTransport();
	const { status, text } = await transport.getText(url, {
		timeoutMs: 30_000,
		followRedirects: 5,
		headers: ARTICLE_FETCH_HEADERS,
	});
	if (status < 200 || status >= 400 || !text) {
		throw new Error(`文章页请求失败 (HTTP ${status})`);
	}

	const extracted = extractArticleDocument(text);
	let markdown = extracted.markdown;
	let imageCount = 0;
	if (ctx.localiseImages) {
		const stamp = extracted.publishTime?.replace(/[-: ]/g, "").slice(0, 8)
			?? formatArticleDateTime(new Date()).replace(/[-: ]/g, "").slice(0, 8);
		const localised = await localiseImages(markdown, ctx, transport, stamp);
		markdown = localised.markdown;
		imageCount = localised.count;
	}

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
