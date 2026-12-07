/* global Zotero, Services, Ci */
/**
 * prefs.js —— 偏好设置面板逻辑（手动读写 pref，避免依赖窗口的自动绑定机制）
 */
Zotero.Vocab.PrefsPane = (function () {
	const S = () => Zotero.Vocab.Store;
	let doc = null;

	function $(id) {
		return doc.getElementById(id);
	}

	function init() {
		doc = document;
		if (!doc.getElementById("pref-shortcut")) return; // 面板尚未插入
		load();
		bind();
	}

	function load() {
		$("pref-shortcut").value = S().getPref("shortcut");
		$("pref-autoDefinition").checked = !!S().getPref("autoDefinition", "bool");
		$("pref-autoBackup").checked = !!S().getPref("autoBackup", "bool");
		$("pref-showToast").checked = !!S().getPref("showToast", "bool");
		$("pref-contextMaxLen").value = S().getPref("contextMaxLen", "int");
		$("pref-backupKeep").value = S().getPref("backupKeep", "int");
		$("pref-dataDir").value = S().getPref("dataDir");
		refreshStats();
	}

	function refreshStats() {
		try {
			const st = S().stats();
			$("pref-stats").value = `当前：${st.total} 条词条 · ${st.contexts} 条上下文 · 数据目录 ${S().baseDir()}`;
		} catch (e) {}
	}

	function bind() {
		$("pref-shortcut").addEventListener("change", () => S().setPref("shortcut", "string", $("pref-shortcut").value.trim()));
		$("pref-autoDefinition").addEventListener("command", (e) =>
			S().setPref("autoDefinition", "bool", e.target.checked)
		);
		$("pref-autoBackup").addEventListener("command", (e) => S().setPref("autoBackup", "bool", e.target.checked));
		$("pref-showToast").addEventListener("command", (e) => S().setPref("showToast", "bool", e.target.checked));
		$("pref-contextMaxLen").addEventListener("change", () =>
			S().setPref("contextMaxLen", "int", Number($("pref-contextMaxLen").value) || 480)
		);
		$("pref-backupKeep").addEventListener("change", () =>
			S().setPref("backupKeep", "int", Number($("pref-backupKeep").value) || 10)
		);
		$("pref-browse").addEventListener("command", () => {
			try {
				const fp = Cc["@mozilla.org/filepicker;1"].createInstance(Ci.nsIFilePicker);
				fp.init(window, "选择数据目录", Ci.nsIFilePicker.modeGetFolder);
				fp.open((rv) => {
					if (rv !== Ci.nsIFilePicker.returnOK) return;
					$("pref-dataDir").value = fp.file.path;
					S().setPref("dataDir", "string", fp.file.path);
					S().load();
					refreshStats();
				});
			} catch (e) {
				Zotero.logError(e);
			}
		});
		$("pref-openDir").addEventListener("command", () => {
			try {
				Zotero.launchFile(S().baseDir());
			} catch (e) {}
		});
		$("pref-openWindow").addEventListener("command", () => Zotero.Vocab.Window.open());
		$("pref-backup").addEventListener("command", async () => {
			await S().backup("manual");
			refreshStats();
		});
		$("pref-import").addEventListener("command", async () => {
			await Zotero.Vocab.Exporter.importFromFile();
			refreshStats();
		});
		$("pref-exportJSON").addEventListener("command", async () => {
			await Zotero.Vocab.Exporter.exportAs("json");
		});
	}

	// 偏好设置窗口加载插件面板时会执行本脚本；面板可能被异步插入，故做有限次重试
	function tryInit(attempt) {
		if (!window.document.getElementById("pref-shortcut")) {
			if (attempt > 25) return;
			return setTimeout(() => tryInit(attempt + 1), 100);
		}
		init();
	}
	if (typeof window !== "undefined" && window.document) {
		if (window.document.readyState === "loading") {
			window.addEventListener("load", () => tryInit(0), { once: true });
		} else {
			tryInit(0);
		}
	}

	return { init, refreshStats };
})();
