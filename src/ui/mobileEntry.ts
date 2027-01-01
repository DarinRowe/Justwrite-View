import { Notice, setIcon } from "obsidian";
import { t } from "../i18n";
import type MemosViewPlugin from "../main";
import { VIEW_TYPE_MEMOS, VIEW_TYPE_MEMOS_SIDEBAR, type StreamSourceMode } from "../types";

export class MobileEntry {
	private button?: HTMLButtonElement;
	private disposed = false;
	private opening = false;

	constructor(private plugin: MemosViewPlugin, startingUp: boolean) {
		const { workspace } = plugin.app;
		plugin.register(() => {
			this.disposed = true;
			this.button?.remove();
		});
		workspace.onLayoutReady(() => {
			if (this.disposed) return;
			const button = workspace.containerEl.createEl("button", {
				cls: "justwrite-mobile-launcher",
				attr: { type: "button", "aria-label": t("commands.openMemosView") },
			});
			this.button = button;
			setIcon(button, "lightbulb");
			plugin.registerDomEvent(button, "click", () => { void this.open(); });
			plugin.registerEvent(workspace.on("active-leaf-change", () => this.refresh()));
			plugin.registerEvent(workspace.on("layout-change", () => this.refresh()));
			this.bindObscuredObservers(button);
			this.refresh();
			if (startingUp && plugin.settings.mobileOpenOnStartup) void this.open();
		});
	}

	private bindObscuredObservers(button: HTMLButtonElement): void {
		const ownerDoc = button.ownerDocument ?? (typeof document !== "undefined" ? document : null);
		if (!ownerDoc || typeof ownerDoc.addEventListener !== "function") return;
		const syncObscured = (): void => {
			if (this.disposed || !this.button || this.button.hidden) return;
			const activeEl = ownerDoc.activeElement as HTMLElement | null;
			const hasEditableFocus = Boolean(
				activeEl
				&& (activeEl.tagName === "INPUT" || activeEl.tagName === "TEXTAREA" || activeEl.isContentEditable),
			);
			const hasModal = Boolean(ownerDoc.body?.querySelector?.(":scope > .modal-container"));
			this.button.classList?.toggle("is-obscured", hasEditableFocus || hasModal);
		};
		ownerDoc.addEventListener("focusin", syncObscured);
		ownerDoc.addEventListener("focusout", syncObscured);
		let modalObserver: MutationObserver | null = null;
		if (typeof MutationObserver !== "undefined" && ownerDoc.body) {
			modalObserver = new MutationObserver(syncObscured);
			modalObserver.observe(ownerDoc.body, { childList: true });
		}
		this.plugin.register(() => {
			ownerDoc.removeEventListener("focusin", syncObscured);
			ownerDoc.removeEventListener("focusout", syncObscured);
			modalObserver?.disconnect();
		});
	}

	refresh(): void {
		if (!this.button) return;
		const workspace = this.plugin.app.workspace;
		const current = workspace.getMostRecentLeaf();
		const activeType = current?.view.getViewType();
		const leftOpen = workspace.leftSplit?.collapsed === false;
		const rightOpen = workspace.rightSplit?.collapsed === false;
		const nextHidden = !this.plugin.settings.mobileShowButton
			|| activeType === VIEW_TYPE_MEMOS
			|| activeType === VIEW_TYPE_MEMOS_SIDEBAR
			|| leftOpen
			|| rightOpen;
		if (this.button.hidden !== nextHidden) {
			this.button.hidden = nextHidden;
		}
		if (!nextHidden) {
			const ownerDoc = this.button.ownerDocument ?? (typeof document !== "undefined" ? document : null);
			const activeEl = ownerDoc?.activeElement as HTMLElement | null;
			const hasEditableFocus = Boolean(
				activeEl
				&& (activeEl.tagName === "INPUT" || activeEl.tagName === "TEXTAREA" || activeEl.isContentEditable),
			);
			const hasModal = Boolean(ownerDoc?.body?.querySelector?.(":scope > .modal-container"));
			this.button.classList?.toggle("is-obscured", hasEditableFocus || hasModal);
		}
	}

	async open(sourceMode?: StreamSourceMode): Promise<void> {
		if (this.disposed || this.opening) return;
		this.opening = true;
		const { workspace } = this.plugin.app;
		try {
			const current = workspace.getMostRecentLeaf();
			const active = current?.view.getViewType() === VIEW_TYPE_MEMOS;
			if (active && !sourceMode) return;
			const existing = active ? current : workspace.getLeavesOfType(VIEW_TYPE_MEMOS)[0];
			if (existing) {
				if (sourceMode) await this.plugin.activateMemosView(undefined, existing, sourceMode);
				else await workspace.revealLeaf(existing);
			} else {
				const target = current?.view.getViewType() === "empty" && !current.getViewState().pinned
					? current : workspace.getLeaf("tab");
				await this.plugin.activateMemosView(undefined, target, sourceMode);
			}
		} catch (error) {
			if (this.disposed) return;
			console.error("Justwrite-View", error);
			new Notice(t("notices.mobileOpenFailed"));
		} finally {
			this.opening = false;
			if (!this.disposed) this.refresh();
		}
	}
}
