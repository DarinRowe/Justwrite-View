import { Modal, TFile, type App } from "obsidian";
import { t } from "../../../i18n";
import { buildAttachmentEmbedLink } from "../../../utils/embed";
import { IMAGE_ATTACHMENT_EXTENSIONS } from "../../core/viewModel";

const ATTACHMENT_PAGE_SIZE = 60;

export class AttachmentPickerModal extends Modal {
	private readonly onSelect: (markdownLink: string) => void;
	private readonly sourcePath: string;
	private readonly embedStyle: "wikilink" | "markdown";
	private searchInput: HTMLInputElement | null = null;
	private gridEl: HTMLElement | null = null;
	private allFiles: TFile[] = [];
	private filteredFiles: TFile[] = [];
	private renderedCount = 0;
	private searchTimer: number | null = null;
	private focusTimer: number | null = null;
	private isComposing = false;
	private observer: IntersectionObserver | null = null;

	constructor(app: App, sourcePath: string, embedStyle: "wikilink" | "markdown", onSelect: (markdownLink: string) => void) {
		super(app);
		this.sourcePath = sourcePath;
		this.embedStyle = embedStyle;
		this.onSelect = onSelect;
	}

	onOpen(): void {
		this.modalEl.addClass("memos-attachment-picker-modal");
		this.contentEl.empty();
		this.allFiles = this.collectAttachmentFiles();
		this.filteredFiles = this.allFiles;

		const headerEl = this.contentEl.createDiv({ cls: "memos-attachment-picker-header" });
		this.searchInput = headerEl.createEl("input", {
			type: "search",
			cls: "memos-attachment-picker-search",
			placeholder: t("view.attachmentPickerSearch"),
			attr: { autocomplete: "off" },
		});
		this.searchInput.addEventListener("compositionstart", () => {
			this.isComposing = true;
			if (this.searchTimer !== null) {
				window.clearTimeout(this.searchTimer);
				this.searchTimer = null;
			}
		});
		this.searchInput.addEventListener("compositionend", () => {
			this.isComposing = false;
			if (this.searchTimer !== null) {
				window.clearTimeout(this.searchTimer);
				this.searchTimer = null;
			}
			this.filterFiles(this.searchInput?.value ?? "");
		});
		this.searchInput.addEventListener("input", () => {
			if (this.isComposing) return;
			if (this.searchTimer !== null) {
				window.clearTimeout(this.searchTimer);
			}
			this.searchTimer = window.setTimeout(() => {
				this.searchTimer = null;
				this.filterFiles(this.searchInput?.value ?? "");
			}, 200);
		});

		this.gridEl = this.contentEl.createDiv({ cls: "memos-attachment-picker-grid" });
		this.renderGrid();

		this.focusTimer = window.setTimeout(() => {
			this.focusTimer = null;
			this.searchInput?.focus();
		}, 0);
	}

	onClose(): void {
		if (this.searchTimer !== null) {
			window.clearTimeout(this.searchTimer);
			this.searchTimer = null;
		}
		if (this.focusTimer !== null) {
			window.clearTimeout(this.focusTimer);
			this.focusTimer = null;
		}
		this.observer?.disconnect();
		this.observer = null;
		this.searchInput = null;
		this.gridEl = null;
		this.allFiles = [];
		this.filteredFiles = [];
		this.contentEl.empty();
		this.modalEl.removeClass("memos-attachment-picker-modal");
	}

	private collectAttachmentFiles(): TFile[] {
		const files = this.app.vault.getFiles();
		return files
			.filter((file) => IMAGE_ATTACHMENT_EXTENSIONS.has(file.extension.toLowerCase()))
			.sort((a, b) => b.stat.mtime - a.stat.mtime);
	}

	private filterFiles(query: string): void {
		const q = query.trim().toLowerCase();
		if (!q) {
			this.filteredFiles = this.allFiles;
		} else {
			this.filteredFiles = this.allFiles.filter((file) => {
				return file.path.toLowerCase().includes(q) || file.name.toLowerCase().includes(q);
			});
		}
		this.renderGrid();
	}

	private renderGrid(): void {
		if (!this.gridEl) return;
		this.observer?.disconnect();
		this.observer = null;
		this.gridEl.empty();
		this.renderedCount = 0;

		if (!this.filteredFiles.length) {
			this.gridEl.createDiv({ cls: "memos-attachment-picker-empty", text: t("view.attachmentPickerEmpty") });
			return;
		}

		this.appendNextPage();
	}

	private appendNextPage(): void {
		const gridEl = this.gridEl;
		if (!gridEl) return;
		gridEl.querySelector(".memos-attachment-picker-sentinel")?.remove();
		const end = Math.min(this.renderedCount + ATTACHMENT_PAGE_SIZE, this.filteredFiles.length);
		for (let i = this.renderedCount; i < end; i++) {
			const file = this.filteredFiles[i]!;
			const itemEl = gridEl.createEl("button", {
				cls: "memos-attachment-picker-item",
				attr: { type: "button", title: file.path },
			});
			itemEl.addEventListener("click", () => {
				this.selectFile(file);
			});

			const thumbEl = itemEl.createDiv({ cls: "memos-attachment-picker-thumb" });
			this.renderThumbnail(thumbEl, file);

			itemEl.createDiv({ cls: "memos-attachment-picker-name", text: file.name });
		}
		this.renderedCount = end;

		if (this.renderedCount < this.filteredFiles.length) {
			const sentinel = gridEl.createDiv({ cls: "memos-attachment-picker-sentinel" });
			if (typeof IntersectionObserver === "function") {
				this.observer?.disconnect();
				this.observer = new IntersectionObserver((entries) => {
					if (entries.some((entry) => entry.isIntersecting)) {
						this.appendNextPage();
					}
				}, { root: gridEl, rootMargin: "120px" });
				this.observer.observe(sentinel);
			} else {
				const moreBtn = sentinel.createEl("button", {
					cls: "memos-load-more-button",
					text: t("view.loadMore", this.filteredFiles.length - this.renderedCount),
					attr: { type: "button" },
				});
				moreBtn.addEventListener("click", () => this.appendNextPage());
			}
		}
	}

	private renderThumbnail(containerEl: HTMLElement, file: TFile): void {
		containerEl.createEl("img", {
			attr: {
				src: this.app.vault.getResourcePath(file),
				alt: file.name,
				loading: "lazy",
			},
		});
	}

	private selectFile(file: TFile): void {
		const markdownLink = buildAttachmentEmbedLink(file, this.sourcePath, this.embedStyle);
		this.onSelect(markdownLink);
		this.close();
	}
}
