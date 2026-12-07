/* global Zotero, Services, Ci, vocabLog */
/**
 * ui.js —— 主窗口菜单、偏好设置面板、窗口管理
 */
const UILOG = typeof vocabLog === "function" ? vocabLog : function () {};

Zotero.Vocab.UI = (function () {
	const MENU_ID = "vocab-tools-entry";
	const SEP_ID = "vocab-tools-separator";
	const PREFS_PANE_ID = "vocab-prefs-pane";

	let wmListener = null;

	function init() {
		registerPrefsPane();
		injectAll();

		// 兜底：监听新窗口打开（onMainWindowLoad 钩子之外的补充路径）
		wmListener = {
			onOpenWindow(xulWindow) {
				try {
					const domWindow = xulWindow
						.QueryInterface(Ci.nsIInterfaceRequestor)
						.getInterface(Ci.nsIDOMWindow);
					domWindow.addEventListener(
						"load",
						() => {
							try {
								addMenu(domWindow);
							} catch (e) {}
						},
						{ once: true }
					);
				} catch (e) {}
			},
			onCloseWindow() {}
		};
		try {
			Services.wm.addListener(wmListener);
		} catch (e) {
			UILOG("wm.addListener FAILED: " + (e && e.message));
		}
	}

	function injectAll() {
		let count = 0;
		try {
			const wins = Services.wm.getEnumerator("navigator:browser");
			while (wins.hasMoreElements()) {
				const win = wins.getNext();
				addMenu(win);
				count++;
			}
		} catch (e) {
			UILOG("enumerate windows FAILED: " + (e && e.message));
		}
		UILOG("injectAll: scanned " + count + " main windows");
	}

	function uninit() {
		try {
			const wins = Services.wm.getEnumerator("navigator:browser");
			while (wins.hasMoreElements()) {
				removeMenu(wins.getNext());
			}
		} catch (e) {}
		try {
			if (wmListener) Services.wm.removeListener(wmListener);
		} catch (e) {}
		wmListener = null;
		try {
			Zotero.PreferencePanes.unregister(PREFS_PANE_ID);
		} catch (e) {}
	}

	function addMenu(win) {
		try {
			const doc = win.document;
			if (!doc || doc.getElementById(MENU_ID)) return false;
			const popup = doc.getElementById("menu_ToolsPopup");
			if (!popup) {
				UILOG("addMenu: menu_ToolsPopup not found in " + win.location.href);
				return false;
			}
			const sep = doc.createXULElement("menuseparator");
			sep.id = SEP_ID;
			const mi = doc.createXULElement("menuitem");
			mi.id = MENU_ID;
			mi.setAttribute("label", "生词本…");
			mi.setAttribute(
				"tooltiptext",
				"打开生词本：管理与导出阅读中收藏的专业词汇（阅读器内划选可一键收藏）"
			);
			mi.className = "menuitem-iconic";
			mi.setAttribute("image", "chrome://vocab/content/vocab.svg");
			mi.addEventListener("command", () => Zotero.Vocab.Window.open());
			popup.appendChild(sep);
			popup.appendChild(mi);
			UILOG("addMenu: injected into " + win.location.href);
			return true;
		} catch (e) {
			UILOG("addMenu FAILED: " + (e && e.message) + "\n" + (e && e.stack));
			Zotero.logError(e);
			return false;
		}
	}

	function removeMenu(win) {
		try {
			const doc = win.document;
			if (!doc) return;
			const mi = doc.getElementById(MENU_ID);
			if (mi) mi.remove();
			const sep = doc.getElementById(SEP_ID);
			if (sep) sep.remove();
		} catch (e) {}
	}

	function registerPrefsPane() {
		const attempts = [
			// Zotero 8+：显式指定面板 id，便于注销
			{
				pluginID: Zotero.Vocab.id,
				id: PREFS_PANE_ID,
				src: "chrome://vocab/content/prefs.xhtml",
				scripts: ["chrome://vocab/content/scripts/prefs.js"],
				stylesheets: ["chrome://vocab/content/prefs.css"],
				defaultXUL: true,
				image: "chrome://vocab/content/vocab.svg",
				label: "生词本"
			},
			// 退化尝试：去掉 defaultXUL / stylesheets，兼容更严格的校验
			{
				pluginID: Zotero.Vocab.id,
				id: PREFS_PANE_ID,
				src: "chrome://vocab/content/prefs.xhtml",
				scripts: ["chrome://vocab/content/scripts/prefs.js"],
				image: "chrome://vocab/content/vocab.svg",
				label: "生词本"
			},
			// 最小尝试
			{
				pluginID: Zotero.Vocab.id,
				src: "chrome://vocab/content/prefs.xhtml",
				label: "生词本"
			}
		];
		for (let i = 0; i < attempts.length; i++) {
			try {
				Zotero.PreferencePanes.register(attempts[i]);
				UILOG("PreferencePanes.register OK (variant " + i + ")");
				return;
			} catch (e) {
				UILOG("PreferencePanes.register variant " + i + " FAILED: " + (e && e.message));
			}
		}
	}

	return { init, uninit, addMenu, removeMenu };
})();
